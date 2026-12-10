import { ENCODINGS } from '../protocol/plan.js';

function rawBounds(encoding) {
  const width = encoding.width * 8;
  return encoding.signed ? [-(2 ** (width - 1)), 2 ** (width - 1) - 1] : [0, 2 ** width - 1];
}

export function geometry(candidate) {
  const { width } = ENCODINGS[candidate.encoding];
  return {
    start: candidate.offset,
    end: candidate.offset + width,
    mask: ((1n << BigInt(width)) - 1n) << BigInt(candidate.offset),
  };
}

export function candidateEvidence(trial, candidate) {
  const { start, end } = geometry(candidate);
  if (trial.payload) {
    const basis = trial.kind === 'composed'
      ? { kind: 'composed', tag: trial.tag }
      : { kind: 'complete' };
    return { source: trial.payload, base: 0, basis };
  }
  for (const segment of trial.segments ?? []) {
    if (start >= segment.start && end <= segment.end) {
      return {
        source: segment.payload,
        base: segment.start,
        basis: { kind: 'segment', part: segment.part, tags: [...segment.tags] },
      };
    }
  }
  return null;
}

export function rawEvidence(evidence, candidate) {
  const { signed, endian, width } = ENCODINGS[candidate.encoding];
  const at = candidate.offset - evidence.base;
  return signed ? evidence.source['readInt' + endian](at, width) :
    evidence.source['readUInt' + endian](at, width);
}

export function rawValue(payload, candidate) {
  return rawEvidence({ source: payload, base: 0 }, candidate);
}

export function numerator(raw, candidate) {
  return BigInt(raw) * BigInt(candidate.scaleNum) + BigInt(candidate.bias) * BigInt(candidate.scaleDen);
}

export function agrees(raw, candidate, reference) {
  return numerator(raw, candidate) === BigInt(reference) * BigInt(candidate.scaleDen);
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a < 0n ? -a : a;
}

export function interpretedEvidence(evidence, candidate) {
  const raw = rawEvidence(evidence, candidate);
  const value = numerator(raw, candidate);
  const denominator = BigInt(candidate.scaleDen);
  const divisor = gcd(value, denominator);
  return { raw, numerator: (value / divisor).toString(), denominator: (denominator / divisor).toString() };
}

export function interpreted(payload, candidate) {
  return interpretedEvidence({ source: payload, base: 0 }, candidate);
}

export function predict(reference, candidate) {
  const scaled = (BigInt(reference) - BigInt(candidate.bias)) * BigInt(candidate.scaleDen);
  const coef = BigInt(candidate.scaleNum);
  if (scaled % coef !== 0n) return null;
  const { width, endian, signed } = ENCODINGS[candidate.encoding];
  const [minimum, maximum] = rawBounds({ width, signed });
  const raw = scaled / coef;
  if (raw < BigInt(minimum) || raw > BigInt(maximum)) return null;
  const encoded = Buffer.alloc(width);
  if (signed) encoded['writeInt' + endian](Number(raw), 0, width);
  else encoded['writeUInt' + endian](Number(raw), 0, width);
  return encoded;
}

export function disagreementEvidence(evidence, field, candidate, reference) {
  if (reference === null) return null;
  const raw = rawEvidence(evidence, candidate);
  if (agrees(raw, candidate, reference)) return null;
  return { field, candidate: candidate.id, expected: reference, actual: interpretedEvidence(evidence, candidate) };
}

export function findDisagreement(payload, field, candidate, reference) {
  return disagreementEvidence({ source: payload, base: 0 }, field, candidate, reference);
}
