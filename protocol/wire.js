import { CalibrationError, check, index } from './rules.js';

export const REQUEST_SIZE = 22;
export const PAYLOAD_MIN = 4;
export const PAYLOAD_MAX = 32;
export const HEADER_SIZE = 8;
const TRAILER_SIZE = 4;
export const FRAME_MAX = HEADER_SIZE + PAYLOAD_MAX + TRAILER_SIZE;
export const SEGMENT_HEADER_SIZE = 12;
export const SEGMENT_FRAME_MAX = SEGMENT_HEADER_SIZE + PAYLOAD_MAX + TRAILER_SIZE;
export const PARTS = 2;
export const CHANNELS = ['level', 'temperature', 'conductance'];

const RESPONSE_MAGIC = 0x52;
const SEGMENT_MAGIC = 0x53;

function checksum(bytes) {
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return hash >>> 0;
}

export function request(sequence, settings) {
  index(sequence, 1, 65535, 'sequence');
  const bytes = Buffer.alloc(REQUEST_SIZE);
  bytes[0] = 0x46;
  bytes[1] = 0x51;
  bytes[2] = 1;
  bytes.writeUInt16LE(sequence, 4);
  let offset = 6;
  for (const name of CHANNELS) {
    bytes.writeInt32LE(index(settings[name], -1000000, 1000000, name), offset);
    offset += 4;
  }
  bytes.writeUInt32LE(checksum(bytes.subarray(0, offset)), offset);
  return bytes;
}

function header(bytes) {
  check(bytes[0] === 0x46 && bytes[1] === RESPONSE_MAGIC && bytes[2] === 1,
    'WIRE_HEADER', 'response magic or version does not match');
  check(bytes[3] === 0, 'WIRE_STATUS', `instrument returned status ${bytes[3]}`);
  const size = bytes.readUInt16LE(6);
  check(size >= PAYLOAD_MIN && size <= PAYLOAD_MAX, 'WIRE_HEADER', `invalid payload size ${size}`);
  return { size, length: HEADER_SIZE + size + TRAILER_SIZE, seq: bytes.readUInt16LE(4) };
}

function segmentHeader(bytes) {
  check(bytes[0] === 0x46 && bytes[1] === SEGMENT_MAGIC && bytes[2] === 1,
    'WIRE_HEADER', 'segment magic or version does not match');
  check(bytes[3] === 0, 'WIRE_STATUS', `instrument returned status ${bytes[3]}`);
  const parts = bytes[7];
  check(parts === PARTS, 'WIRE_PART', `unsupported segment count ${parts}`);
  const part = bytes[6];
  check(part < parts, 'WIRE_PART', `segment part ${part} is out of range`);
  const size = bytes.readUInt16LE(10);
  check(size >= 1 && size <= PAYLOAD_MAX, 'WIRE_HEADER', `invalid segment payload size ${size}`);
  return {
    size,
    length: SEGMENT_HEADER_SIZE + size + TRAILER_SIZE,
    seq: bytes.readUInt16LE(4),
    part,
    parts,
    tag: bytes.readUInt16LE(8),
  };
}

function prefixKind(bytes) {
  check(bytes[0] === 0x46 && (bytes[1] === RESPONSE_MAGIC || bytes[1] === SEGMENT_MAGIC) && bytes[2] === 1,
    'WIRE_HEADER', 'response magic or version does not match');
  return bytes[1] === SEGMENT_MAGIC ? 'segment' : 'response';
}

export function segmentSpan(total, part, parts = PARTS) {
  index(total, PAYLOAD_MIN, PAYLOAD_MAX, 'payload bytes');
  index(part, 0, parts - 1, 'segment part');
  return [Math.floor(part * total / parts), Math.floor((part + 1) * total / parts)];
}

export function readFrame(bytes) {
  check(bytes.length >= HEADER_SIZE, 'WIRE_TRUNCATED', 'incomplete response header');
  const { size, length, seq } = header(bytes);
  check(seq > 0, 'WIRE_SEQUENCE', 'sequence zero is reserved');
  check(bytes.length === length, 'WIRE_TRUNCATED', 'frame byte count disagrees with the header');
  const end = HEADER_SIZE + size;
  check(checksum(bytes.subarray(0, end)) === bytes.readUInt32LE(end),
    'WIRE_CHECKSUM', `response ${seq} failed its transport checksum`);
  return { kind: 'response', seq, payload: bytes.subarray(HEADER_SIZE, end), bytes };
}

