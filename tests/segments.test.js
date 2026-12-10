import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceArchive } from '../evidence/archive.js';
import { exportTransfer, importTransfer, verifyTransfer } from '../evidence/transfer.js';
import { candidateEvidence } from '../inference/encoding.js';
import { analyze } from '../inference/solve.js';
import { certify, translate, translateParts } from '../lab/cards.js';
import { explainCandidate } from '../lab/explain.js';
import { compareWitness } from '../lab/witness.js';
import { acquireTrusted } from '../protocol/acquire.js';
import { combineRecords, validateRecord } from '../protocol/trials.js';
import {
  PARTS, readFrame, readSegment, response, ResponseStream, segment, segmentSpan,
} from '../protocol/wire.js';
import {
  compileBench, makeSegmentedPlan, record, segmentedPayloadFor, segmentedRecord, segmentedSynthetic,
} from '../fixtures/bench.js';

const plan = makeSegmentedPlan();
const settings = id => plan.probes.find(probe => probe.id === id).settings;
const COMPOSED_FIT = ['zero', 'rise', 'negative'];
const COMPOSED_HELD = ['check-low', 'check-high'];

function composedRecord(ids, tags = {}) {
  return segmentedSynthetic(plan, ids, tags);
}

function conflictedRecord(ids) {
  return segmentedSynthetic(plan, ids, Object.fromEntries(ids.map((id, index) => [id, [2 * index + 1, 2 * index + 2]])));
}

function qualifiedRecord() {
  return combineRecords(plan, [composedRecord(COMPOSED_FIT), composedRecord(COMPOSED_HELD)]);
}

function issuedCard() {
  const result = certify(plan, qualifiedRecord(), ['a'.repeat(64)]);
  assert.equal(result.issued, true);
  return result.card;
}

function partsFor(id, tags = [42, 42], sequence = 9) {
  const payload = segmentedPayloadFor(settings(id));
  return tags.filter(tag => tag !== null).map((tag, index) => {
    const part = tags.length === 1 && tags[0] !== null && index === 0 ? 0 : index;
    const [start, end] = segmentSpan(plan.payloadBytes, part);
    return segment(sequence, part, tag, payload.subarray(start, end)).toString('hex');
  });
}

test('segment frames round-trip and reject malformed wire input', () => {
  const payload = Buffer.from('a1b2c3d4e5f6', 'hex');
  const frame = segment(260, 1, 771, payload);
  const decoded = readSegment(frame);
  assert.equal(decoded.kind, 'segment');
  assert.equal(decoded.seq, 260);
  assert.equal(decoded.part, 1);
  assert.equal(decoded.parts, PARTS);
  assert.equal(decoded.tag, 771);
  assert.deepEqual(decoded.payload, payload);
  assert.throws(() => readFrame(frame), { code: 'WIRE_HEADER' });
  assert.throws(() => readSegment(response(1, Buffer.alloc(12))), { code: 'WIRE_HEADER' });
  const tampered = Buffer.from(frame);
  tampered[14] ^= 1;
  assert.throws(() => readSegment(tampered), { code: 'WIRE_CHECKSUM', message: /segment 260/ });
  assert.throws(() => readSegment(frame.subarray(0, -1)), { code: 'WIRE_TRUNCATED' });
  assert.throws(() => readSegment(frame.subarray(0, 8)), { code: 'WIRE_TRUNCATED' });
  const badCount = Buffer.from(frame);
  badCount[7] = 3;
  assert.throws(() => readSegment(badCount), { code: 'WIRE_PART', message: /segment count 3/ });
  const badPart = Buffer.from(frame);
  badPart[6] = 2;
  assert.throws(() => readSegment(badPart), { code: 'WIRE_PART', message: /out of range/ });
  const status = segment(1, 0, 1, payload, 5);
  assert.throws(() => readSegment(status), { code: 'WIRE_STATUS', message: /status 5/ });
  assert.throws(() => segment(1, 2, 1, payload), /segment part must be/);
  assert.throws(() => segment(1, 0, 65536, payload), /measurement tag must be/);
});

test('segment spans split the payload into deterministic low and high halves', () => {
  assert.deepEqual(segmentSpan(12, 0), [0, 6]);
  assert.deepEqual(segmentSpan(12, 1), [6, 12]);
  assert.deepEqual(segmentSpan(9, 0), [0, 4]);
  assert.deepEqual(segmentSpan(9, 1), [4, 9]);
  assert.deepEqual(segmentSpan(4, 0), [0, 2]);
  assert.deepEqual(segmentSpan(4, 1), [2, 4]);
});

