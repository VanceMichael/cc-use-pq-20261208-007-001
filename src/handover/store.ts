import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { integerIn, LIMITS } from '../model';
import { crc32 } from '../wire/cursor';
import type { ReceiveResult } from '../desk/import';
import { Journal, Receipt } from '../desk/journal';
import { receive } from '../desk/import';
import { assertHandoverId, assertSegmentPart, SegmentPart } from './segment';

export type HandoverStateName = 'waiting' | 'completed' | 'conflict';
export type SegmentAckState = 'stored' | 'duplicate';

export interface ConflictRecord {
  code: string;
  message: string;
  at: string;
  index?: number;
  expected?: unknown;
  actual?: unknown;
}

export interface SegmentMeta {
  index: number;
  total: number;
  offset: number;
  length: number;
  crc: number;
  sha256: string;
  receivedAt: string;
}

export interface BookingRecord {
  outcome: ReceiveResult['state'];
  digest: string;
  code?: string;
  message?: string;
  receipt?: Receipt;
}

interface StoredHandover {
  version: 1;
  id: string;
  state: HandoverStateName;
  digest: string;
  totalLength: number;
  totalSegments: number;
  segments: SegmentMeta[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  district?: string;
  cycle?: number;
  conflicts: ConflictRecord[];
  conflict?: ConflictRecord;
  booking?: BookingRecord;
}

export interface HandoverView extends Omit<StoredHandover, 'segments'> {
  segments: SegmentMeta[];
  receivedSegments: number;
  receivedBytes: number;
  missing: number[];
}

export interface SegmentAck {
  index: number;
  state: SegmentAckState;
  handoverCreated: boolean;
}

export type SegmentSubmitResult =
  | { ok: true; ack: SegmentAck; handover: HandoverView }
  | { ok: false; code: string; message: string; handover: HandoverView };

export type BookFunction = (bytes: Buffer) => ReceiveResult;

export class HandoverStoreError extends Error {
  constructor(readonly httpStatus: number, readonly code: string, message: string) {
    super(message);
    this.name = 'HandoverStoreError';
  }
}

export class HandoverBusyError extends HandoverStoreError {
  constructor() {
    super(409, 'handover-busy', '另一分段事务正在办理，请稍后重新提交');
    this.name = 'HandoverBusyError';
  }
}

const HANDOVER_FILE_BUDGET = 16 * 1024 * 1024;
const DIGEST_HEX = /^[0-9a-f]{64}$/u;

function blankRecord(id: string, part: SegmentPart, now: string): StoredHandover {
  return {
    version: 1,
    id,
    state: 'waiting',
    digest: typeof part.digest === 'string' ? part.digest : part.digest.toString('hex'),
    totalLength: part.totalLength,
    totalSegments: part.total,
    segments: [],
    createdAt: now,
    updatedAt: now,
    conflicts: [],
  };
}

function assertStored(value: unknown): asserts value is StoredHandover {
  const r = value as Partial<StoredHandover> | null;
  if (!r || r.version !== 1 || typeof r.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(r.id)
      || !['waiting', 'completed', 'conflict'].includes(r.state as string)
      || !DIGEST_HEX.test(r.digest ?? '')
      || !integerIn(r.totalLength ?? 0, 1, LIMITS.archiveBytes)
      || !integerIn(r.totalSegments ?? 0, 1, 4096)
      || !Array.isArray(r.segments) || r.segments.length > (r.totalSegments ?? 0)
      || !Array.isArray(r.conflicts)) {
    throw new Error('分段交接台账结构或版本无效');
  }
  const totalLength = r.totalLength ?? 0;
  const totalSegments = r.totalSegments ?? 0;
  const indices = new Set<number>();
  for (const segment of r.segments) {
    if (!segment || !integerIn(segment.index, 0, totalSegments - 1)
        || indices.has(segment.index)
        || !integerIn(segment.total, 1, 4096) || segment.total !== totalSegments
        || !integerIn(segment.offset, 0, totalLength - 1)
        || !integerIn(segment.length, 1, LIMITS.archiveBytes)
        || segment.offset + segment.length > totalLength
        || !Number.isInteger(segment.crc) || !DIGEST_HEX.test(segment.sha256)
        || typeof segment.receivedAt !== 'string') {
      throw new Error('分段交接记录无效');
    }
    indices.add(segment.index);
  }
  if (r.booking !== undefined) {
    const booking = r.booking as Partial<BookingRecord>;
    if (!booking || !['committed', 'blocked', 'duplicate', 'invalid'].includes(booking.outcome as string)
        || !DIGEST_HEX.test(booking.digest ?? '')) {
      throw new Error('分段交接入账记录无效');
    }
  }
}

export class HandoverStore {
  private readonly root: string;
  private readonly directory: string;
  private readonly book: BookFunction;

