import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { InputError, integerIn, isIssuer, LIMITS, validDistrict, WireError } from './model';
import { Journal } from './desk/journal';
import { briefing, exportCycle } from './desk/release';
import { receive } from './desk/import';
import { scanArchive } from './wire/archive';

export interface DeskHTTPOptions {
  directory: string;
  maxUploads?: number;
}

interface Reply {
  status: number;
  body?: unknown;
  bytes?: Buffer;
  disposition?: string;
}

class HTTPError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function parameters(url: URL, supported: ReadonlySet<string>): void {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!supported.has(key) || seen.has(key)) {
      throw new HTTPError(400, '存在重复或未知的查询参数');
    }
    seen.add(key);
  }
}

function minuteParam(url: URL, name: string): number | undefined {
  const value = url.searchParams.get(name);
  if (value === null) return undefined;
  if (!/^[1-9][0-9]{0,9}$/u.test(value) || !integerIn(Number(value), 1, LIMITS.maxMinute)) {
    throw new HTTPError(400, '无效的周期查询分钟');
  }
  return Number(value);
}

function paging(url: URL): { offset: number; limit: number } {
  const offsetText = url.searchParams.get('offset') ?? '0';
  const limitText = url.searchParams.get('limit') ?? '25';
  if (!/^[0-9]{1,6}$/u.test(offsetText) || !/^[0-9]{1,3}$/u.test(limitText)) {
    throw new HTTPError(400, '回执分页参数应为整数');
  }
  const offset = Number(offsetText);
  const limit = Number(limitText);
  if (limit < 1 || limit > 100) {
    throw new HTTPError(400, '每页回执数量应为 1 到 100');
  }
  return { offset, limit };
}

function requireMethod(req: IncomingMessage, method: 'GET' | 'POST'): void {
  if (req.method !== method) throw new HTTPError(405, '此入口不接受该请求方法');
}

function validateEncoding(req: IncomingMessage): void {
  const type = req.headers['content-type']?.split(';', 1)[0]?.trim();
  const encoding = req.headers['content-encoding'];
  if (type !== 'application/octet-stream' || (encoding && encoding !== 'identity')) {
    throw new HTTPError(415, '请发送未经 HTTP 再压缩的归档字节');
  }
  if (req.headers['content-length'] !== undefined) {
    const size = Number(req.headers['content-length']);
    if (!integerIn(size, 0, LIMITS.archiveBytes)) throw new HTTPError(413, '归档长度超过接收预算');
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  validateEncoding(req);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(part)) throw new HTTPError(400, '归档上传需要二进制字节');
    size += part.length;
    if (size > LIMITS.archiveBytes) {
      req.resume();
      throw new HTTPError(413, '归档长度超过接收预算');
    }
    parts.push(part);
  }
  if (size === 0) throw new HTTPError(400, '归档为空');
  return Buffer.concat(parts, size);
}

function receipts(url: URL, journal: Journal): Reply {
  parameters(url, new Set(['district', 'digest', 'state', 'offset', 'limit']));
  const district = url.searchParams.get('district');
  const digest = url.searchParams.get('digest');
  const state = url.searchParams.get('state');
  if ((district !== null && !validDistrict(district)) || (digest !== null && !/^[0-9a-f]{64}$/u.test(digest))) {
    throw new HTTPError(400, '区段或归档指纹无效');
  }
  if (state !== null && state !== 'committed' && state !== 'blocked') {
    throw new HTTPError(400, '回执状态无效');
  }
  const { offset, limit } = paging(url);
  const snapshot = journal.view();
  const matching = snapshot.receipts.filter(receipt => (district === null || receipt.district === district)
    && (digest === null || receipt.digest === digest) && (state === null || receipt.state === state)).reverse();
  const page = matching.slice(offset, offset + limit);
  return {
    status: 200,
    body: {
      sequence: snapshot.sequence,
      total: matching.length,
      nextOffset: offset + page.length < matching.length ? offset + page.length : null,
      items: page,
    },
  };
}

function routeBrief(url: URL, journal: Journal, district: string): Reply {
  parameters(url, new Set(['cycle']));
  const info = briefing(journal, district, minuteParam(url, 'cycle'));
  if (!info) throw new HTTPError(404, '找不到可查询的区段周期');
  return { status: 200, body: info };
}