test('stream decoder mixes complete frames and segment pairs at arbitrary boundaries', () => {
  const first = response(1, Buffer.from('11223344', 'hex'));
  const low = segment(2, 0, 5, Buffer.from('a0b0c0d0e0f0', 'hex'));
  const high = segment(2, 1, 5, Buffer.from('010203040506', 'hex'));
  const third = response(3, Buffer.from('deadbeef', 'hex'));
  const blob = Buffer.concat([first, low, high, third]);
  for (let offset = 0; offset <= blob.length; offset += 1) {
    const parser = new ResponseStream();
    const left = parser.push(blob.subarray(0, offset));
    const right = parser.push(blob.subarray(offset));
    parser.finish();
    const frames = [...left, ...right];
    assert.deepEqual(frames.map(frame => frame.kind), ['response', 'segment', 'segment', 'response']);
    assert.deepEqual(frames.map(frame => frame.seq), [1, 2, 2, 3]);
    assert.deepEqual(frames[1].payload.toString('hex'), 'a0b0c0d0e0f0');
    assert.equal(frames[2].tag, 5);
  }
});

test('capture validation classifies composed, conflicted and partial segmented trials', () => {
  const composed = composedRecord(['zero']);
  assert.equal(composed.trials[0].kind, 'composed');
  assert.equal(composed.trials[0].sameMeasurement, true);
  assert.equal(composed.trials[0].payload.toString('hex'), segmentedPayloadFor(settings('zero')).toString('hex'));
  const conflicted = segmentedSynthetic(plan, ['zero'], { zero: [7, 8] });
  assert.equal(conflicted.trials[0].kind, 'conflicted');
  assert.equal(conflicted.trials[0].sameMeasurement, false);
  assert.equal(conflicted.trials[0].payload, null);
  const partial = segmentedSynthetic(plan, ['zero'], { zero: [7, null] });
  assert.equal(partial.trials[0].kind, 'partial');
  assert.equal(partial.trials[0].segments.length, 1);
  assert.equal(partial.trials[0].segments[0].part, 0);
  const highOnly = segmentedSynthetic(plan, ['zero'], { zero: [null, 7] });
  assert.equal(highOnly.trials[0].segments[0].part, 1);
});

test('capture validation rejects malformed segmented trials', () => {
  const document = segmentedRecord(plan, [['zero', segmentedPayloadFor(settings('zero')), [7, 7]]]);
  const payload = segmentedPayloadFor(settings('zero'));
  const mixed = segmentedRecord(plan, [['zero', payload, [7, 7]]]);
  mixed.trials[0].parts = [
    segment(1, 0, 7, payload.subarray(0, 6)).toString('hex'),
    segment(2, 1, 7, payload.subarray(6, 12)).toString('hex'),
  ];
  assert.throws(() => validateRecord(mixed, plan), { code: 'WIRE_SEQUENCE', message: /mixes response sequences/ });
  const duplicate = segmentedRecord(plan, [['zero', segmentedPayloadFor(settings('zero')), [7, null]]]);
  duplicate.trials[0].parts.push(duplicate.trials[0].parts[0]);
  assert.throws(() => validateRecord(duplicate, plan), /duplicate trial zero segment part/);
  const both = segmentedRecord(plan, [['zero', segmentedPayloadFor(settings('zero')), [7, 7]]]);
  both.trials[0].frame = both.trials[0].parts[0];
  assert.throws(() => validateRecord(both, plan), { code: 'INVALID_DOCUMENT', message: /exactly one of frame or parts/ });
  const empty = segmentedRecord(plan, [['zero', segmentedPayloadFor(settings('zero')), [7, 7]]]);
  empty.trials[0].parts = [];
  assert.throws(() => validateRecord(empty, plan), { code: 'INVALID_DOCUMENT', message: /parts must have 1 to 2 entries/ });
  const stretched = segmentedRecord(plan, [['zero', segmentedPayloadFor(settings('zero')), [7, 7]]]);
  stretched.trials[0].parts[0] = segment(1, 0, 7, payload.subarray(0, 5)).toString('hex');
  assert.throws(() => validateRecord(stretched, plan), { code: 'INVALID_TRIAL', message: /disagrees with the planned payload length/ });
});