  constructor(directory: string, book?: BookFunction) {
    this.root = resolve(directory);
    this.directory = join(this.root, 'handovers');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.book = book ?? ((bytes: Buffer) => receive(new Journal(this.root), bytes));
    this.recover();
  }

  private key(id: string): string {
    return createHash('sha256').update('ice-handover:' + id).digest('hex');
  }

  private statePath(id: string): string {
    return join(this.directory, this.key(id) + '.json');
  }

  private blobDirectory(id: string): string {
    return join(this.directory, this.key(id));
  }

  private blobPath(id: string, index: number): string {
    return join(this.blobDirectory(id), index + '.part');
  }

  private lockPath(id: string): string {
    return join(this.directory, this.key(id) + '.lock');
  }

  private withLock<T>(id: string, operation: () => T): T {
    const marker = this.lockPath(id);
    let fd: number;
    try {
      fd = openSync(marker, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HandoverBusyError();
      throw error;
    }
    try {
      return operation();
    } finally {
      closeSync(fd);
      try {
        unlinkSync(marker);
      } catch {
        // 锁文件可能已被外部清理
      }
    }
  }

  private writeJsonAtomic(path: string, value: unknown): void {
    const body = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(body, 'utf8') > HANDOVER_FILE_BUDGET) {
      throw new HandoverStoreError(500, 'handover-file', '交接台账体积超出写入预算');
    }
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, body, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    } finally {
      if (existsSync(temporary)) {
        try {
          unlinkSync(temporary);
        } catch {
          // 临时文件清理失败不影响主流程
        }
      }
    }
  }

  private writeBlobAtomic(id: string, index: number, payload: Buffer): void {
    const directory = this.blobDirectory(id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = this.blobPath(id, index);
    const temporary = target + '.' + randomUUID() + '.tmp';
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, payload);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  }

  private readRecord(id: string): StoredHandover | undefined {
    const path = this.statePath(id);
    if (!existsSync(path)) return undefined;
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    assertStored(value);
    return value;
  }

  private readRecordFile(path: string): StoredHandover {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    assertStored(value);
    return value;
  }

  private writeRecord(record: StoredHandover): void {
    this.writeJsonAtomic(this.statePath(record.id), record);
  }

  toView(record: StoredHandover): HandoverView {
    const indices = new Set(record.segments.map(segment => segment.index));
    const missing: number[] = [];
    for (let index = 0; index < record.totalSegments; index += 1) {
      if (!indices.has(index)) missing.push(index);
    }
    return {
      ...record,
      segments: [...record.segments].sort((a, b) => a.index - b.index),
      receivedSegments: record.segments.length,
      receivedBytes: record.segments.reduce((total, segment) => total + segment.length, 0),
      missing,
    };
  }

  get(id: string): HandoverView | undefined {
    assertHandoverId(id);
    const record = this.readRecord(id);
    return record ? this.toView(record) : undefined;
  }

  list(filter: { district?: string; cycle?: number; state?: HandoverStateName } = {}): HandoverView[] {
    const names = readdirSync(this.directory).filter(name => name.endsWith('.json'));
    const views = names.map(name => this.toView(this.readRecordFile(join(this.directory, name))));
    return views
      .filter(view => (filter.state === undefined || view.state === filter.state)
        && (filter.district === undefined || view.district === filter.district)
        && (filter.cycle === undefined || view.cycle === filter.cycle))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
  }

