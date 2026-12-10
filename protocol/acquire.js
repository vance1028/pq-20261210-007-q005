import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { CalibrationError, check, fingerprint, label, readBounded, sha } from './rules.js';
import { planIdentity, PROBE_LIMIT } from './plan.js';
import { validateRecord } from './trials.js';
import { request, ResponseStream, SEGMENT_FRAME_MAX, segmentSpan } from './wire.js';

const TIMEOUT = 5000;
const STDERR_LIMIT = 4096;
const BINARY_LIMIT = 16 * 1024 * 1024;

function choose(plan, probeIds) {
  const byId = new Map(plan.probes.map(item => [item.id, item]));
  check(Array.isArray(probeIds) && probeIds.length > 0 && probeIds.length <= PROBE_LIMIT,
    'ARGUMENTS', 'choose one or more probes');
  check(new Set(probeIds).size === probeIds.length, 'ARGUMENTS', 'a live run must not repeat a probe');
  const probes = probeIds.map(id => {
    const probe = byId.get(label(id, 'probe ID'));
    check(probe, 'ARGUMENTS', `unknown planned probe ${id}`);
    return probe;
  });
  const cost = probes.reduce((sum, probe) => sum + probe.cost, 0);
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'live plan exceeds the bench budget');
  return probes;
}

function exchange(executable, probes, size) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const stream = new ResponseStream();
    const trials = [];
    let pending = [];
    let error = null;
    let stderr = '';
    let outputBytes = 0;
    function stop(cause) {
      error ??= cause;
      child.kill('SIGKILL');
    }
    const timer = setTimeout(() => {
      stop(new CalibrationError('ACQUISITION_TIMEOUT', 'instrument did not finish within the bench time limit'));
    }, TIMEOUT);
    child.on('error', cause => { error ??= cause; });
    child.stdin.on('error', cause => stop(new CalibrationError('ACQUISITION_PIPE',
      'instrument did not consume its request', { cause })));
    child.stderr.on('data', data => {
      const capacity = STDERR_LIMIT - stderr.length;
      if (capacity > 0) stderr += data.toString('utf8').slice(0, capacity);
    });
    child.stdout.on('data', chunk => {
      if (error) return;
      outputBytes += chunk.length;
      try {
        check(outputBytes <= probes.length * SEGMENT_FRAME_MAX, 'ACQUISITION_LIMIT', 'instrument sent excessive output');
        for (const frame of stream.push(chunk)) {
          check(frame.seq === trials.length + 1, 'WIRE_SEQUENCE',
            `unexpected instrument response ${frame.seq} at position ${trials.length + 1}`);
          check(trials.length < probes.length, 'WIRE_SEQUENCE', 'instrument sent too many responses');
          if (frame.kind === 'segment') {
            const [start, end] = segmentSpan(size, frame.part, frame.parts);
            check(frame.payload.length === end - start, 'INVALID_TRIAL',
              'instrument segment has an unexpected payload size');
            pending.push(frame);
            if (pending.length === frame.parts) {
              trials.push({ id: probes[trials.length].id, parts: pending.map(part => part.bytes.toString('hex')) });
              pending = [];
            }
          } else {
            check(pending.length === 0, 'WIRE_SEQUENCE',
              'complete response arrived before its segments finished');
            check(frame.payload.length === size, 'INVALID_TRIAL', 'instrument response has an unexpected payload size');
            trials.push({ id: probes[trials.length].id, frame: frame.bytes.toString('hex') });
          }
        }
      } catch (cause) {
        stop(cause);
      }
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      try {
        if (error) throw error;
        check(code === 0, 'ACQUISITION_EXIT', `instrument stopped with ${signal ?? code}: ${stderr.trim()}`);
        stream.finish();
        check(pending.length === 0 && trials.length === probes.length, 'WIRE_TRUNCATED',
          `instrument returned ${trials.length} of ${probes.length} responses`);
        resolve(trials);
      } catch (cause) {
        reject(cause);
      }
    });
    child.stdin.end(Buffer.concat(probes.map((probe, index) => request(index + 1, probe.settings))));
  });
}

export async function acquireTrusted(path, device, plan, probeIds) {
  const executable = resolve(path);
  label(device, 'device ID');
  const probes = choose(plan, probeIds);
  const binary = await readBounded(executable, BINARY_LIMIT, 'trusted lab executable');
  const build = sha(binary);
  const trials = await exchange(executable, probes, plan.payloadBytes);
  check(sha(await readBounded(executable, BINARY_LIMIT, 'trusted lab executable')) === build,
    'INPUT_CHANGED', 'instrument binary changed while recording');
  const document = { schema: 1, device, build, plan: planIdentity(plan), trials };
  validateRecord(document, plan);
  return { document, identity: fingerprint(document) };
}
