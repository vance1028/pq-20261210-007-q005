import {
  bytesFromHex, check, digest, index, label, list, parse, readBounded, shape, sortIds, unique,
} from './rules.js';
import { planIdentity, PROBE_LIMIT } from './plan.js';
import {
  FRAME_MAX, HEADER_SIZE, PARTS, readFrame, readSegment, SEGMENT_FRAME_MAX, SEGMENT_HEADER_SIZE, segmentSpan,
} from './wire.js';

export const RECORD_BYTES = 512 * 1024;
const keys = ['schema', 'device', 'build', 'plan', 'trials'];
const TRIAL_KEYS = ['id', 'frame', 'parts'];

function checkedComplete(item, plan) {
  const decoded = readFrame(bytesFromHex(item.frame, HEADER_SIZE + 4, FRAME_MAX, 'trial frame'));
  check(decoded.payload.length === plan.payloadBytes, 'INVALID_TRIAL',
    `trial ${item.id} disagrees with the planned payload length`);
  return { seq: decoded.seq, kind: 'complete', payload: decoded.payload, segments: null, sameMeasurement: null, tag: null };
}

function checkedSegments(item, plan) {
  const frames = list(item.parts, 1, PARTS, `trial ${item.id} parts`);
  const decoded = frames.map(hex =>
    readSegment(bytesFromHex(hex, SEGMENT_HEADER_SIZE + 5, SEGMENT_FRAME_MAX, 'trial segment')));
  unique(decoded, part => part.part, `trial ${item.id} segment part`);
  check(new Set(decoded.map(part => part.seq)).size === 1, 'WIRE_SEQUENCE',
    `trial ${item.id} mixes response sequences`);
  const segments = decoded.sort((a, b) => a.part - b.part).map(part => {
    const [start, end] = segmentSpan(plan.payloadBytes, part.part, part.parts);
    check(part.payload.length === end - start, 'INVALID_TRIAL',
      `trial ${item.id} segment ${part.part} disagrees with the planned payload length`);
    return { part: part.part, start, end, payload: part.payload, tags: [part.tag], frames: [part.bytes.toString('hex')] };
  });
  return { seq: decoded[0].seq, segments, ...compose(segments) };
}

export function compose(segments) {
  if (segments.length === PARTS) {
    const common = segments[0].tags.filter(tag => segments[1].tags.includes(tag));
    if (common.length) {
      return {
        kind: 'composed',
        payload: Buffer.concat(segments.map(segment => segment.payload)),
        sameMeasurement: true,
        tag: Math.min(...common),
      };
    }
    return { kind: 'conflicted', payload: null, sameMeasurement: false, tag: null };
  }
  return { kind: 'partial', payload: null, sameMeasurement: null, tag: null };
}

function checkedTrial(item, probes, plan) {
  check(item && typeof item === 'object' && !Array.isArray(item), 'INVALID_DOCUMENT', 'trial must be an object');
  const hasFrame = Object.hasOwn(item, 'frame');
  const hasParts = Object.hasOwn(item, 'parts');
  check(Object.keys(item).every(key => TRIAL_KEYS.includes(key)) && Object.hasOwn(item, 'id') && hasFrame !== hasParts,
    'INVALID_DOCUMENT', 'trial must carry an id and exactly one of frame or parts');
  const setting = probes.get(label(item.id, 'trial ID'));
  check(setting, 'INVALID_TRIAL', `trial ${item.id} is not in the calibration plan`);
  const evidence = hasFrame ? checkedComplete(item, plan) : checkedSegments(item, plan);
  return { ...item, definition: setting, ...evidence };
}

function readIdentity(document, plan) {
  shape(document, keys, 'capture');
  check(document.schema === 1, 'INVALID_TRIAL', 'only capture schema 1 is supported');
  label(document.device, 'device ID');
  digest(document.build, 'build identity');
  digest(document.plan, 'plan identity');
  check(document.plan === planIdentity(plan), 'PLAN_MISMATCH', 'capture belongs to another calibration plan');
  return { schema: 1, device: document.device, build: document.build, plan: document.plan };
}

export function validateRecord(document, plan) {
  const identity = readIdentity(document, plan);
  const positions = new Map(plan.probes.map(probe => [probe.id, probe]));
  const trials = list(document.trials, 1, PROBE_LIMIT, 'capture trials')
    .map(item => checkedTrial(item, positions, plan));
  unique(trials, trial => trial.id, 'trial ID');
  unique(trials, trial => trial.seq, 'trial sequence');
  for (const [i, trial] of trials.entries()) {
    check(trial.seq === i + 1, 'WIRE_SEQUENCE',
      `expected response sequence ${i + 1}, got ${trial.seq} for ${trial.id}`);
  }
  const cost = trials.reduce((sum, trial) => sum + trial.definition.cost, 0);
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'capture used more probe cost than allowed by the plan');
  return { identity, trials, cost };
}