  abort(id: string): boolean {
    assertHandoverId(id);
    return this.withLock(id, () => {
      if (!this.readRecord(id)) return false;
      rmSync(this.blobDirectory(id), { recursive: true, force: true });
      unlinkSync(this.statePath(id));
      return true;
    });
  }

  /** 启动恢复：辨认磁盘上已经收到的段，并把已齐套但未入账的交接补齐。 */
  recover(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.directory).filter(name => name.endsWith('.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const name of names) {
      let record: StoredHandover;
      try {
        record = this.readRecordFile(join(this.directory, name));
      } catch {
        // 损坏的交接文件保持原样，交由调用方通过具体查询暴露；不在启动时重建。
        continue;
      }
      if (record.state !== 'waiting' || record.segments.length !== record.totalSegments) continue;
      try {
        this.withLock(record.id, () => {
          const current = this.readRecord(record.id);
          if (current && current.state === 'waiting' && current.segments.length === current.totalSegments) {
            this.finalizeLocked(current, new Date().toISOString());
          }
        });
      } catch {
        // 锁占用或入账事务暂时失败时保持等待状态，后续提交或重启会再次补齐。
      }
    }
  }

  submit(input: SegmentPart, at: Date = new Date()): SegmentSubmitResult {
    assertSegmentPart(input);
    const now = at.toISOString();
    return this.withLock(input.id, () => this.submitLocked(input, now));
  }

  private conflictResult(record: StoredHandover, conflict: ConflictRecord): SegmentSubmitResult {
    return { ok: false, code: conflict.code, message: conflict.message, handover: this.toView(record) };
  }

  private markConflict(record: StoredHandover, conflict: ConflictRecord): ConflictRecord {
    record.conflicts.push(conflict);
    record.conflict = conflict;
    record.state = 'conflict';
    record.updatedAt = conflict.at;
    this.writeRecord(record);
    return conflict;
  }

  private submitLocked(input: SegmentPart, now: string): SegmentSubmitResult {
    const id = input.id;
    const digestHex = typeof input.digest === 'string' ? input.digest : input.digest.toString('hex');
    const sha256 = createHash('sha256').update(input.payload).digest('hex');
    const crc = crc32(input.payload);
    const existing = this.readRecord(id);
    const created = !existing;
    let record = existing ?? blankRecord(id, input, now);

    if (record.state === 'conflict') {
      return this.conflictResult(record, record.conflict ?? {
        code: 'handover-conflict', message: '该交接已处于段内容冲突状态', at: now,
      });
    }

    // 内容身份绑定：同一交接编号只允许同一指纹、同一长度、同一段布局。
    if (record.digest !== digestHex || record.totalLength !== input.totalLength
        || record.totalSegments !== input.total) {
      const conflict = this.markConflict(record, {
        code: 'identity-mismatch',
        message: '到达分段的归档指纹、总长度或段数与该交接已确认内容不一致，疑似串入同区段的另一份归档',
        at: now, index: input.index,
        expected: { digest: record.digest, totalLength: record.totalLength, totalSegments: record.totalSegments },
        actual: { digest: digestHex, totalLength: input.totalLength, totalSegments: input.total },
      });
      return this.conflictResult(record, conflict);
    }

    const sameIndex = record.segments.find(segment => segment.index === input.index);
    if (sameIndex) {
      if (sameIndex.sha256 === sha256 && sameIndex.length === input.payload.length) {
        // 回执晚到导致的末段重投：认出已收段，不重复占用、不重复入账。
        return {
          ok: true,
          ack: { index: input.index, state: 'duplicate', handoverCreated: false },
          handover: this.toView(record),
        };
      }
      const conflict = this.markConflict(record, {
        code: 'index-content-mismatch',
        message: `第 ${input.index} 段已收到不同内容，旧段与新段不能拼入同一交接`,
        at: now, index: input.index,
        expected: { sha256: sameIndex.sha256, length: sameIndex.length, crc: sameIndex.crc },
        actual: { sha256, length: input.payload.length, crc },
      });
      return this.conflictResult(record, conflict);
    }

    const rangeEnd = input.offset + input.payload.length;
    for (const segment of record.segments) {
      const segmentEnd = segment.offset + segment.length;
      if (input.offset < segmentEnd && segment.offset < rangeEnd) {
        const conflict = this.markConflict(record, {
          code: 'segment-range-overlap',
          message: `第 ${input.index} 段与已收第 ${segment.index} 段的字节范围重叠，段布局冲突`,
          at: now, index: input.index,
          expected: { index: segment.index, offset: segment.offset, length: segment.length },
          actual: { index: input.index, offset: input.offset, length: input.payload.length },
        });
        return this.conflictResult(record, conflict);
      }
    }

    const receivedBytes = record.segments.reduce((total, segment) => total + segment.length, 0);
    if (receivedBytes + input.payload.length > LIMITS.archiveBytes) {
      throw new HandoverStoreError(413, 'handover-budget', '单个未完成交接占用超过四兆字节');
    }

    this.writeBlobAtomic(id, input.index, input.payload);
    record.segments.push({
      index: input.index,
      total: input.total,
      offset: input.offset,
      length: input.payload.length,
      crc,
      sha256,
      receivedAt: now,
    });
    record.updatedAt = now;
    this.writeRecord(record);

    if (record.segments.length === record.totalSegments) {
      const conflict = this.finalizeLocked(record, now);
      if (conflict) return this.conflictResult(record, conflict);
    }
    return {
      ok: true,
      ack: { index: input.index, state: 'stored', handoverCreated: created },
      handover: this.toView(record),
    };
  }