function routeExport(url: URL, journal: Journal, district: string): Reply {
  parameters(url, new Set(['issuer', 'cycle']));
  const issuer = url.searchParams.get('issuer');
  if (!isIssuer(issuer)) throw new HTTPError(400, '交接来源无效');
  const cycle = minuteParam(url, 'cycle');
  const bytes = exportCycle(journal, district, issuer, cycle);
  return {
    status: 200,
    bytes,
    disposition: 'attachment; filename="' + district + '-' + issuer + '.iced"',
  };
}

function views(req: IncomingMessage, url: URL, journal: Journal): Reply {
  requireMethod(req, 'GET');
  if (url.pathname === '/' || url.pathname === '/health') {
    parameters(url, new Set());
    return { status: 200, body: { service: '海冰交接台', status: 'running' } };
  }
  if (url.pathname === '/receipts') return receipts(url, journal);
  const path = /^\/districts\/([A-Z][A-Z0-9-]{1,23})\/(brief|archive)$/u.exec(url.pathname);
  if (path?.[2] === 'brief') return routeBrief(url, journal, path[1]);
  if (path?.[2] === 'archive') return routeExport(url, journal, path[1]);
  throw new HTTPError(404, '没有此入口');
}

async function upload(req: IncomingMessage, url: URL, journal: Journal): Promise<Reply> {
  requireMethod(req, 'POST');
  parameters(url, new Set());
  const bytes = await readBody(req);
  if (url.pathname === '/inspect') {
    const scan = scanArchive(bytes);
    return {
      status: scan.issues.some(issue => issue.terminal) ? 422 : 200,
      body: {
        manifest: scan.manifest,
        digest: scan.digest,
        issues: scan.issues,
        footprint: scan.footprint,
        entries: scan.entries.map(item => ({
          frame: item.frame, offset: item.offset, key: item.item.key, type: item.item.value.kind,
        })),
      },
    };
  }
  const outcome = receive(journal, bytes);
  const invalid = outcome.state === 'invalid' || outcome.state === 'blocked';
  return {
    status: invalid ? 422 : outcome.state === 'duplicate' ? 200 : 201,
    body: outcome,
  };
}

function describeError(error: unknown): Reply {
  if (error instanceof HTTPError) return { status: error.status, body: { message: error.message } };
  if (error instanceof WireError || error instanceof InputError) {
    return { status: 422, body: { message: error.message } };
  }
  if (error instanceof Error && error.message.startsWith('另一接收事务')) {
    return { status: 409, body: { message: error.message } };
  }
  return { status: 500, body: { message: '交接台暂时无法完成该操作' } };
}

function send(response: ServerResponse, reply: Reply): void {
  const output = reply.bytes ?? Buffer.from(JSON.stringify(reply.body) + '\n', 'utf8');
  const headers: Record<string, string | number> = {
    'content-type': reply.bytes ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'content-length': output.byteLength,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (reply.disposition) headers['content-disposition'] = reply.disposition;
  response.writeHead(reply.status, headers);
  response.end(output);
}

export function createDeskServer(options: DeskHTTPOptions): Server {
  const maximum = options.maxUploads ?? 3;
  if (!integerIn(maximum, 1, 12)) throw new RangeError('并发上传容量应为 1 到 12');
  const journal = new Journal(options.directory);
  let uploads = 0;
  async function handle(request: IncomingMessage): Promise<Reply> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/archive' && url.pathname !== '/inspect') return views(request, url, journal);
    validateEncoding(request);
    if (uploads >= maximum) {
      request.resume();
      throw new HTTPError(503, '归档接收繁忙，请稍后重试');
    }
    uploads += 1;
    try {
      return await upload(request, url, journal);
    } finally {
      uploads -= 1;
    }
  }
  const server = createServer({
    requestTimeout: 15000, keepAliveTimeout: 3500, maxHeaderSize: 8192,
  }, (request, response) => {
    void handle(request).catch(describeError).then(reply => {
      if (!response.destroyed) send(response, reply);
    });
  });
  server.headersTimeout = 10000;
  return server;
}

if (require.main === module) {
  const raw = process.env.PORT ?? '4175';
  const port = /^[0-9]+$/u.test(raw) ? Number(raw) : NaN;
  if (!integerIn(port, 0, 65535)) {
    process.stderr.write('端口无效\n');
    process.exitCode = 2;
  } else {
    const server = createDeskServer({ directory: process.env.ICE_DESK_DIRECTORY ?? './desk-data' });
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address !== 'string') {
        process.stdout.write('海冰交接台监听 127.0.0.1:' + address.port + '\n');
      }
    });
    process.on('SIGTERM', () => server.close());
    process.on('SIGINT', () => server.close());
  }
}

