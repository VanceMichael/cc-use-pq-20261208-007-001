import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeskServer } from '../src/http';
import { CYCLE, DISTRICT, handover } from '../src/fixtures';
import { LIMITS } from '../src/model';
import { Journal } from '../src/desk/journal';
import { scanArchive } from '../src/wire/archive';

async function deskServer<T>(run: (url: URL, directory: string) => Promise<T>, maxUploads?: number): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'ice-http-test-'));
  const server = createDeskServer({ directory, maxUploads });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const listening = server.address();
  assert.ok(listening && typeof listening !== 'string');
  try {
    return await run(new URL('http://127.0.0.1:' + listening.port), directory);
  } finally {
    const shutdown = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await shutdown;
    rmSync(directory, { recursive: true, force: true });
  }
}

function post(url: URL, buffer: Buffer, path = '/archive'): Promise<Response> {
  return fetch(new URL(path, url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(buffer),
  });
}

test('局域入口能完整接收交接归档，再回查、下载、核对记录', () => deskServer(async url => {
  for (const fixture of handover()) {
    const response = await post(url, fixture.bytes);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).state, 'committed');
  }
  const response = await fetch(new URL('/districts/' + DISTRICT + '/brief?cycle=' + CYCLE, url));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const view = await response.json();
  assert.equal(view.routes[0].gate, 'watch');
  assert.equal(view.routes[0].peak, 25);
  const archive = await fetch(new URL('/districts/' + DISTRICT + '/archive?issuer=dispatch', url));
  assert.equal(archive.status, 200);
  assert.equal(archive.headers.get('content-type'), 'application/octet-stream');
  assert.match(archive.headers.get('content-disposition') ?? '', /LDW-EAST-dispatch.iced/);
  const decoded = scanArchive(Buffer.from(await archive.arrayBuffer()));
  assert.equal(decoded.manifest.cycle, CYCLE);
  assert.equal(decoded.entries[0].item.key, 33);
}));

test('浏览归档时只给检查结果，收到截断归档才写接收回执', () => deskServer(async (url, directory) => {
  const bytes = handover()[0].bytes;
  const truncated = bytes.subarray(0, -1);
  const inspect = await post(url, truncated, '/inspect');
  assert.equal(inspect.status, 422);
  assert.equal((await inspect.json()).issues[0].code, 'frame-truncated');
  assert.equal(new Journal(directory).view().receipts.length, 0);
  const rejected = await post(url, truncated);
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).state, 'blocked');
  const accepted = await post(url, bytes);
  assert.equal(accepted.status, 201);
  await accepted.json();
  const listing = await fetch(new URL('/receipts?state=blocked&limit=1', url));
  const body = await listing.json();
  assert.equal(body.sequence, 2);
  assert.equal(body.total, 1);
  assert.equal(body.items[0].state, 'blocked');
  assert.equal(body.nextOffset, null);
}));

test('分页从最新开始，重复导入不会改变总数或上一个页面的锚点', () => deskServer(async url => {
  for (const fixture of handover()) {
    const response = await post(url, fixture.bytes);
    await response.json();
  }
  const first = await (await fetch(new URL('/receipts?limit=1', url))).json();
  assert.equal(first.total, 3);
  assert.equal(first.nextOffset, 1);
  const again = await post(url, handover()[0].bytes);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).state, 'duplicate');
  const next = await (await fetch(new URL('/receipts?limit=2&offset=1', url))).json();
  assert.equal(next.sequence, first.sequence);
  assert.equal(next.total, first.total);
  assert.equal(next.items.length, 2);
  assert.notEqual(first.items[0].digest, next.items[0].digest);
  assert.equal(next.nextOffset, null);
}));

test('输入类型、空请求和查询参数的错误可分开判断', () => deskServer(async url => {
  const wrongType = await fetch(new URL('/archive', url), { method: 'POST', body: 'sample' });
  assert.equal(wrongType.status, 415);
  assert.match((await wrongType.json()).message, /归档字节/);
  const empty = await post(url, Buffer.alloc(0));
  assert.equal(empty.status, 400);
  assert.match((await empty.json()).message, /为空/);
  const repeated = await fetch(new URL('/receipts?offset=1&offset=2', url));
  assert.equal(repeated.status, 400);
  assert.match((await repeated.json()).message, /重复/);
  const unknown = await fetch(new URL('/receipts?limit=200', url));
  assert.equal(unknown.status, 400);
  const missing = await fetch(new URL('/districts/' + DISTRICT + '/brief', url));
  assert.equal(missing.status, 404);
}));

test('声明大小超过预算时拒收且不写台账', () => deskServer(async (url, directory) => {
  const response = await new Promise<{ status?: number; text: string }>((resolve, reject) => {
    const outgoing = request(new URL('/archive', url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': LIMITS.archiveBytes + 1,
      },
    }, incoming => {
      incoming.setEncoding('utf8');
      let text = '';
      incoming.on('data', chunk => { text += chunk; });
      incoming.on('end', () => resolve({ status: incoming.statusCode, text }));
      incoming.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
  assert.equal(response.status, 413);
  assert.match(response.text, /预算/);
  assert.equal(new Journal(directory).view().sequence, 0);
}));

test('台账接收冲突与格式错误区分对调用者有意义', () => deskServer(async (url, directory) => {
  const journal = new Journal(directory);
  writeFileSync(journal.path + '.lock', 'working');
  const collided = await post(url, handover()[0].bytes);
  assert.equal(collided.status, 409);
  assert.match((await collided.json()).message, /正在办理/);
  const badHeader = await post(url, Buffer.from('UNKNOWN'));
  assert.equal(badHeader.status, 422);
  assert.equal((await badHeader.json()).state, 'invalid');
  assert.equal(journal.view().receipts.length, 0);
}));