  /** 齐套后校验布局与指纹，重组归档并只入账一次；返回冲突记录（如有）。 */
  private finalizeLocked(record: StoredHandover, now: string): ConflictRecord | undefined {
    const metas = [...record.segments].sort((a, b) => a.offset - b.offset || a.index - b.index);
    const layoutProblem = this.checkLayout(record, metas);
    if (layoutProblem) {
      return this.markConflict(record, {
        code: 'layout-mismatch',
        message: '分段齐套但字节范围不能连续覆盖完整归档，拒绝拼合',
        at: now,
        ...layoutProblem,
      });
    }

    const assembled = Buffer.alloc(record.totalLength);
    for (const meta of metas) {
      const part = readFileSync(this.blobPath(record.id, meta.index));
      if (part.length !== meta.length) {
        throw new HandoverStoreError(500, 'segment-missing-blob', `第 ${meta.index} 段内容文件缺失`);
      }
      part.copy(assembled, meta.offset);
    }
    const digest = createHash('sha256').update(assembled).digest('hex');
    if (digest !== record.digest) {
      return this.markConflict(record, {
        code: 'archive-digest-mismatch',
        message: '重组归档的指纹与交接绑定不一致，拼出的结果没有可信来源',
        at: now,
        expected: { digest: record.digest },
        actual: { digest },
      });
    }

    const outcome = this.book(assembled);
    const booking: BookingRecord = outcome.state === 'invalid'
      ? { outcome: outcome.state, digest: outcome.digest, code: outcome.code, message: outcome.message }
      : { outcome: outcome.state, digest: outcome.receipt.digest, receipt: outcome.receipt };
    record.state = 'completed';
    record.completedAt = now;
    record.updatedAt = now;
    record.booking = booking;
    if (outcome.state !== 'invalid') {
      record.district = outcome.receipt.district;
      record.cycle = outcome.receipt.cycle;
    }
    this.writeRecord(record);
    return undefined;
  }

  private checkLayout(
    record: StoredHandover,
    metas: SegmentMeta[],
  ): { expected?: unknown; actual?: unknown } | undefined {
    if (metas.length !== record.totalSegments) {
      return { expected: { segments: record.totalSegments }, actual: { segments: metas.length } };
    }
    let cursor = 0;
    for (const meta of metas) {
      if (meta.offset !== cursor) {
        return {
          expected: { offset: cursor },
          actual: { index: meta.index, offset: meta.offset },
        };
      }
      cursor += meta.length;
    }
    if (cursor !== record.totalLength) {
      return { expected: { totalLength: record.totalLength }, actual: { covered: cursor } };
    }
    return undefined;
  }
}