test('combining captures unions complementary parts and tracks measurement tags', () => {
  const lowOnly = segmentedSynthetic(plan, ['zero'], { zero: [7, null] });
  const highMatching = segmentedSynthetic(plan, ['zero'], { zero: [null, 7] });
  const merged = combineRecords(plan, [lowOnly, highMatching]);
  assert.equal(merged.trials[0].kind, 'composed');
  assert.equal(merged.trials[0].tag, 7);
  assert.equal(merged.trials[0].payload.toString('hex'), segmentedPayloadFor(settings('zero')).toString('hex'));
  assert.equal(merged.trials[0].frames.length, 2);
  const highOther = segmentedSynthetic(plan, ['zero'], { zero: [null, 8] });
  const conflicted = combineRecords(plan, [lowOnly, highOther]);
  assert.equal(conflicted.trials[0].kind, 'conflicted');
  assert.equal(conflicted.trials[0].sameMeasurement, false);
  const cleanRetest = segmentedSynthetic(plan, ['zero'], { zero: [9, 9] });
  const superseded = combineRecords(plan, [conflictedRecord(['zero']), cleanRetest]);
  assert.equal(superseded.trials[0].kind, 'composed');
  assert.equal(superseded.trials[0].tag, 9);
  assert.deepEqual(superseded.trials[0].segments[0].tags, [1, 9]);
  assert.equal(superseded.trials[0].frames.length, 4);
});

test('combining refuses contradictory parts and confirms missing words from complete frames', () => {
  const lowOnly = segmentedSynthetic(plan, ['zero'], { zero: [7, null] });
  const tamperedLow = Buffer.from(segmentedPayloadFor(settings('zero')).subarray(0, 6));
  tamperedLow[0] ^= 1;
  const conflicting = segmentedRecord(plan, [['zero', segmentedPayloadFor(settings('zero')), [8, null]]]);
  conflicting.trials[0].parts[0] = segment(1, 0, 8, tamperedLow).toString('hex');
  const differentBytes = validateRecord(conflicting, plan);
  assert.throws(() => combineRecords(plan, [lowOnly, differentBytes]), {
    code: 'RECORD_CONFLICT', message: /conflicting segment 0 payloads/,
  });
  const complete = validateRecord(
    record(plan, [['zero', segmentedPayloadFor(settings('zero'))]], { build: 'c'.repeat(64) }), plan);
  const confirmed = combineRecords(plan, [lowOnly, complete]);
  assert.equal(confirmed.trials[0].kind, 'complete');
  assert.equal(confirmed.trials[0].frames.length, 2);
  assert.equal(confirmed.trials[0].payload.toString('hex'), segmentedPayloadFor(settings('zero')).toString('hex'));
  const tampered = Buffer.from(segmentedPayloadFor(settings('zero')));
  tampered[1] ^= 1;
  const disagreeing = validateRecord(record(plan, [['zero', tampered]], { build: 'c'.repeat(64) }), plan);
  assert.throws(() => combineRecords(plan, [lowOnly, disagreeing]), {
    code: 'RECORD_CONFLICT', message: /disagrees with a recorded segment/,
  });
});

test('same-measurement parts qualify the long field while short fields keep independent evidence', () => {
  const result = analyze(plan, qualifiedRecord());
  assert.equal(result.outcome, 'qualified');
  assert.equal(result.search.layoutCount, 1);
  assert.deepEqual(result.fields.find(field => field.id === 'flow').surviving, ['a-flow']);
  assert.equal(result.fields.find(field => field.id === 'flow').fit, 3);
  assert.equal(result.fields.find(field => field.id === 'flow').verify, 2);
  assert.equal(result.validation.coverage.flow, 2);
  const composed = result.incoming.find(trial => trial.id === 'rise');
  assert.equal(composed.kind, 'composed');
  assert.deepEqual(composed.supported.flow, ['a-flow']);
});

