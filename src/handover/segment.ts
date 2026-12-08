import { createHash } from 'node:crypto';
import { InputError, LIMITS, WireError } from '../model';
import { crc32, Cursor, Writer } from '../wire/cursor';

// 分段交接的传输信封。每个信封携带一个归档分片以及把分片绑定到唯一交接
// 内容的身份信息：交接编号、序号、分片在完整归档中的偏移、完整归档长度、
// 完整归档的 SHA-256 与分片校验和。大端字节序。
export const SEGMENT_MAGIC = Buffer.from('ICSG');
export const SEGMENT_VERSION = 1;
export const HANDOVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export const MAX_SEGMENTS = 4096;
// 信封头部最多约 128 字节，接收预算在归档四兆字节之外留出余量。
export const SEGMENT_ENVELOPE_BYTES = LIMITS.archiveBytes + 256;

export interface SegmentPart {
  /** 交接编号，同一编号下的所有分片必须属于同一份归档内容。 */
  id: string;
  /** 从 0 开始的分片序号。 */
  index: number;
  /** 该交接的分片总数。 */
  total: number;
  /** 本分片在重组归档中的字节偏移。 */
  offset: number;
  /** 完整归档的字节长度，不超过四兆字节。 */
  totalLength: number;
  /** 完整归档的 SHA-256，32 字节缓冲或 64 位十六进制。 */
  digest: Buffer | string;
  /** 分片字节。 */
  payload: Buffer;
}

export interface DecodedSegment {
  id: string;
  index: number;
  total: number;
  offset: number;
  totalLength: number;
  payloadLength: number;
  crc: number;
  digest: Buffer;
  digestHex: string;
  payload: Buffer;
}

export function assertHandoverId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !HANDOVER_ID_PATTERN.test(id)) {
    throw new InputError('交接编号无效（1 到 64 位字母、数字、点、下划线或连字符）');
  }
}

function digestBuffer(digest: Buffer | string): Buffer {
  if (Buffer.isBuffer(digest)) {
    if (digest.length !== 32) throw new InputError('归档指纹必须是 32 字节 SHA-256');
    return Buffer.from(digest);
  }
  if (typeof digest === 'string' && /^[0-9a-f]{64}$/u.test(digest)) {
    return Buffer.from(digest, 'hex');
  }
  throw new InputError('归档指纹必须是 64 位十六进制 SHA-256');
}

export function assertSegmentPart(part: SegmentPart): void {
  assertHandoverId(part?.id);
  if (!Number.isSafeInteger(part.index) || part.index < 0) throw new InputError('分段序号无效');
  if (!Number.isSafeInteger(part.total) || part.total < 1 || part.total > MAX_SEGMENTS) {
    throw new InputError('分段总数无效');
  }
  if (part.index >= part.total) throw new InputError('分段序号超出总数');
  if (!Number.isSafeInteger(part.totalLength) || part.totalLength < 1 || part.totalLength > LIMITS.archiveBytes) {
    throw new InputError('完整归档长度超出四兆字节预算');
  }
  if (!Number.isSafeInteger(part.offset) || part.offset < 0 || part.offset >= part.totalLength) {
    throw new InputError('分段偏移无效');
  }
  if (!Buffer.isBuffer(part.payload) || part.payload.length === 0) throw new InputError('分段内容为空');
  if (part.payload.length > LIMITS.archiveBytes) throw new InputError('单个分段超过四兆字节');
  if (part.offset + part.payload.length > part.totalLength) {
    throw new InputError('分段超出完整归档边界');
  }
  digestBuffer(part.digest);
}

/** 把一份完整归档按固定大小切成连续分片，所有分片共享同一内容指纹。 */
export function splitArchive(id: string, archive: Buffer, chunkSize = 64 * 1024): SegmentPart[] {
  assertHandoverId(id);
  if (!Buffer.isBuffer(archive) || archive.length === 0) throw new InputError('归档字节为空');
  if (archive.length > LIMITS.archiveBytes) throw new InputError('归档超过四兆字节预算');
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > LIMITS.archiveBytes) {
    throw new InputError('分段大小无效');
  }
  const digest = createHash('sha256').update(archive).digest();
  const parts: SegmentPart[] = [];
  let offset = 0;
  while (offset < archive.length) {
    const payload = Buffer.from(archive.subarray(offset, Math.min(offset + chunkSize, archive.length)));
    parts.push({
      id, index: parts.length, total: 0, offset,
      totalLength: archive.length, digest, payload,
    });
    offset += payload.length;
  }
  for (const part of parts) part.total = parts.length;
  return parts;
}

export function encodeSegment(part: SegmentPart): Buffer {
  assertSegmentPart(part);
  const writer = new Writer();
  writer.add(SEGMENT_MAGIC);
  writer.u8(SEGMENT_VERSION);
  writer.u8(0);
  writer.text(part.id);
  writer.u32(part.index);
  writer.u32(part.total);
  writer.u32(part.offset);
  writer.u32(part.totalLength);
  writer.u32(part.payload.length);
  writer.u32(crc32(part.payload));
  writer.add(digestBuffer(part.digest));
  writer.add(part.payload);
  return writer.finish();
}

export function decodeSegment(bytes: Buffer): DecodedSegment {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new WireError('segment-empty', '分段信封为空');
  if (bytes.length > SEGMENT_ENVELOPE_BYTES) {
    throw new WireError('segment-size', '分段信封超过接收预算');
  }
  const input = new Cursor(bytes);
  if (!input.take(SEGMENT_MAGIC.length).equals(SEGMENT_MAGIC)) {
    throw new WireError('segment-magic', '分段包头标记无效');
  }
  if (input.u8() !== SEGMENT_VERSION) throw new WireError('segment-version', '分段协议版本不受支持');
  if (input.u8() !== 0) throw new WireError('segment-flags', '分段保留标记无效');
  const idLength = input.u16();
  const id = input.utf8(idLength);
  assertHandoverId(id);
  const index = input.u32();
  const total = input.u32();
  const offset = input.u32();
  const totalLength = input.u32();
  const payloadLength = input.u32();
  const crc = input.u32();
  const digest = input.take(32);
  if (total < 1 || total > MAX_SEGMENTS || index >= total) {
    throw new WireError('segment-count', '分段序号或总数无效');
  }
  if (totalLength < 1 || totalLength > LIMITS.archiveBytes) {
    throw new WireError('segment-length', '完整归档长度超出四兆字节预算');
  }
  if (payloadLength < 1 || offset + payloadLength > totalLength) {
    throw new WireError('segment-range', '分段偏移或长度超出归档边界');
  }
  const payload = input.take(payloadLength);
  if (input.remaining !== 0) throw new WireError('segment-tail', '分段信封尾部存在多余数据');
  if (crc32(payload) !== crc) throw new WireError('segment-checksum', '分段校验和失败');
  return {
    id, index, total, offset, totalLength, payloadLength, crc,
    digest: Buffer.from(digest), digestHex: digest.toString('hex'), payload,
  };
}
