import { analyze } from '../inference/solve.js';
import { agrees, candidateEvidence, geometry, interpretedEvidence } from '../inference/encoding.js';
import { check, label } from '../protocol/rules.js';

function candidatePair(plan, field, left, right) {
  const entry = plan.fields.find(item => item.id === field);
  if (!entry) return [];
  const index = new Map(entry.candidates.map(candidate => [candidate.id, candidate]));
  return [index.get(left), index.get(right)];
}

function slice(evidence, candidate) {
  const { start, end } = geometry(candidate);
  return { start, end, hex: evidence.source.subarray(start - evidence.base, end - evidence.base).toString('hex') };
}

function compareTrial(trial, field, a, b) {
  const reference = trial.definition.reference[field];
  const evidenceA = candidateEvidence(trial, a);
  const evidenceB = candidateEvidence(trial, b);
  const left = evidenceA ? interpretedEvidence(evidenceA, a) : null;
  const right = evidenceB ? interpretedEvidence(evidenceB, b) : null;
  const agreesA = reference === null || !evidenceA ? null : agrees(left.raw, a, reference);
  const agreesB = reference === null || !evidenceB ? null : agrees(right.raw, b, reference);
  const classification = reference === null ? 'unreferenced' :
    !evidenceA || !evidenceB ? 'no-evidence' :
    agreesA && agreesB ? 'both-agree' : agreesA ? 'left-only' : agreesB ? 'right-only' : 'neither';
  return {
    probe: trial.id,
    role: trial.definition.role,
    reference,
    left: left ? { ...left, bytes: slice(evidenceA, a), agrees: agreesA } : { bytes: null, agrees: null },
    right: right ? { ...right, bytes: slice(evidenceB, b), agrees: agreesB } : { bytes: null, agrees: null },
    classification,
  };
}

export function compareWitness(plan, record, field, first, second) {
  label(field, 'field');
  label(first, 'left candidate');
  label(second, 'right candidate');
  check(first !== second, 'ARGUMENTS', 'choose two different candidates');
  const [a, b] = candidatePair(plan, field, first, second);
  check(a && b, 'FIELD_NOT_FOUND', 'unknown field or candidate');
  const information = analyze(plan, record);
  const local = information.fields.find(item => item.id === field);
  const rows = record.trials.map(trial => compareTrial(trial, field, a, b));
  const distinct = rows.filter(row => ['left-only', 'right-only'].includes(row.classification));
  return {
    identity: record.identity,
    field,
    alternatives: [
      { id: first, fitting: local.surviving.includes(first),
        seenInCompleteLayout: information.layouts.some(layout => layout.some(item =>
          item.field === field && item.candidate.id === first)) },
      { id: second, fitting: local.surviving.includes(second),
        seenInCompleteLayout: information.layouts.some(layout => layout.some(item =>
          item.field === field && item.candidate.id === second)) },
    ],
    counts: {
      all: rows.length,
      decisiveFitting: distinct.filter(row => row.role !== 'verify').length,
      decisiveVerification: distinct.filter(row => row.role === 'verify').length,
    },
    globalSearchComplete: information.search.complete,
    trials: rows,
  };
}
