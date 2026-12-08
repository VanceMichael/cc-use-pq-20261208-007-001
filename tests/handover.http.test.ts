import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeskServer } from '../src/http';
import { CYCLE, DISTRICT, handover, manifest, tile } from '../src/fixtures';
import { encodeArchive } from '../src/wire/archive';
import { encodeSegment, splitArchive } from '../src/handover/segment';
import { Journal } from '../src/desk/journal';
import { LIMITS } from '../src/model';

interface ServerHandle {
  url: URL;
  directory: string;
  close: () => Promise<void>;
}

async function startServer(directory: string): Promise<ServerHandle> {
  const server = createDeskServer({ directory });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    url: new URL('http://127.0.0.1:' + address.port),
    directory,
    close: async () => {
      const shutdown = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await shutdown;
    },
  };
}

async function withServer<T>(run: (server: ServerHandle) => Promise<T> | T): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'ice-handover-http-'));
  const server = await startServer(directory);
  try {
    return await run(server);
  } finally {
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function postSegment(url: URL, part: ReturnType<typeof splitArchive>[number]): Promise<Response> {
  return fetch(new URL('/handovers/segments', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(encodeSegment(part)),
  });
}

async function postSegments(url: URL, id: string, archive: Buffer, chunkSize = 33): Promise<ReturnType<typeof splitArchive>> {
  const parts = splitArchive(id, archive, chunkSize);
  for (const part of parts) {
    const response = await postSegment(url, part);
    assert.equal(response.status, 200);
    const body = await response.json() as { state: string };
    assert.equal(body.state, part.index === parts.length - 1 ? 'completed' : 'waiting');
  }
  return parts;
}

test('HTTP 分段交接完整流程、回查、末段重投与同目录重启续认', () => withServer(async server => {
  const { url, directory } = server;
  const archive = handover()[0].bytes;
  const digest = digestOf(archive);
  const parts = await postSegments(url, 'HO-HTTP-1', archive);

  const detail = await (await fetch(new URL('/handovers/HO-HTTP-1', url))).json();
  assert.equal(detail.state, 'completed');
  assert.equal(detail.digest, digest);
  assert.equal(detail.receivedSegments, parts.length);
  assert.equal(detail.booking.outcome, 'committed');

  const listing = await (await fetch(new URL('/handovers?state=completed', url))).json();
  assert.equal(listing.total, 1);
  assert.equal(listing.items[0].id, 'HO-HTTP-1');
  const allListing = await (await fetch(new URL('/handovers', url))).json();
  assert.equal(allListing.total, 1);
  assert.equal(allListing.items[0].state, 'completed');
  const waitingListing = await (await fetch(new URL('/handovers?state=waiting', url))).json();
  assert.equal(waitingListing.total, 0);

  const duplicate = await postSegment(url, parts[parts.length - 1]);
  assert.equal(duplicate.status, 200);
  const duplicateBody = await duplicate.json() as { ack: { state: string } };
  assert.equal(duplicateBody.ack.state, 'duplicate');

  // 重启服务进程（同一台账目录）：已收段仍可辨认，重复末段依旧幂等。
  await server.close();
  const restarted = await startServer(directory);
  try {
    const afterRestart = await (await fetch(new URL('/handovers/HO-HTTP-1', restarted.url))).json();
    assert.equal(afterRestart.state, 'completed');
    assert.equal(afterRestart.receivedSegments, parts.length);
    const late = await postSegment(restarted.url, parts[parts.length - 1]);
    assert.equal((await late.json() as { ack: { state: string } }).ack.state, 'duplicate');
    const receipts = new Journal(directory).view().receipts.filter(item => item.digest === digest);
    assert.equal(receipts.length, 1);

    // 第二个交接在重启前只收到尾段之外的前缀，重启后补齐。
    const survey = handover()[1].bytes;
    const surveyParts = splitArchive('HO-HTTP-2', survey, 27);
    for (const part of surveyParts.slice(0, -1)) {
      const response = await postSegment(restarted.url, part);
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { state: string }).state, 'waiting');
    }
    const detailBeforeLast = await (await fetch(new URL('/handovers/HO-HTTP-2', restarted.url))).json();
    assert.deepEqual(detailBeforeLast.missing, [surveyParts.length - 1]);
    const lastResponse = await postSegment(restarted.url, surveyParts[surveyParts.length - 1]);
    assert.equal(lastResponse.status, 200);
    assert.equal((await lastResponse.json() as { state: string }).state, 'completed');
  } finally {
    await restarted.close();
  }
}));

