import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { advisory, manifest, tile, track } from '../src/fixtures';
import { Entry, LIMITS } from '../src/model';
import { encodeArchive, scanArchive } from '../src/wire/archive';
import { crc32, Cursor, Writer } from '../src/wire/cursor';
import { decodePayload, encodePayload } from '../src/wire/payload';

function stationPair() {
  const entries = [tile(), tile({ width: 2, height: 1, cells: [10, 11] }, 12)];
  const bytes = encodeArchive(manifest('station'), entries, false);
  return { entries, bytes, scan: scanArchive(bytes) };
}

function assertRecovered(bytes: Buffer, code: string, secondKey: number) {
  const actual = scanArchive(bytes);
  assert.deepEqual(actual.entries.map(record => record.item.key), [secondKey]);
  assert.equal(actual.issues.length, 1);
  assert.equal(actual.issues[0].code, code);
  assert.equal(actual.issues[0].terminal, false);
  assert.equal(actual.issues[0].frame, 0);
  assert.equal(actual.footprint.frames, 2);
}

test('游标读取失败保留边界，字节序与有符号坐标按合同解释', () => {
  const writer = new Writer();
  writer.u8(21);
  writer.u16(513);
  writer.i16(-30);
  writer.u32(2 ** 27);
  writer.text('冰区');
  const buffer = writer.finish();
  const input = new Cursor(buffer);
  assert.equal(input.u8(), 21);
  assert.equal(input.u16(), 513);
  assert.equal(input.i16(), -30);
  assert.equal(input.u32(), 2 ** 27);
  assert.throws(() => input.take(-5), /长度无效/);
  assert.equal(input.consumed, 9);
  const length = input.u16();
  assert.equal(length, 6);
  assert.throws(() => input.take(7), /未完整/);
  assert.equal(input.remaining, 6);
  assert.throws(() => input.finish(), /多余/);
  assert.equal(input.utf8(6), '冰区');
  assert.equal(input.remaining, 0);
  input.finish();
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('归档记录类型无关时可以留在同一归档供检查，但保留原始顺序与帧位置', () => {
  const entries = [advisory(), tile(), track()];
  const bytes = encodeArchive(manifest('dispatch'), entries, false);
  const output = scanArchive(bytes);
  assert.deepEqual(output.manifest, manifest('dispatch'));
  assert.equal(output.digest.length, 64);
  assert.deepEqual(output.entries.map(e => e.item), entries);
  assert.deepEqual(output.entries.map(e => e.frame), [0, 1, 2]);
  assert.ok(output.entries[1].offset > output.entries[0].offset);
  assert.equal(output.footprint.acceptedBytes, output.entries.reduce((n, item) => n + item.wireBytes, 0));
  assert.equal(output.footprint.bytes, bytes.length);
  assert.equal(output.issues.length, 0);
});

test('归档头格式错误会产生具体原因且不会误读为有效包', () => {
  const { bytes } = stationPair();
  const wrongMagic = Buffer.from(bytes);
  wrongMagic[0] = 0;
  const wrongVersion = Buffer.from(bytes);
  wrongVersion[4] = 2;
  const wrongIssuer = Buffer.from(bytes);
  wrongIssuer[5] = 99;
  const wrongLabelSize = Buffer.from(bytes);
  wrongLabelSize.writeUInt16BE(40, 10);
  assert.throws(() => scanArchive(wrongMagic), /包头标记/);
  assert.throws(() => scanArchive(wrongVersion), /版本/);
  assert.throws(() => scanArchive(wrongIssuer), /来源类型/);
  assert.throws(() => scanArchive(wrongLabelSize), /长度/);
  assert.throws(() => scanArchive(Buffer.alloc(2)), /未完整/);
});

test('超出归档预算的输入禁止进入解码', () => {
  assert.throws(() => scanArchive(Buffer.alloc(LIMITS.archiveBytes + 1)), /归档体积/);
  const entries = Array.from({ length: LIMITS.frames + 1 }, (_, i) => tile({}, i + 1));
  assert.throws(() => encodeArchive(manifest('station'), entries), /记录数/);
  const { bytes, scan } = stationPair();
  bytes.writeUInt16BE(LIMITS.frames + 1, scan.entries[0].offset - 2);
  assert.throws(() => scanArchive(bytes), /记录数/);
});

test('只隔离校验失败的记录并继续使用可信的下一帧边界', () => {
  const { bytes, entries, scan } = stationPair();
  bytes[scan.entries[0].offset + 18] ^= 1;
  assertRecovered(bytes, 'checksum', entries[1].key);
  const issue = scanArchive(bytes).issues[0];
  assert.equal(issue.offset, scan.entries[0].offset);
  assert.equal(issue.key, entries[0].key);
});

test('完整但具有未知类型或压缩标记的记录给出各自原因', () => {
  const { bytes, entries, scan } = stationPair();
  const type = Buffer.from(bytes);
  type[scan.entries[0].offset] = 0xff;
  assertRecovered(type, 'frame-format', entries[1].key);
  const flags = Buffer.from(bytes);
  flags[scan.entries[0].offset + 1] = 4;
  assertRecovered(flags, 'compression', entries[1].key);
});

test('无法定位的尾帧截断不当作普通记录错误', () => {
  const { bytes, scan } = stationPair();
  const header = scanArchive(bytes.subarray(0, scan.entries[1].offset + 3));
  assert.equal(header.entries.length, 1);
  assert.equal(header.issues[0].code, 'frame-header');
  assert.equal(header.issues[0].terminal, true);
  const body = scanArchive(bytes.subarray(0, bytes.length - 1));
  assert.equal(body.entries.length, 1);
  assert.equal(body.issues[0].code, 'frame-truncated');
  assert.equal(body.issues[0].key, 12);
  assert.equal(body.issues[0].terminal, true);
  assert.equal(body.footprint.frames, 1);
});

test('尾部附加数据与有效记录严格区分', () => {
  const { bytes, scan } = stationPair();
  const actual = scanArchive(Buffer.concat([bytes, Buffer.from([7, 3, 0])]));
  assert.deepEqual(actual.entries, scan.entries);
  assert.equal(actual.issues.length, 1);
  assert.equal(actual.issues[0].code, 'archive-tail');
  assert.equal(actual.issues[0].offset, bytes.length);
  assert.equal(actual.issues[0].terminal, true);
});

test('记录被声明为压缩时检查实际消费长度和展开长度', () => {
  const entry = tile({ width: 30, height: 30, cells: Array.from({ length: 900 }, (_, i) => i % 42) });
  const compressed = encodeArchive(manifest('station'), [entry], true);
  const output = scanArchive(compressed);
  assert.deepEqual(output.entries[0].item, entry);
  const offset = output.entries[0].offset;
  assert.equal(compressed[offset + 1], 1);
  const larger = Buffer.from(compressed);
  larger.writeUInt32BE(compressed.readUInt32BE(offset + 10) + 2, offset + 10);
  assert.equal(scanArchive(larger).issues[0].code, 'expanded-length');
  const tooSmall = Buffer.from(compressed);
  tooSmall.writeUInt32BE(2, offset + 10);
  assert.equal(scanArchive(tooSmall).issues[0].code, 'inflate');
  const oversized = Buffer.from(compressed);
  oversized.writeUInt32BE(LIMITS.expandedFrameBytes + 1, offset + 10);
  assert.equal(scanArchive(oversized).issues[0].code, 'expansion-budget');
  const appended = Buffer.concat([compressed, Buffer.from([0])]);
  appended.writeUInt32BE(appended.length - offset - 18, offset + 6);
  appended.writeUInt32BE(crc32(appended.subarray(offset + 18)), offset + 14);
  assert.equal(scanArchive(appended).issues[0].code, 'expanded-length');
});

test('合法校验和不能代替内部网格游程约束', () => {
  const { bytes, scan, entries } = stationPair();
  const offset = scan.entries[0].offset;
  const internal = offset + 18;
  const wireEnd = offset + scan.entries[0].wireBytes;
  bytes[internal + 5] = 250;
  bytes.writeUInt32BE(crc32(bytes.subarray(internal, wireEnd)), offset + 14);
  assertRecovered(bytes, 'tile-run', entries[1].key);
  const emptyRun = encodePayload(tile({ width: 2, height: 1, cells: [4, 4] }));
  emptyRun[5] = 0;
  assert.throws(() => decodePayload('tile', 11, emptyRun), /游程无效/);
  const shortRun = encodePayload(tile({ width: 2, height: 1, cells: [4, 4] }));
  shortRun[5] = 1;
  assert.throws(() => decodePayload('tile', 11, shortRun), /覆盖/);
});

test('坏的压缩体只进入本地合成归档错误报告', () => {
  const raw = Buffer.alloc(72, 9);
  const compressed = deflateRawSync(raw).subarray(0, 1);
  const { bytes, scan } = stationPair();
  const frame = scan.entries[0];
  const begin = frame.offset + 18;
  const next = scan.entries[1].offset;
  const replacement = Buffer.concat([bytes.subarray(0, begin), compressed, bytes.subarray(next)]);
  replacement[frame.offset + 1] = 1;
  replacement.writeUInt32BE(compressed.length, frame.offset + 6);
  replacement.writeUInt32BE(raw.length, frame.offset + 10);
  replacement.writeUInt32BE(crc32(compressed), frame.offset + 14);
  assertRecovered(replacement, 'inflate', 12);
});

test('通告 UTF-8 损坏、未知级别和残留字节具有独立检查', () => {
  const original = encodePayload(advisory({ reason: '冰' }));
  const unknown = Buffer.from(original);
  unknown[10] = 0xff;
  assert.throws(() => decodePayload('advisory', 33, unknown), /级别/);
  const brokenText = Buffer.from(original);
  brokenText[17] = 0xc0;
  assert.throws(() => decodePayload('advisory', 33, brokenText), /UTF-8/);
  assert.throws(() => decodePayload('advisory', 33, Buffer.concat([original, Buffer.from([0])])), /多余/);
});

test('压缩和未压缩归档共用相同的业务值约束', () => {
  const entries: Entry[] = [tile(), track(), advisory()];
  for (const entry of entries) {
    const result = decodePayload(entry.value.kind, entry.key, encodePayload(entry));
    assert.deepEqual(result, entry);
  }
  const input = encodePayload(track());
  input.writeUInt16BE(11, 7);
  assert.throws(() => decodePayload('track', 22, input), /体积/);
  assert.throws(() => encodePayload(track({ points: [] })), /点数/);
  assert.throws(() => encodePayload(tile({ confidence: 101 })), /范围/);
  assert.throws(() => encodePayload(advisory({ reason: '\n' })), /理由/);
});