export function readSegment(bytes) {
  check(bytes.length >= SEGMENT_HEADER_SIZE, 'WIRE_TRUNCATED', 'incomplete segment header');
  const { size, length, seq, part, parts, tag } = segmentHeader(bytes);
  check(seq > 0, 'WIRE_SEQUENCE', 'sequence zero is reserved');
  check(bytes.length === length, 'WIRE_TRUNCATED', 'segment byte count disagrees with the header');
  const end = SEGMENT_HEADER_SIZE + size;
  check(checksum(bytes.subarray(0, end)) === bytes.readUInt32LE(end),
    'WIRE_CHECKSUM', `segment ${seq} failed its transport checksum`);
  return { kind: 'segment', seq, part, parts, tag, payload: bytes.subarray(SEGMENT_HEADER_SIZE, end), bytes };
}

function readAny(bytes) {
  return bytes[1] === SEGMENT_MAGIC ? readSegment(bytes) : readFrame(bytes);
}

export function response(sequence, payload, status = 0) {
  index(sequence, 1, 65535, 'sequence');
  index(payload.length, PAYLOAD_MIN, PAYLOAD_MAX, 'response payload length');
  index(status, 0, 255, 'response status');
  const length = HEADER_SIZE + payload.length;
  const bytes = Buffer.alloc(length + TRAILER_SIZE);
  bytes[0] = 0x46;
  bytes[1] = RESPONSE_MAGIC;
  bytes[2] = 1;
  bytes[3] = status;
  bytes.writeUInt16LE(sequence, 4);
  bytes.writeUInt16LE(payload.length, 6);
  payload.copy(bytes, HEADER_SIZE);
  bytes.writeUInt32LE(checksum(bytes.subarray(0, length)), length);
  return bytes;
}

export function segment(sequence, part, tag, payload, status = 0) {
  index(sequence, 1, 65535, 'sequence');
  index(part, 0, PARTS - 1, 'segment part');
  index(tag, 0, 65535, 'measurement tag');
  index(payload.length, 1, PAYLOAD_MAX, 'segment payload length');
  index(status, 0, 255, 'response status');
  const length = SEGMENT_HEADER_SIZE + payload.length;
  const bytes = Buffer.alloc(length + TRAILER_SIZE);
  bytes[0] = 0x46;
  bytes[1] = SEGMENT_MAGIC;
  bytes[2] = 1;
  bytes[3] = status;
  bytes.writeUInt16LE(sequence, 4);
  bytes[6] = part;
  bytes[7] = PARTS;
  bytes.writeUInt16LE(tag, 8);
  bytes.writeUInt16LE(payload.length, 10);
  payload.copy(bytes, SEGMENT_HEADER_SIZE);
  bytes.writeUInt32LE(checksum(bytes.subarray(0, length)), length);
  return bytes;
}

export class ResponseStream {
  #work = Buffer.alloc(SEGMENT_FRAME_MAX);
  #length = 0;
  #needed = HEADER_SIZE;
  #stage = 'prefix';
  #failed = false;

  push(chunk) {
    check(!this.#failed, 'WIRE_STREAM', 'cannot resume a failed response stream');
    const frames = [];
    let offset = 0;
    try {
      while (offset < chunk.length) {
        const take = Math.min(this.#needed - this.#length, chunk.length - offset);
        chunk.copy(this.#work, this.#length, offset, offset + take);
        offset += take;
        this.#length += take;
        if (this.#length !== this.#needed) continue;
        if (this.#stage === 'prefix') {
          if (prefixKind(this.#work) === 'segment') {
            this.#needed = SEGMENT_HEADER_SIZE;
            this.#stage = 'segment-header';
          } else {
            this.#needed = header(this.#work).length;
            this.#stage = 'frame';
          }
        } else if (this.#stage === 'segment-header') {
          this.#needed = segmentHeader(this.#work).length;
          this.#stage = 'frame';
        } else {
          frames.push(readAny(Buffer.from(this.#work.subarray(0, this.#length))));
          this.#length = 0;
          this.#needed = HEADER_SIZE;
          this.#stage = 'prefix';
        }
      }
      return frames;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  finish() {
    if (this.#failed || this.#length) {
      this.#failed = true;
      throw new CalibrationError('WIRE_TRUNCATED', 'instrument ended with an unfinished response');
    }
  }
}
