import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISTRICT, handover, manifest, tile } from './fixtures';
import { receive } from './desk/import';
import { Journal } from './desk/journal';
import { briefing, exportCycle } from './desk/release';
import { encodeArchive, scanArchive } from './wire/archive';
import { splitArchive } from './handover/segment';
import { HandoverStore } from './handover/store';

const work = mkdtempSync(join(tmpdir(), 'ice-desk-'));
try {
  const desk = new Journal(work);
  const files = handover();
  for (const file of files) {
    const received = receive(desk, file.bytes);
    assert.equal(received.state, 'committed');
    console.log(file.name, received.state);
  }
  assert.equal(receive(desk, files[0].bytes).state, 'duplicate');
  const before = briefing(desk, DISTRICT);
  assert.equal(before?.routes[0]?.gate, 'watch');
  const patch = encodeArchive(manifest('station'), [tile({ revision: 2 }, 32), tile({ revision: 2 }, 45)], false);
  const first = scanArchive(patch).entries[0];
  patch[first.offset + 18] ^= 1;
  const received = receive(desk, patch);
  assert.equal(received.state, 'committed');
  assert.equal(scanArchive(patch).issues[0]?.code, 'checksum');
  assert.deepEqual(briefing(desk, DISTRICT)?.counts, { tile: 2, track: 1, advisory: 1 });
  assert.equal(scanArchive(exportCycle(desk, DISTRICT, 'station')).entries.length, 2);
  console.log('交接台完成来源核对、损坏记录隔离和离线再导出');

  // 分段补传交接：跨班断传、尾段晚到重投、重启续认、同区段异归档冲突隔离。
  const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const store = new HandoverStore(work, bytes => receive(desk, bytes));
  const segmented = encodeArchive(manifest('station'), [
    tile({ revision: 4, confidence: 88, cells: new Array(12).fill(55) }),
  ], false);
  const parts = splitArchive('HO-ACCEPT-001', segmented, 13);
  assert.ok(parts.length > 2);
  for (const index of parts.map((_, i) => i).reverse()) {
    const outcome = store.submit(parts[index]);
    assert.equal(outcome.ok, true);
  }
  const handoverOne = store.get('HO-ACCEPT-001');
  assert.equal(handoverOne?.state, 'completed');
  assert.equal(handoverOne?.booking?.digest, digestOf(segmented));
  assert.equal(desk.view().receipts.filter(r => r.digest === digestOf(segmented)).length, 1);
  console.log('分段交接', 'HO-ACCEPT-001', '齐套入账', handoverOne?.booking?.outcome, '段数', parts.length);

  // 最后一段因回执晚到再次送达；重启后新实例仍认出已收段。
  assert.equal(store.submit(parts[parts.length - 1]).ok, true);
  const restartedStore = new HandoverStore(work, bytes => receive(desk, bytes));
  const lateAck = restartedStore.submit(parts[parts.length - 1]);
  assert.equal(lateAck.ok, true);
  if (lateAck.ok) assert.equal(lateAck.ack.state, 'duplicate');
  assert.equal(desk.view().receipts.filter(r => r.digest === digestOf(segmented)).length, 1);
  console.log('重启后续认已收段，晚到末段按重复处理，归档只入账一次');

  // 同一周期、内容不同的第二份交接正常完成，回执各自独立。
  const other = encodeArchive(manifest('station'), [tile({ revision: 5, confidence: 61 })], false);
  const otherParts = splitArchive('HO-ACCEPT-002', other, 13);
  for (const part of otherParts) {
    const outcome = restartedStore.submit(part);
    assert.equal(outcome.ok, true);
  }
  assert.equal(restartedStore.get('HO-ACCEPT-002')?.booking?.digest, digestOf(other));

  // 补传误接：另一份归档的段挂到 HO-ACCEPT-CONF 编号下，必须判冲突且不入账。
  restartedStore.submit({ ...parts[0], id: 'HO-ACCEPT-CONF' });
  const misrouted = restartedStore.submit({ ...otherParts[0], id: 'HO-ACCEPT-CONF' });
  assert.equal(misrouted.ok, false);
  if (!misrouted.ok) {
    assert.equal(misrouted.code, 'identity-mismatch');
    assert.equal(misrouted.handover.state, 'conflict');
  }
  assert.equal(restartedStore.get('HO-ACCEPT-CONF')?.booking, undefined);
  assert.equal(desk.view().receipts.filter(r => r.digest === digestOf(other)).length, 1);
  assert.notEqual(
    restartedStore.get('HO-ACCEPT-001')?.booking?.receipt?.digest,
    restartedStore.get('HO-ACCEPT-002')?.booking?.receipt?.digest,
  );
  console.log('同区段异归档误接被判定为段内容冲突，两份交接未串段、未串回执');
  console.log('分段补传交接验收通过');
} finally {
  rmSync(work, { recursive: true, force: true });
}
