import { WireError } from '../model';

const decoder = new TextDecoder('utf-8', { fatal: true });

export class Cursor {
  private offset = 0;

  constructor(private readonly source: Buffer) {}

  get consumed(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.source.length - this.offset;
  }

  take(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new WireError('length', '字段长度无效');
    }
    if (length > this.remaining) {
      throw new WireError('truncated', '字段未完整到达');
    }
    const start = this.offset;
    this.offset += length;
    return this.source.subarray(start, this.offset);
  }

  u8(): number {
    return this.take(1).readUInt8(0);
  }

  u16(): number {
    return this.take(2).readUInt16BE(0);
  }

  u32(): number {
    return this.take(4).readUInt32BE(0);
  }

  i16(): number {
    return this.take(2).readInt16BE(0);
  }

  utf8(length: number): string {
    const bytes = this.take(length);
    try {
      return decoder.decode(bytes);
    } catch {
      throw new WireError('text', '字符串不能按 UTF-8 解码');
    }
  }

  finish(): void {
    if (this.remaining !== 0) {
      throw new WireError('trailing', '结构尾部出现多余数据');
    }
  }
}

export class Writer {
  private readonly chunks: Buffer[] = [];
  private length = 0;

  add(bytes: Buffer): void {
    this.chunks.push(bytes);
    this.length += bytes.length;
  }

  u8(value: number): void {
    const bytes = Buffer.alloc(1);
    bytes.writeUInt8(value);
    this.add(bytes);
  }

  u16(value: number): void {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(value);
    this.add(bytes);
  }

  i16(value: number): void {
    const bytes = Buffer.alloc(2);
    bytes.writeInt16BE(value);
    this.add(bytes);
  }

  u32(value: number): void {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    this.add(bytes);
  }

  text(value: string): void {
    const bytes = Buffer.from(value, 'utf8');
    this.u16(bytes.length);
    this.add(bytes);
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks, this.length);
  }
}

// CRC is for accidental corruption in a transport package. Identity and
// provenance are recorded separately from the checksum by the import desk.
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let next = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    next = next & 1 ? (next >>> 1) ^ 0xedb88320 : next >>> 1;
  }
  return next >>> 0;
});

export function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