test('conflicted attribution leaves the long field unproven but keeps short-field evidence traceable', () => {
  const record = combineRecords(plan, [conflictedRecord(COMPOSED_FIT), conflictedRecord(COMPOSED_HELD)]);
  const result = analyze(plan, record);
  assert.equal(result.outcome, 'ambiguous');
  const flow = result.fields.find(field => field.id === 'flow');
  assert.equal(flow.fit, 0);
  assert.equal(flow.verify, 0);
  assert.deepEqual(flow.surviving, ['a-flow', 'a-reversed']);
  assert.deepEqual(flow.unobserved, ['a-flow', 'a-reversed']);
  assert.deepEqual(flow.rejected.map(entry => entry.candidate), ['low-word']);
  const level = result.fields.find(field => field.id === 'level');
  assert.equal(level.fit, 3);
  assert.deepEqual(level.surviving, ['a-level']);
  const rise = result.incoming.find(trial => trial.id === 'rise');
  assert.equal(rise.kind, 'conflicted');
  assert.deepEqual(rise.parts, [{ part: 0, tags: [3] }, { part: 1, tags: [4] }]);
  assert.deepEqual(rise.supported.flow, []);
  assert.deepEqual(rise.supported.level, ['a-level']);
  assert.deepEqual(rise.supported.conductance, ['a-conductance']);
  assert.ok(result.shortages.some(entry => entry.field === 'flow' && entry.role === 'fit'));
  assert.ok(result.shortages.some(entry => entry.field === 'flow' && entry.role === 'verify'));
});

test('incomplete parts expose exactly which candidates and fields still have a basis', () => {
  const record = combineRecords(plan, [
    segmentedSynthetic(plan, COMPOSED_FIT, { zero: [1, null], rise: [2, null], negative: [3, null] }),
  ]);
  const result = analyze(plan, record);
  const flow = result.fields.find(field => field.id === 'flow');
  assert.equal(flow.fit, 0);
  const conductance = result.fields.find(field => field.id === 'conductance');
  assert.equal(conductance.fit, 0);
  assert.deepEqual(conductance.unobserved, ['a-conductance', 'a-reversed', 'a-unbiased']);
  const rise = result.incoming.find(trial => trial.id === 'rise');
  assert.equal(rise.kind, 'partial');
  assert.deepEqual(rise.supported.conductance, []);
  assert.deepEqual(rise.supported.level, ['a-level']);
  const explanation = explainCandidate(plan, record, 'flow', 'a-flow');
  assert.equal(explanation.status, 'globally-possible');
  assert.equal(explanation.local.covered, 0);
  assert.ok(explanation.evidence.otherObservations.every(entry => entry.verdict === 'no-evidence'));
  const shortField = explainCandidate(plan, record, 'level', 'a-level');
  assert.equal(shortField.local.covered, 3);
  const riseEvidence = shortField.evidence.otherObservations.find(entry => entry.probe === 'rise');
  assert.equal(riseEvidence.verdict, 'agrees');
  assert.deepEqual(riseEvidence.basis, { kind: 'segment', part: 0, tags: [2] });
  assert.equal(riseEvidence.bytes, '1701');
});

test('a single composed trial counts once toward the long field minimum evidence', () => {
  const record = combineRecords(plan, [
    segmentedSynthetic(plan, ['zero', 'rise', 'negative'], { zero: [5, 5], rise: [6, 7], negative: [8, 9] }),
  ]);
  const result = analyze(plan, record);
  assert.equal(result.outcome, 'more-evidence');
  const flow = result.fields.find(field => field.id === 'flow');
  assert.equal(flow.fit, 1);
  assert.deepEqual(flow.surviving, ['a-flow']);
  assert.ok(result.shortages.some(entry => entry.field === 'flow' && entry.role === 'fit' && entry.observed === 1));
});

test('witness comparison reports missing evidence instead of pretending to discriminate', () => {
  const conflicted = combineRecords(plan, [conflictedRecord(COMPOSED_FIT)]);
  const longField = compareWitness(plan, conflicted, 'flow', 'a-flow', 'a-reversed');
  assert.ok(longField.trials.every(trial => trial.classification === 'no-evidence'));
  assert.equal(longField.counts.decisiveFitting, 0);
  const shortField = compareWitness(plan, conflicted, 'level', 'a-level', 'a-reversed');
  const rise = shortField.trials.find(trial => trial.probe === 'rise');
  assert.equal(rise.classification, 'left-only');
  assert.equal(rise.left.bytes.hex, '1701');
  const composed = compareWitness(plan, qualifiedRecord(), 'flow', 'a-flow', 'a-reversed');
  assert.equal(composed.trials.find(trial => trial.probe === 'rise').classification, 'left-only');
});

