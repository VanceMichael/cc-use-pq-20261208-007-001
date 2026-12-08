import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { assertManifest, Entry, Footprint, ISSUERS, KINDS, LIMITS, Manifest, WireError } from '../model';
import { crc32, Cursor, Writer } from './cursor';
import { decodePayload, encodePayload } from './payload';

export const MAGIC = Buffer.from('ICED');
const VERSION = 1;
const FRAME_HEADER_BYTES = 18;
const COMPRESSED = 1;

export interface Issue {
  offset: number;
  frame: number;
  key?: number;
  code: string;
  message: string;
  terminal: boolean;
}

export interface LocatedEntry {
  item: Entry;
  frame: number;
  offset: number;
  wireBytes: number;
}

export interface Scan {
  manifest: Manifest;
  digest: string;
  entries: LocatedEntry[];
  issues: Issue[];
  footprint: Footprint;
}

export function archiveDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeManifest(writer: Writer, manifest: Manifest, count: number): void {
  assertManifest(manifest);
  writer.add(MAGIC);
  writer.u8(VERSION);
  writer.u8(ISSUERS.indexOf(manifest.issuer));
  writer.u32(manifest.cycle);
  writer.text(manifest.district);
  writer.u16(count);
}

function readManifest(input: Cursor): [Manifest, number] {
  if (!input.take(MAGIC.length).equals(MAGIC)) {
    throw new WireError('magic', '包头标记无效');
  }
  if (input.u8() !== VERSION) {
    throw new WireError('version', '归档版本不受支持');
  }
  const issuer = ISSUERS[input.u8()];
  const cycle = input.u32();
  const labelBytes = input.u16();
  if (!issuer || labelBytes > 24) {
    throw new WireError('manifest', '来源类型或区段长度无效');
  }
  const manifest = { district: input.utf8(labelBytes), issuer, cycle };
  assertManifest(manifest);
  const count = input.u16();
  if (count > LIMITS.frames) {
    throw new WireError('frame-count', '归档记录数超出上限');
  }
  return [manifest, count];
}

export function encodeArchive(manifest: Manifest, entries: Entry[], compress = true): Buffer {
  if (entries.length > LIMITS.frames) {
    throw new WireError('frame-count', '归档记录数超出上限');
  }
  const writer = new Writer();
  writeManifest(writer, manifest, entries.length);
  let totalSize = writer.finish().length;
  let expanded = 0;
  for (const entry of entries) {
    const raw = encodePayload(entry);
    expanded += raw.length;
    if (raw.length > LIMITS.expandedFrameBytes || expanded > LIMITS.expansionPerArchive) {
      throw new WireError('expanded-size', '展开体积超出上限');
    }
    const candidate = compress ? deflateRawSync(raw, { level: 6 }) : raw;
    const compressed = candidate.length < raw.length;
    const payload = compressed ? candidate : raw;
    totalSize += FRAME_HEADER_BYTES + payload.length;
    if (payload.length > LIMITS.storedFrameBytes || totalSize > LIMITS.archiveBytes) {
      throw new WireError('stored-size', '存储体积超出上限');
    }
    writer.u8(KINDS.indexOf(entry.value.kind));
    writer.u8(compressed ? COMPRESSED : 0);
    writer.u32(entry.key);
    writer.u32(payload.length);
    writer.u32(raw.length);
    writer.u32(crc32(payload));
    writer.add(payload);
  }
  return writer.finish();
}

function rawPayload(payload: Buffer, flags: number, expected: number): Buffer {
  if (expected < 2 || expected > LIMITS.expandedFrameBytes) {
    throw new WireError('expanded-size', '记录声明的展开体积超出上限');
  }
  if (flags !== 0 && flags !== COMPRESSED) {
    throw new WireError('compression', '记录压缩标记无效');
  }
  if (flags === 0) {
    if (payload.length !== expected) {
      throw new WireError('expanded-length', '原始体积与声明不一致');
    }
    return payload;
  }
  try {
    const decoded = inflateRawSync(payload, { maxOutputLength: expected, info: true }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    if (decoded.buffer.length !== expected || decoded.engine.bytesWritten !== payload.length) {
      throw new WireError('expanded-length', '压缩记录体积与声明不一致');
    }
    return decoded.buffer;
  } catch (error) {
    if (error instanceof WireError) throw error;
    throw new WireError('inflate', '压缩记录无法在声明体积内解码');
  }
}

export function scanArchive(bytes: Buffer): Scan {
  if (bytes.length > LIMITS.archiveBytes) {
    throw new WireError('archive-size', '归档体积超出上限');
  }
  const input = new Cursor(bytes);
  const [manifest, count] = readManifest(input);
  const result: Scan = {
    manifest,
    digest: archiveDigest(bytes),
    entries: [],
    issues: [],
    footprint: { bytes: bytes.length, expandedBytes: 0, acceptedBytes: 0, frames: 0 },
  };
  for (let index = 0; index < count; index += 1) {
    const offset = input.consumed;
    if (input.remaining < FRAME_HEADER_BYTES) {
      result.issues.push({ frame: index, offset, code: 'frame-header', message: '记录头未完整到达', terminal: true });
      break;
    }
    const kind = KINDS[input.u8()];
    const flags = input.u8();
    const key = input.u32();
    const stored = input.u32();
    const expanded = input.u32();
    const checksum = input.u32();
    if (stored > input.remaining) {
      result.issues.push({ frame: index, offset, key, code: 'frame-truncated', message: '记录体未完整到达', terminal: true });
      break;
    }
    const payload = input.take(stored);
    result.footprint.frames += 1;
    try {
      if (!kind || stored > LIMITS.storedFrameBytes) {
        throw new WireError('frame-format', '记录类型或记录体积不受支持');
      }
      if (crc32(payload) !== checksum) {
        throw new WireError('checksum', '记录校验失败');
      }
      if (expanded > LIMITS.expandedFrameBytes || result.footprint.expandedBytes + expanded > LIMITS.expansionPerArchive) {
        throw new WireError('expansion-budget', '归档展开体积余量不足');
      }
      result.footprint.expandedBytes += expanded;
      const item = decodePayload(kind, key, rawPayload(payload, flags, expanded));
      const wireBytes = FRAME_HEADER_BYTES + stored;
      result.entries.push({ item, frame: index, offset, wireBytes });
      result.footprint.acceptedBytes += wireBytes;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      result.issues.push({
        frame: index, offset, key,
        code: error instanceof WireError ? error.code : 'value',
        message: error.message,
        terminal: false,
      });
    }
  }
  if (!result.issues.some(issue => issue.terminal) && input.remaining > 0) {
    result.issues.push({
      frame: count, offset: input.consumed, code: 'archive-tail', message: '归档尾部存在额外字节', terminal: true,
    });
  }
  return result;
}