export function normalizedRecord(record) {
  return {
    ...record.identity,
    trials: record.trials.map(trial => trial.frame !== undefined ?
      { id: trial.id, frame: trial.frame } :
      { id: trial.id, parts: trial.parts }),
  };
}

export async function readRecord(path, plan) {
  const data = parse(await readBounded(path, RECORD_BYTES, 'trial capture'), 'trial capture');
  return validateRecord(data, plan);
}

function adopt(trial) {
  const adopted = {
    id: trial.id,
    definition: trial.definition,
    seq: trial.seq,
    completePayload: trial.kind === 'complete' ? trial.payload : null,
    completeFrames: trial.kind === 'complete' ? [trial.frame] : [],
    parts: new Map(),
  };
  for (const segment of trial.segments ?? []) {
    adopted.parts.set(segment.part, { ...segment, tags: [...segment.tags], frames: [...segment.frames] });
  }
  return adopted;
}

function mergeSegments(adopted, trial) {
  for (const segment of trial.segments) {
    const previous = adopted.parts.get(segment.part);
    if (previous) {
      check(previous.payload.equals(segment.payload), 'RECORD_CONFLICT',
        `trial ${trial.id} has conflicting segment ${segment.part} payloads`);
      for (const tag of segment.tags) {
        if (!previous.tags.includes(tag)) previous.tags.push(tag);
      }
      for (const frame of segment.frames) {
        if (!previous.frames.includes(frame)) previous.frames.push(frame);
      }
    } else {
      adopted.parts.set(segment.part, { ...segment, tags: [...segment.tags], frames: [...segment.frames] });
    }
    if (adopted.completePayload) {
      const current = adopted.parts.get(segment.part);
      check(adopted.completePayload.subarray(current.start, current.end).equals(current.payload),
        'RECORD_CONFLICT', `trial ${trial.id} segment ${segment.part} disagrees with the recorded response`);
    }
  }
}

function mergeComplete(adopted, trial) {
  check(!adopted.completePayload || adopted.completePayload.equals(trial.payload), 'RECORD_CONFLICT',
    `trial ${trial.id} has conflicting response payloads`);
  for (const segment of adopted.parts.values()) {
    check(trial.payload.subarray(segment.start, segment.end).equals(segment.payload), 'RECORD_CONFLICT',
      `trial ${trial.id} response disagrees with a recorded segment`);
  }
  adopted.completePayload = trial.payload;
  adopted.completeFrames.push(trial.frame);
}

function finalize(adopted) {
  const segments = adopted.parts.size ?
    [...adopted.parts.values()].sort((a, b) => a.part - b.part)
      .map(segment => ({ ...segment, tags: [...segment.tags].sort((a, b) => a - b), frames: [...segment.frames].sort() })) :
    null;
  const derived = adopted.completePayload ?
    { kind: 'complete', payload: adopted.completePayload, sameMeasurement: null, tag: null } :
    compose(segments);
  const frames = [...adopted.completeFrames, ...(segments ?? []).flatMap(segment => segment.frames)].sort();
  return {
    id: adopted.id,
    definition: adopted.definition,
    seq: adopted.seq,
    ...derived,
    segments,
    frames,
    ...(adopted.completeFrames.length ? { frame: adopted.completeFrames[0] } : {}),
  };
}

export function combineRecords(plan, records) {
  check(records.length > 0 && records.length <= 32, 'INVALID_TRIAL', 'combine requires one to 32 captures');
  const identity = records[0].identity;
  const seen = new Map();
  for (const current of records) {
    check(current.identity.plan === identity.plan && current.identity.build === identity.build &&
      current.identity.device === identity.device, 'RECORD_CONFLICT',
    'combined captures must use the same plan, device and build');
    for (const trial of current.trials) {
      const adopted = seen.get(trial.id);
      if (!adopted) {
        seen.set(trial.id, adopt(trial));
        continue;
      }
      if (trial.kind === 'complete') mergeComplete(adopted, trial);
      else mergeSegments(adopted, trial);
    }
  }
  const trials = [...seen.values()].map(finalize).sort(sortIds);
  const cost = trials.reduce((sum, trial) => sum + trial.definition.cost, 0);
  index(cost, 1, 64000, 'combined cost');
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'unique probe cost exceeds the calibration budget');
  return { identity, cost, trials };
}
