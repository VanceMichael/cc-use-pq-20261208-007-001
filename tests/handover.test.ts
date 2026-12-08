import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CYCLE, DISTRICT, handover, manifest, tile } from '../src/fixtures';
import { encodeArchive } from '../src/wire/archive';
import { Journal } from '../src/desk/journal';
import { receive } from '../src/desk/import';
import { briefing } from '../src/desk/release';
import { decodeSegment, encodeSegment, splitArchive } from '../src/handover/segment';
import { HandoverStore } from '../src/handover/store';
import { LIMITS } from '../src/model';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function withDesk<T>(operation: (store: HandoverStore, desk: Journal, directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'handover-test-'));
  try {
    const desk = new Journal(directory);
    const store = new HandoverStore(directory, bytes => receive(desk, bytes));
    return operation(store, desk, directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function submitParts(store: HandoverStore, id: string, archive: Buffer, chunkSize = 31,
  order?: number[]) {
  const parts = splitArchive(id, archive, chunkSize);
  const sequence = order ?? parts.map((_, index) => index);
  const outcomes = sequence.map(index => store.submit(parts[index]));
  return { parts, outcomes };
}

function receiptCountForDigest(desk: Journal, digest: string): number {
  return desk.view().receipts.filter(receipt => receipt.digest === digest).length;
}

test('分段信封往返保留身份字段，损坏与截断分别给出原因', () => {
  const archive = handover()[0].bytes;
  const [part] = splitArchive('HO-CODEC', archive, 4096);
  const encoded = encodeSegment(part);
  const decoded = decodeSegment(encoded);
  assert.equal(decoded.id, 'HO-CODEC');
  assert.equal(decoded.index, 0);
  assert.equal(decoded.total, 1);
  assert.equal(decoded.totalLength, archive.length);
  assert.equal(decoded.digestHex, sha256(archive));
  assert.ok(decoded.payload.equals(archive));

  const badMagic = Buffer.from(encoded);
  badMagic[0] = 0;
  assert.throws(() => decodeSegment(badMagic), /包头标记/);
  const badCrc = Buffer.from(encoded);
  badCrc[encoded.length - 1] ^= 1;
  assert.throws(() => decodeSegment(badCrc), /校验和/);
  assert.throws(() => decodeSegment(encoded.subarray(0, encoded.length - 3)), /未完整/);
  assert.throws(() => encodeSegment({ ...part, id: '坏 编号' }), /交接编号/);
});

test('乱序收齐尾段前保持等待，齐套后同一交接只入账一次，末段重投被认出', () => withDesk((store, desk) => {
  const archive = handover()[0].bytes;
  const digest = sha256(archive);
  const parts = splitArchive('HO-ONCE', archive, 11);
  const order = parts.map((_, index) => index).reverse();
  const outcomes = order.map(index => store.submit(parts[index]));
  assert.ok(parts.length >= 5, '测试需要多段才能覆盖乱序');
  for (const outcome of outcomes.slice(0, -1)) {
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.equal(outcome.handover.state, 'waiting');
  }
  const last = outcomes[outcomes.length - 1];
  assert.equal(last.ok, true);
  if (!last.ok) throw new Error('齐套提交应成功');
  assert.equal(last.handover.state, 'completed');
  assert.equal(last.handover.missing.length, 0);
  assert.equal(last.handover.booking?.outcome, 'committed');
  assert.equal(last.handover.booking?.digest, digest);
  assert.equal(receiptCountForDigest(desk, digest), 1);
  assert.equal(desk.view().sequence, 1);

  // 回执晚到：最后一段再次送达，以及整组重投，都不得二次入账。
  const duplicateLast = store.submit(parts[parts.length - 1]);
  assert.equal(duplicateLast.ok, true);
  if (duplicateLast.ok) {
    assert.equal(duplicateLast.ack.state, 'duplicate');
    assert.equal(duplicateLast.handover.state, 'completed');
  }
  for (const part of parts) {
    const again = store.submit(part);
    assert.equal(again.ok, true);
    if (again.ok) assert.equal(again.ack.state, 'duplicate');
  }
  assert.equal(receiptCountForDigest(desk, digest), 1);
  assert.equal(desk.view().sequence, 1);
}));

test('服务重启后继续辨认已收段，补齐尾段并完成入账', () => {
  const directory = mkdtempSync(join(tmpdir(), 'handover-restart-'));
  try {
    const archive = handover()[1].bytes;
    const digest = sha256(archive);
    const parts = splitArchive('HO-RESTART', archive, 29);
    const desk1 = new Journal(directory);
    const store1 = new HandoverStore(directory, bytes => receive(desk1, bytes));
    for (const part of parts.slice(0, -1)) store1.submit(part);
    assert.equal(store1.get('HO-RESTART')?.receivedSegments, parts.length - 1);
    assert.deepEqual(store1.get('HO-RESTART')?.missing, [parts.length - 1]);
    const persisted = readdirSync(join(directory, 'handovers'));
    assert.ok(persisted.some(name => name.endsWith('.json')));
    assert.ok(existsSync(join(directory, 'handovers', persisted.find(name => !name.endsWith('.json'))!)));

    // 模拟跨班重启：新进程重新打开同一台账目录。
    const desk2 = new Journal(directory);
    const store2 = new HandoverStore(directory, bytes => receive(desk2, bytes));
    const view = store2.get('HO-RESTART');
    assert.equal(view?.receivedSegments, parts.length - 1);
    assert.deepEqual(view?.missing, [parts.length - 1]);
    const finished = store2.submit(parts[parts.length - 1]);
    assert.equal(finished.ok, true);
    if (finished.ok) {
      assert.equal(finished.handover.state, 'completed');
      assert.equal(finished.handover.booking?.outcome, 'committed');
    }
    assert.equal(receiptCountForDigest(desk2, digest), 1);

    // 重启后晚到的末段重复送达仍然只认一次。
    const desk3 = new Journal(directory);
    const store3 = new HandoverStore(directory, bytes => receive(desk3, bytes));
    const late = store3.submit(parts[parts.length - 1]);
    assert.equal(late.ok, true);
    if (late.ok) assert.equal(late.ack.state, 'duplicate');
    assert.equal(receiptCountForDigest(desk3, digest), 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('末段写入后、入账前中断，重启恢复时自动补齐且不重复入账', () => {
  const directory = mkdtempSync(join(tmpdir(), 'handover-crash-'));
  try {
    const archive = handover()[2].bytes;
    const digest = sha256(archive);
    const parts = splitArchive('HO-CRASH', archive, 37);
    const failing = new HandoverStore(directory, () => {
      throw new Error('模拟入账事务中断');
    });
    for (const part of parts.slice(0, -1)) failing.submit(part);
    assert.throws(() => failing.submit(parts[parts.length - 1]), /模拟入账事务中断/);
    assert.equal(failing.get('HO-CRASH')?.state, 'waiting');

    const desk = new Journal(directory);
    const recovered = new HandoverStore(directory, bytes => receive(desk, bytes));
    const view = recovered.get('HO-CRASH');
    assert.equal(view?.state, 'completed');
    assert.equal(view?.booking?.digest, digest);
    assert.equal(receiptCountForDigest(desk, digest), 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('单个未完成交接声明超过四兆字节时禁止进入分段存储', () => withDesk(store => {
  const rogue: Parameters<HandoverStore['submit']>[0] = {
    id: 'HO-BUDGET', index: 0, total: 1, offset: 0,
    totalLength: LIMITS.archiveBytes + 1,
    digest: sha256(Buffer.from('budget')),
    payload: Buffer.from([1]),
  };
  assert.throws(() => store.submit(rogue), /四兆字节/);
  assert.equal(store.get('HO-BUDGET'), undefined);
}));

test('同编号混入同区段另一份归档的段时判定内容冲突且不写台账', () => withDesk((store, desk) => {
  const archiveA = handover()[0].bytes;
  const archiveB = encodeArchive(manifest('station', CYCLE), [tile({ revision: 2, confidence: 66 })]);
  const partsA = splitArchive('HO-CONFLICT', archiveA, 31);
  const partsB = splitArchive('HO-CONFLICT-B', archiveB, 31);

  const first = store.submit(partsA[0]);
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.handover.state, 'waiting');

  // 补传误接：B 归档的段带着 A 的交接编号到达，身份指纹不一致。
  const misrouted = store.submit({ ...partsB[0], id: 'HO-CONFLICT' });
  assert.equal(misrouted.ok, false);
  if (!misrouted.ok) {
    assert.equal(misrouted.code, 'identity-mismatch');
    assert.match(misrouted.message, /另一份归档/);
    assert.equal(misrouted.handover.state, 'conflict');
  }
  assert.equal(store.get('HO-CONFLICT')?.state, 'conflict');
  assert.equal(store.get('HO-CONFLICT')?.conflicts.length, 1);
  assert.equal(desk.view().receipts.length, 0);
  assert.equal(desk.view().cycles.length, 0);

  // 冲突是粘性的： genuine 尾段也不能把污染交接拼成结果。
  const later = store.submit(partsA[1]);
  assert.equal(later.ok, false);
  if (!later.ok) assert.equal(later.code, 'identity-mismatch');
  assert.equal(desk.view().receipts.length, 0);

  // 撤销污染交接后，同一编号用完整正确的段重新补传可以完成。
  assert.equal(store.abort('HO-CONFLICT'), true);
  assert.equal(store.get('HO-CONFLICT'), undefined);
  const retried = submitParts(store, 'HO-CONFLICT', archiveA, 31);
  const final = retried.outcomes[retried.outcomes.length - 1];
  assert.equal(final.ok, true);
  if (final.ok) {
    assert.equal(final.handover.state, 'completed');
    assert.equal(final.handover.booking?.digest, sha256(archiveA));
  }
  assert.equal(receiptCountForDigest(desk, sha256(archiveA)), 1);
}));

test('同序号不同内容判为段内容冲突，完全相同的段重投为重复', () => withDesk(store => {
  const archive = handover()[0].bytes;
  const parts = splitArchive('HO-INDEX', archive, 4096);
  assert.equal(parts.length, 1);
  const first = store.submit(parts[0]);
  assert.equal(first.ok, true);

  // 身份字段（指纹/长度/布局）不变，但同一序号的载荷被换成不同字节。
  const swapped: typeof parts[0] = {
    ...parts[0],
    payload: Buffer.alloc(archive.length, 9),
  };
  const clash = store.submit(swapped);
  assert.equal(clash.ok, false);
  if (!clash.ok) {
    assert.equal(clash.code, 'index-content-mismatch');
    assert.equal(clash.handover.state, 'conflict');
  }

  // 冲突撤销后，原段再次送达可正常识别并完成。
  assert.equal(store.abort('HO-INDEX'), true);
  const retried = store.submit(parts[0]);
  assert.equal(retried.ok, true);
  if (retried.ok) assert.equal(retried.handover.state, 'completed');
  const duplicate = store.submit(parts[0]);
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) assert.equal(duplicate.ack.state, 'duplicate');
}));

test('齐套后重组指纹与绑定不符时判定冲突且不调用入账', () => withDesk((store, desk) => {
  const archive = handover()[0].bytes;
  const part: Parameters<HandoverStore['submit']>[0] = {
    id: 'HO-DIGEST', index: 0, total: 1, offset: 0,
    totalLength: archive.length,
    digest: sha256(Buffer.from('this-declares-a-different-archive')),
    payload: archive,
  };
  const result = store.submit(part);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'archive-digest-mismatch');
    assert.equal(result.handover.state, 'conflict');
    assert.match(result.message, /没有可信来源/);
  }
  assert.equal(desk.view().receipts.length, 0);
  assert.equal(store.get('HO-DIGEST')?.booking, undefined);
}));

test('分段齐套但范围不能连续覆盖时判定布局冲突', () => withDesk(store => {
  const digest = sha256(Buffer.from('layout'));
  const first: Parameters<HandoverStore['submit']>[0] = {
    id: 'HO-LAYOUT', index: 0, total: 2, offset: 0, totalLength: 10, digest,
    payload: Buffer.from([1, 2]),
  };
  const second: Parameters<HandoverStore['submit']>[0] = {
    id: 'HO-LAYOUT', index: 1, total: 2, offset: 5, totalLength: 10, digest,
    payload: Buffer.from([3, 4]),
  };
  assert.equal(store.submit(first).ok, true);
  const result = store.submit(second);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'layout-mismatch');
    assert.equal(result.handover.state, 'conflict');
  }
}));

test('同一周期两份内容不同的交接交错到达也不串段、不串回执', () => withDesk((store, desk) => {
  const archiveA = encodeArchive(manifest('station', CYCLE), [tile()]);
  const archiveB = encodeArchive(manifest('station', CYCLE), [tile({ revision: 2, confidence: 84 })]);
  const partsA = splitArchive('HO-ISO-A', archiveA, 23);
  const partsB = splitArchive('HO-ISO-B', archiveB, 23);
  const count = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < count; i += 1) {
    if (partsA[i]) store.submit(partsA[i]);
    if (partsB[i]) store.submit(partsB[i]);
  }
  const viewA = store.get('HO-ISO-A');
  const viewB = store.get('HO-ISO-B');
  assert.equal(viewA?.state, 'completed');
  assert.equal(viewB?.state, 'completed');
  assert.equal(viewA?.booking?.digest, sha256(archiveA));
  assert.equal(viewB?.booking?.digest, sha256(archiveB));
  assert.notEqual(viewA?.booking?.receipt?.digest, viewB?.booking?.receipt?.digest);
  assert.equal(viewA?.booking?.receipt?.district, DISTRICT);
  assert.equal(viewA?.booking?.receipt?.cycle, CYCLE);
  assert.equal(receiptCountForDigest(desk, sha256(archiveA)), 1);
  assert.equal(receiptCountForDigest(desk, sha256(archiveB)), 1);
  const ledger = desk.view();
  assert.equal(ledger.receipts.length, 2);
  const cycle = ledger.cycles.find(item => item.district === DISTRICT && item.cycle === CYCLE);
  const storedTile = cycle?.entries.find(item => item.entry.value.kind === 'tile');
  assert.equal(storedTile?.entry.value.kind === 'tile' && storedTile.entry.value.revision, 2);
  assert.equal(storedTile?.digest, sha256(archiveB));
}));

test('补齐前原周期查询不受等待中的交接影响，补齐后新内容才生效', () => withDesk((store, desk) => {
  for (const file of handover()) {
    assert.equal(receive(desk, file.bytes).state, 'committed');
  }
  const before = briefing(desk, DISTRICT, CYCLE);
  assert.deepEqual(before?.counts, { tile: 1, track: 1, advisory: 1 });
  assert.equal(before?.routes[0]?.gate, 'watch');
  assert.equal(before?.routes[0]?.peak, 25);

  const revised = encodeArchive(manifest('station', CYCLE), [tile({ revision: 3, cells: new Array(12).fill(40) })]);
  const parts = splitArchive('HO-PENDING', revised, 9);
  assert.ok(parts.length > 2);
  store.submit(parts[0]);
  store.submit(parts[1]);
  assert.equal(store.get('HO-PENDING')?.state, 'waiting');

  // 等待补传期间，原周期照常返回已提交的观测。
  const during = briefing(desk, DISTRICT, CYCLE);
  assert.equal(during?.routes[0]?.peak, 25);
  assert.deepEqual(during?.counts, { tile: 1, track: 1, advisory: 1 });

  for (const part of parts.slice(2)) store.submit(part);
  assert.equal(store.get('HO-PENDING')?.state, 'completed');
  const after = briefing(desk, DISTRICT, CYCLE);
  assert.equal(after?.routes[0]?.peak, 40);
  assert.equal(receiptCountForDigest(desk, sha256(revised)), 1);
}));

test('交接列表可按状态过滤，等待中的交接尚无可查周期', () => withDesk(store => {
  const archive = handover()[0].bytes;
  const parts = splitArchive('HO-LIST', archive, 11);
  assert.ok(parts.length > 1);
  store.submit(parts[0]);
  assert.equal(store.list({ state: 'waiting' }).some(item => item.id === 'HO-LIST'), true);
  assert.equal(store.list({ state: 'completed' }).some(item => item.id === 'HO-LIST'), false);
  assert.equal(store.list({ district: DISTRICT, cycle: CYCLE }).length, 0);
  const all = store.list();
  assert.equal(all.some(item => item.id === 'HO-LIST' && item.missing.length === parts.length - 1), true);
}));