test('segmented reading vouches value and same-measurement linkage separately', () => {
  const card = issuedCard();
  const parts = partsFor('check-low');
  const reading = translateParts(plan, card, parts, card.build);
  assert.equal(reading.sequence, 9);
  assert.equal(reading.sameMeasurement, true);
  assert.deepEqual(reading.parts, [
    { part: 0, tag: 42, bytes: 'c9ffff4cb13b' },
    { part: 1, tag: 42, bytes: '0100019c2c09' },
  ]);
  assert.deepEqual(reading.values.map(value => [value.field, value.status, value.numerator]), [
    ['conductance', 'ok', '312'], ['flow', 'ok', '80817'], ['level', 'ok', '-55'], ['temperature', 'ok', '-18'],
  ]);
  assert.deepEqual(reading.values.find(value => value.field === 'flow').basis, { kind: 'composed', tag: 42 });
  const payload = segmentedPayloadFor(settings('check-low'));
  const plain = translate(plan, card, payload.toString('hex'));
  assert.deepEqual(plain.values.map(value => value.numerator), reading.values.map(value => value.numerator));
});

test('segmented reading keeps independently proven short fields usable under conflicts or gaps', () => {
  const card = issuedCard();
  const payload = segmentedPayloadFor(settings('check-low'));
  const conflicted = [
    segment(9, 0, 42, payload.subarray(0, 6)).toString('hex'),
    segment(9, 1, 43, payload.subarray(6, 12)).toString('hex'),
  ];
  const reading = translateParts(plan, card, conflicted, card.build);
  assert.equal(reading.sameMeasurement, false);
  const byField = Object.fromEntries(reading.values.map(value => [value.field, value]));
  assert.equal(byField.flow.status, 'attribution-conflict');
  assert.deepEqual(byField.flow.tags, [42, 43]);
  assert.equal(byField.level.status, 'ok');
  assert.equal(byField.level.numerator, '-55');
  assert.deepEqual(byField.level.basis, { kind: 'segment', part: 0, tags: [42] });
  assert.equal(byField.conductance.status, 'ok');
  assert.deepEqual(byField.conductance.basis, { kind: 'segment', part: 1, tags: [43] });
  const lowOnly = translateParts(plan, card, [conflicted[0]], card.build);
  assert.equal(lowOnly.sameMeasurement, null);
  const lowFields = Object.fromEntries(lowOnly.values.map(value => [value.field, value]));
  assert.equal(lowFields.level.status, 'ok');
  assert.equal(lowFields.temperature.status, 'ok');
  assert.equal(lowFields.flow.status, 'missing-part');
  assert.deepEqual(lowFields.flow.received, [0]);
  assert.equal(lowFields.conductance.status, 'missing-part');
  const highOnly = translateParts(plan, card, [conflicted[1]], card.build);
  const highFields = Object.fromEntries(highOnly.values.map(value => [value.field, value]));
  assert.equal(highFields.conductance.status, 'ok');
  assert.equal(highFields.level.status, 'missing-part');
});

test('segmented reading rejects mismatched sequences, duplicate parts and foreign builds', () => {
  const card = issuedCard();
  const payload = segmentedPayloadFor(settings('check-low'));
  const low = segment(9, 0, 42, payload.subarray(0, 6)).toString('hex');
  const highOtherSequence = segment(10, 1, 42, payload.subarray(6, 12)).toString('hex');
  assert.throws(() => translateParts(plan, card, [low, highOtherSequence], card.build),
    { code: 'WIRE_SEQUENCE', message: /different sequences/ });
  assert.throws(() => translateParts(plan, card, [low, low], card.build),
    { code: 'INVALID_DOCUMENT', message: /duplicate response part/ });
  assert.throws(() => translateParts(plan, card, [low], 'b'.repeat(64)), { code: 'CARD_MISMATCH' });
  assert.throws(() => translateParts(plan, card, [], card.build), { code: 'INVALID_DOCUMENT' });
});

