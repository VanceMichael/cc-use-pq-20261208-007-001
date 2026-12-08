import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { advisory, CYCLE, DISTRICT, handover, manifest, tile, track } from '../src/fixtures';
import { admit, icePeak, inspectTrack } from '../src/desk/admission';
import { compareCycles } from '../src/desk/delta';
import { receive } from '../src/desk/import';
import { getCycle, Journal } from '../src/desk/journal';
import { briefing, exportCycle } from '../src/desk/release';
import { encodeArchive, scanArchive } from '../src/wire/archive';

function withDesk<T>(operation: (desk: Journal) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'desk-test-'));
  try {
    return operation(new Journal(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function ingest(desk: Journal, entries: Parameters<typeof encodeArchive>[1], issuer: Parameters<typeof manifest>[0], minute = CYCLE) {
  const bytes = encodeArchive(manifest(issuer, minute), entries);
  const result = receive(desk, bytes, new Date('2026-12-08T00:00:00Z'));
  assert.ok('receipt' in result);
  return result.receipt;
}

function complete(desk: Journal, minute = CYCLE): void {
  for (const entry of handover(minute)) {
    assert.equal(receive(desk, entry.bytes).state, 'committed');
  }
}

test('业务入口组合来源、航迹与通告，交接产物保留原来源类别', () => withDesk(desk => {
  complete(desk);
  const snapshot = desk.view();
  assert.equal(snapshot.sequence, 3);
  assert.equal(snapshot.receipts.length, 3);
  const latest = briefing(desk, DISTRICT);
  assert.deepEqual(latest?.counts, { tile: 1, track: 1, advisory: 1 });
  assert.deepEqual(latest?.routes.map(i => [i.key, i.gate, i.advisory, i.peak]), [[22, 'watch', 33, 25]]);
  assert.equal(latest?.routes[0].digest, snapshot.receipts[1].digest);
  const exported = scanArchive(exportCycle(desk, DISTRICT, 'survey'));
  assert.equal(exported.manifest.issuer, 'survey');
  assert.deepEqual(exported.entries.map(i => i.item), [track()]);
  assert.throws(() => exportCycle(desk, 'NO-AREA', 'survey'), /未找到/);
}));

test('先到的通告未被错误发布，随后按完整输入重新送达可接收', () => withDesk(desk => {
  const dispatch = handover()[2];
  const first = receive(desk, dispatch.bytes);
  assert.ok('receipt' in first);
  assert.equal(first.receipt.decisions[0].action, 'withheld');
  assert.match(first.receipt.decisions[0].reason, /缺少/);
  assert.equal(briefing(desk, DISTRICT), undefined);
  for (const bundle of handover().slice(0, 2)) receive(desk, bundle.bytes);
  const duplicate = receive(desk, dispatch.bytes);
  assert.equal(duplicate.state, 'duplicate');
  assert.equal(briefing(desk, DISTRICT)?.routes[0]?.gate, 'unconfirmed');
  ingest(desk, [advisory({ revision: 2 })], 'dispatch');
  assert.equal(briefing(desk, DISTRICT)?.routes[0]?.gate, 'watch');
  assert.equal(desk.view().sequence, 4);
}));

test('发件来源的权限在写入前检查', () => withDesk(desk => {
  const receipt = ingest(desk, [advisory(), tile()], 'station');
  assert.deepEqual(receipt.decisions.map(item => item.action), ['withheld', 'retained']);
  assert.equal(receipt.decisions[0].kind, 'advisory');
  assert.equal(receipt.receivedAt, '2026-12-08T00:00:00.000Z');
  assert.deepEqual(briefing(desk, DISTRICT)?.counts, { tile: 1, track: 0, advisory: 0 });
  assert.throws(() => exportCycle(desk, DISTRICT, 'survey'), /没有可交接记录/);
}));

test('出现相同编号相反内容时不挤掉已有可靠记录', () => withDesk(desk => {
  ingest(desk, [tile()], 'station');
  const receipt = ingest(desk, [
    tile({ revision: 2, confidence: 66 }),
    tile({ revision: 2, confidence: 84 }),
    tile({ revision: 1 }, 93),
  ], 'station');
  assert.deepEqual(receipt.decisions.map(item => item.action), ['withheld', 'withheld', 'retained']);
  const current = getCycle(desk.view(), DISTRICT);
  assert.deepEqual(current?.entries.map(item => item.entry).map(item => [item.key, item.value.revision]), [[11, 1], [93, 1]]);
  assert.equal(receipt.decisions.filter(item => item.reason.includes('冲突')).length, 2);
}));

test('测绘来源同一修订有更高优先级，过时版本和冲突副本保持现有值', () => withDesk(desk => {
  ingest(desk, [tile({ revision: 2, confidence: 60 })], 'station');
  ingest(desk, [tile({ revision: 2, confidence: 72 })], 'survey');
  const stale = ingest(desk, [tile({ revision: 1, confidence: 80 })], 'survey');
  assert.match(stale.decisions[0].reason, /更新记录/);
  const conflict = ingest(desk, [tile({ revision: 2, confidence: 80 })], 'survey');
  assert.match(conflict.decisions[0].reason, /内容冲突/);
  const stored = getCycle(desk.view(), DISTRICT)?.entries[0];
  assert.equal(stored?.issuer, 'survey');
  if (stored?.entry.value.kind !== 'tile') throw new Error('网格未写入');
  assert.equal(stored.entry.value.confidence, 72);
}));

test('无效的新航迹退回，上一笔合规航迹与通告仍可查询', () => withDesk(desk => {
  complete(desk);
  const old = briefing(desk, DISTRICT);
  const invalid = track({ revision: 2, points: [{ east: 0, north: 0, minute: 2 }, { east: 9, north: 0, minute: 3 }] });
  const receipt = ingest(desk, [invalid], 'survey');
  assert.match(receipt.decisions[0].reason, /离开/);
  assert.deepEqual(briefing(desk, DISTRICT), old);
  const records = getCycle(desk.view(), DISTRICT)?.entries;
  assert.equal(records?.find(item => item.entry.value.kind === 'track')?.entry.value.revision, 1);
}));

test('更新网格会撤出不再成立的航迹和通告，保留其他区段周期', () => withDesk(desk => {
  complete(desk);
  complete(desk, CYCLE + 60);
  ingest(desk, [tile({ revision: 2, confidence: 20 })], 'station');
  assert.deepEqual(briefing(desk, DISTRICT, CYCLE)?.counts, { tile: 1, track: 0, advisory: 0 });
  assert.equal(briefing(desk, DISTRICT, CYCLE + 60)?.routes[0]?.gate, 'watch');
  const ledger = desk.view();
  assert.equal(ledger.cycles.length, 2);
  assert.equal(ledger.receipts.length, 7);
}));

test('开放通告受实测冰量影响，停止通告优先于观察', () => withDesk(desk => {
  complete(desk);
  ingest(desk, [advisory({ level: 'open' }, 44), advisory({ level: 'hold' }, 45)], 'dispatch');
  assert.equal(briefing(desk, DISTRICT)?.routes[0].gate, 'hold');
  const changed = tile({ revision: 2, cells: new Array(12).fill(80) });
  ingest(desk, [changed], 'station');
  assert.equal(briefing(desk, DISTRICT)?.routes[0].peak, 80);
  assert.equal(briefing(desk, DISTRICT)?.routes[0].advisory, 45);
  const issues = getCycle(desk.view(), DISTRICT)?.entries;
  assert.ok(!issues?.some(record => record.entry.key === 44));
  assert.ok(issues?.some(record => record.entry.key === 33));
}));

test('错误到期、更换航迹引用与仅有旧周期资料分别给出拒收原因', () => withDesk(desk => {
  complete(desk);
  const same = ingest(desk, [
    advisory({ expires: CYCLE }, 50),
    advisory({ expires: CYCLE + 1441 }, 51),
    advisory({ trackKey: 999 }, 52),
  ], 'dispatch');
  assert.match(same.decisions[0].reason, /失效/);
  assert.match(same.decisions[1].reason, /一个工作日/);
  assert.match(same.decisions[2].reason, /缺少/);
  const next = ingest(desk, [advisory({ expires: CYCLE + 5 }, 55)], 'dispatch', CYCLE + 1);
  assert.match(next.decisions[0].reason, /缺少/);
  assert.equal(briefing(desk, DISTRICT)?.cycle, CYCLE);
}));

test('截断归档留下回执，事务和再次接收保持可追溯', () => withDesk(desk => {
  const good = handover()[0].bytes;
  const cropped = good.subarray(0, -1);
  const blocked = receive(desk, cropped);
  assert.equal(blocked.state, 'blocked');
  assert.equal(desk.view().cycles.length, 0);
  assert.equal(desk.view().sequence, 1);
  assert.equal(desk.view().receipts[0].issues[0].terminal, true);
  assert.equal(receive(desk, good).state, 'committed');
  const after = readFileSync(desk.path);
  assert.equal(receive(desk, cropped).state, 'duplicate');
  assert.ok(after.equals(readFileSync(desk.path)));
  assert.equal(desk.view().sequence, 2);
}));

test('进程中止前的写入失败保留原视图和可再次尝试的锁状态', () => withDesk(desk => {
  complete(desk);
  const raw = readFileSync(desk.path);
  assert.throws(() => desk.edit(ledger => {
    ledger.cycles.length = 0;
    throw new Error('模拟拒绝事务');
  }), /拒绝事务/);
  assert.equal(existsSync(desk.path + '.lock'), false);
  assert.ok(raw.equals(readFileSync(desk.path)));
  writeFileSync(desk.path + '.lock', '');
  assert.throws(() => ingest(desk, [tile({}, 88)], 'station'), /正在办理/);
  assert.ok(raw.equals(readFileSync(desk.path)));
  rmSync(desk.path + '.lock');
  assert.equal(ingest(desk, [tile({}, 88)], 'station').state, 'committed');
  assert.equal(desk.view().sequence, 4);
}));

test('损坏台账不会被自动重建覆盖', () => withDesk(desk => {
  mkdirSync(dirname(desk.path), { recursive: true });
  writeFileSync(desk.path, '{"version":2}');
  assert.throws(() => desk.view(), /结构或版本/);
  assert.throws(() => ingest(desk, [tile()], 'station'), /结构或版本/);
  assert.equal(readFileSync(desk.path, 'utf8'), '{"version":2}');
  assert.equal(existsSync(desk.path + '.lock'), false);
}));

test('比较同一区段的两个周期，能同时看到来源改派和实际冰量变化', () => withDesk(desk => {
  complete(desk);
  complete(desk, CYCLE + 20);
  const changed = tile({ revision: 3, cells: new Array(12).fill(40) });
  ingest(desk, [changed, tile({}, 44)], 'survey', CYCLE + 20);
  const delta = compareCycles(desk, DISTRICT, CYCLE, CYCLE + 20);
  const tileChange = delta.records.find(i => i.id === 'tile/11');
  assert.equal(tileChange?.action, 'reassigned');
  assert.equal(tileChange?.previousRevision, 1);
  assert.equal(tileChange?.revision, 3);
  assert.equal(delta.records.find(i => i.id === 'tile/44')?.action, 'appeared');
  assert.deepEqual(delta.navigational, [{ track: 22, oldPeak: 25, peak: 40 }]);
  assert.throws(() => compareCycles(desk, DISTRICT, CYCLE + 20, CYCLE), /先后/);
  assert.throws(() => compareCycles(desk, DISTRICT, CYCLE, CYCLE + 1), /未登记/);
}));

test('航迹解释随网格边界和置信度变化', () => {
  const sampleTrack = track().value;
  const sampleTile = tile().value;
  if (sampleTrack.kind !== 'track' || sampleTile.kind !== 'tile') throw new Error('夹具类型不符');
  assert.equal(inspectTrack(sampleTrack, sampleTile), undefined);
  assert.equal(icePeak(sampleTrack, sampleTile), 25);
  assert.equal(inspectTrack(sampleTrack, { ...sampleTile, confidence: 13 }), '所引网格置信度不足');
  const invalid = { ...sampleTrack, points: [{ east: -1, north: 0, minute: 1 }, sampleTrack.points[1]] };
  assert.equal(inspectTrack(invalid, sampleTile), '航迹离开所引网格范围');
  const raw = encodeArchive(manifest('station'), [tile()]);
  assert.throws(() => admit(scanArchive(raw), { district: 'OTHER', cycle: CYCLE, entries: [] }), /不一致/);
});