test('HTTP 误接同区段另一份归档返回 409 冲突，且不产生回执', () => withServer(async server => {
  const { url } = server;
  const archiveA = handover()[0].bytes;
  const archiveB = encodeArchive(manifest('station', CYCLE), [tile({ revision: 2, confidence: 66 })]);
  const partsA = splitArchive('HO-HTTP-CONF', archiveA, 31);
  const partsB = splitArchive('HO-HTTP-OTHER', archiveB, 31);

  const first = await postSegment(url, partsA[0]);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { state: string }).state, 'waiting');

  const rogue = { ...partsB[0], id: 'HO-HTTP-CONF' };
  const conflict = await postSegment(url, rogue);
  assert.equal(conflict.status, 409);
  const body = await conflict.json() as { state: string; code: string; handover: { state: string } };
  assert.equal(body.state, 'conflict');
  assert.equal(body.code, 'identity-mismatch');
  assert.equal(body.handover.state, 'conflict');

  const detail = await (await fetch(new URL('/handovers/HO-HTTP-CONF', url))).json();
  assert.equal(detail.state, 'conflict');
  const all = await (await fetch(new URL('/handovers', url))).json();
  assert.equal(all.total, 1);
  assert.equal(all.items[0].state, 'conflict');
  const receipts = await (await fetch(new URL('/receipts', url))).json();
  assert.equal(receipts.total, 0);

  const removed = await fetch(new URL('/handovers/HO-HTTP-CONF', url), { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).aborted, true);
  const missing = await fetch(new URL('/handovers/HO-HTTP-CONF', url));
  assert.equal(missing.status, 404);
}));

test('HTTP 两个同周期不同内容交接各自回执可按指纹回查，互不携带', () => withServer(async server => {
  const { url } = server;
  const archiveA = encodeArchive(manifest('station', CYCLE), [tile()]);
  const archiveB = encodeArchive(manifest('station', CYCLE), [tile({ revision: 2, confidence: 84 })]);
  const partsA = splitArchive('HO-HTTP-IA', archiveA, 23);
  const partsB = splitArchive('HO-HTTP-IB', archiveB, 23);
  const count = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < count; i += 1) {
    if (partsA[i]) await postSegment(url, partsA[i]);
    if (partsB[i]) await postSegment(url, partsB[i]);
  }
  const digestA = digestOf(archiveA);
  const digestB = digestOf(archiveB);
  for (const digest of [digestA, digestB]) {
    const response = await fetch(new URL('/receipts?digest=' + digest, url));
    const body = await response.json() as { total: number; items: Array<{ digest: string }> };
    assert.equal(body.total, 1);
    assert.equal(body.items[0].digest, digest);
  }
  const viewA = await (await fetch(new URL('/handovers/HO-HTTP-IA', url))).json();
  const viewB = await (await fetch(new URL('/handovers/HO-HTTP-IB', url))).json();
  assert.equal(viewA.booking.receipt.digest, digestA);
  assert.equal(viewB.booking.receipt.digest, digestB);
  assert.equal(viewA.booking.receipt.district, DISTRICT);
  assert.equal(viewA.booking.receipt.cycle, CYCLE);
}));

test('HTTP 信封错误、类型错误、未知编号和非法过滤参数分别返回明确状态', () => withServer(async server => {
  const { url } = server;
  const badMagic = await fetch(new URL('/handovers/segments', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('NOT-A-SEGMENT'),
  });
  assert.equal(badMagic.status, 422);
  assert.match((await badMagic.json()).message, /分段/);

  const wrongType = await fetch(new URL('/handovers/segments', url), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'sample',
  });
  assert.equal(wrongType.status, 415);

  const unknown = await fetch(new URL('/handovers/NO-SUCH-ID', url));
  assert.equal(unknown.status, 404);

  const badState = await fetch(new URL('/handovers?state=bogus', url));
  assert.equal(badState.status, 400);
  assert.match((await badState.json()).message, /交接状态/);

  const tooLarge = await fetch(new URL('/handovers/segments', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.alloc(LIMITS.archiveBytes + 300),
  });
  assert.equal(tooLarge.status, 413);
}));

function digestOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