test('archive stores, analyzes, issues and re-checks segmented evidence end to end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-segments-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const fitCapture = await vault.submit(plan, composedRecord(COMPOSED_FIT));
  const heldCapture = await vault.submit(plan, composedRecord(COMPOSED_HELD));
  const detail = await vault.trial(fitCapture.id, 'rise');
  assert.equal(detail.kind, 'composed');
  assert.equal(detail.sameMeasurement, true);
  assert.deepEqual(detail.parts.map(part => part.part), [0, 1]);
  assert.deepEqual(detail.parts[0].tags, [2]);
  assert.equal(detail.payload, segmentedPayloadFor(settings('rise')).toString('hex'));
  const approved = await vault.issue([fitCapture.id, heldCapture.id]);
  assert.equal(approved.issued, true);
  assert.equal(approved.card.trials.find(trial => trial.id === 'rise').kind, 'composed');
  const { plan: cardPlan, card } = await vault.useCard(approved.saved);
  const parts = detail.parts.map(part => part.frames[0]);
  const reading = translateParts(cardPlan, card, parts, card.build);
  assert.equal(reading.values.find(value => value.field === 'flow').status, 'ok');
  const bundle = await exportTransfer(vault, approved.saved);
  assert.equal(verifyTransfer(bundle).card.id, approved.card.id);
  const remote = new EvidenceArchive(join(root, 'remote'));
  const imported = await importTransfer(remote, bundle);
  assert.equal(imported.card, approved.saved);
  const remoteCard = await remote.useCard(imported.card);
  const remoteReading = translateParts(remoteCard.plan, remoteCard.card, parts, remoteCard.card.build);
  assert.deepEqual(remoteReading.values, reading.values);
});

test('later material confirming the missing word advances analysis while old cards stay checkable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-late-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const partialFit = segmentedSynthetic(plan, COMPOSED_FIT, { zero: [1, null], rise: [2, null], negative: [3, null] });
  const partialHeld = segmentedSynthetic(plan, COMPOSED_HELD, { 'check-low': [4, null], 'check-high': [5, null] });
  const first = await vault.submit(plan, partialFit);
  const second = await vault.submit(plan, partialHeld);
  const stalled = await vault.issue([first.id, second.id]);
  assert.equal(stalled.issued, false);
  const completion = validateRecord(record(plan,
    [...COMPOSED_FIT, ...COMPOSED_HELD].map(id => [id, segmentedPayloadFor(settings(id))]),
    { build: 'c'.repeat(64) }), plan);
  const third = await vault.submit(plan, completion);
  const confirmed = await vault.issue([first.id, second.id, third.id]);
  assert.equal(confirmed.issued, true);
  const composedFit = await vault.submit(plan, composedRecord(COMPOSED_FIT));
  const composedHeld = await vault.submit(plan, composedRecord(COMPOSED_HELD));
  const earlier = await vault.issue([composedFit.id, composedHeld.id]);
  assert.equal(earlier.issued, true);
  const rechecked = await vault.useCard(earlier.saved);
  assert.equal(rechecked.card.id, earlier.card.id);
  const payload = segmentedPayloadFor(settings('check-low'));
  const reading = translateParts(rechecked.plan, rechecked.card, partsFor('check-low'), rechecked.card.build);
  assert.equal(reading.values.find(value => value.field === 'flow').numerator, '80817');
  assert.notEqual(confirmed.card.id, earlier.card.id);
  assert.equal(payload.length, 12);
});

test('trusted acquisition assembles two-segment responses from the old collector builds', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'flowglass-segmented-acquire-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [, , sameMeasurement, crossedUpdate] = compileBench(directory);
  const clean = await acquireTrusted(sameMeasurement, 'intake-02', plan, ['rise', 'check-low']);
  const cleanRecord = validateRecord(clean.document, plan);
  assert.equal(cleanRecord.trials.length, 2);
  assert.ok(cleanRecord.trials.every(trial => trial.kind === 'composed'));
  assert.equal(cleanRecord.trials[0].payload.toString('hex'),
    segmentedPayloadFor(settings('rise')).toString('hex'));
  assert.equal(cleanRecord.trials[0].tag, 1);
  const crossed = await acquireTrusted(crossedUpdate, 'intake-02', plan, ['rise', 'check-low']);
  const crossedRecord = validateRecord(crossed.document, plan);
  assert.ok(crossedRecord.trials.every(trial => trial.kind === 'conflicted'));
  assert.equal(crossedRecord.trials[0].sameMeasurement, false);
  const combined = combineRecords(plan, [cleanRecord]);
  const trial = combined.trials.find(item => item.id === 'rise');
  const candidate = plan.fields.find(field => field.id === 'flow').candidates.find(item => item.id === 'a-flow');
  assert.equal(candidateEvidence(trial, candidate).basis.kind, 'composed');
});
