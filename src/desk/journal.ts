import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertEntry, Footprint, integerIn, isIssuer, LIMITS, validDistrict } from '../model';
import { Issue } from '../wire/archive';
import { Cycle, Decision, entryID } from './admission';

export interface Receipt {
  digest: string;
  district: string;
  cycle: number;
  state: 'committed' | 'blocked';
  decisions: Decision[];
  issues: Issue[];
  footprint: Footprint;
  receivedAt: string;
}

export interface Ledger {
  version: 1;
  sequence: number;
  cycles: Cycle[];
  receipts: Receipt[];
}

const LEDGER_BYTES = 24 * 1024 * 1024;
const SNAPSHOTS = 36;
const RECEIPTS = 512;
const DIGEST = /^[a-f0-9]{64}$/u;

function blankLedger(): Ledger {
  return { version: 1, sequence: 0, cycles: [], receipts: [] };
}

function assertStored(value: unknown): asserts value is Ledger {
  const state = value as Partial<Ledger> | null;
  if (!state || state.version !== 1 || !integerIn(state.sequence, 0, Number.MAX_SAFE_INTEGER)
      || !Array.isArray(state.cycles) || state.cycles.length > SNAPSHOTS
      || !Array.isArray(state.receipts) || state.receipts.length > RECEIPTS) {
    throw new Error('桌面台账结构或版本无效');
  }
  const cycles = new Set<string>();
  for (const item of state.cycles) {
    const key = item?.district + '/' + item?.cycle;
    if (!item || !validDistrict(item.district) || !integerIn(item.cycle, 1, LIMITS.maxMinute)
        || !Array.isArray(item.entries) || item.entries.length > LIMITS.frames || cycles.has(key)) {
      throw new Error('台账周期记录无效');
    }
    cycles.add(key);
    const ids = new Set<string>();
    for (const record of item.entries) {
      if (!record || !isIssuer(record.issuer) || !DIGEST.test(record.digest) || record.cycle !== item.cycle) {
        throw new Error('台账来源凭据无效');
      }
      assertEntry(record.entry);
      const id = entryID(record.entry);
      if (ids.has(id)) throw new Error('台账具有重复记录编号');
      ids.add(id);
    }
  }
  const receipts = new Set<string>();
  for (const receipt of state.receipts) {
    if (!receipt || !DIGEST.test(receipt.digest) || receipts.has(receipt.digest)
        || !validDistrict(receipt.district) || !integerIn(receipt.cycle, 1, LIMITS.maxMinute)
        || !['committed', 'blocked'].includes(receipt.state)
        || !Array.isArray(receipt.issues) || !Array.isArray(receipt.decisions)
        || !receipt.footprint || typeof receipt.receivedAt !== 'string') {
      throw new Error('台账接收回执无效');
    }
    receipts.add(receipt.digest);
  }
}

function readLedger(path: string): Ledger {
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blankLedger();
    throw error;
  }
  try {
    if (fstatSync(descriptor).size > LEDGER_BYTES) {
      throw new Error('台账体积超出读取预算');
    }
    const value: unknown = JSON.parse(readFileSync(descriptor, 'utf8'));
    assertStored(value);
    return value;
  } finally {
    closeSync(descriptor);
  }
}

function commit(path: string, ledger: Ledger): void {
  const body = JSON.stringify(ledger) + '\n';
  if (Buffer.byteLength(body) > LEDGER_BYTES) {
    throw new Error('台账体积超出写入预算');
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
    const parent = openSync(dirname(path), 'r');
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function lock(path: string): number {
  try {
    return openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('另一接收事务正在办理，请稍后重新提交');
    }
    throw error;
  }
}

export function getCycle(ledger: Ledger, district: string, minute?: number): Cycle | undefined {
  let best: Cycle | undefined;
  for (const cycle of ledger.cycles) {
    if (cycle.district !== district || (minute !== undefined && cycle.cycle !== minute)) continue;
    if (!best || cycle.cycle > best.cycle) best = cycle;
  }
  return best;
}

export function storeCycle(ledger: Ledger, cycle: Cycle): void {
  const index = ledger.cycles.findIndex(item => item.district === cycle.district && item.cycle === cycle.cycle);
  if (index >= 0) {
    ledger.cycles[index] = cycle;
  } else {
    if (ledger.cycles.length >= SNAPSHOTS) throw new Error('台账已达到周期存储上限');
    ledger.cycles.push(cycle);
  }
}

export function addReceipt(ledger: Ledger, receipt: Receipt): void {
  if (ledger.receipts.length >= RECEIPTS) throw new Error('台账已达到回执存储上限');
  ledger.receipts.push(receipt);
}

export interface Edit<T> {
  result: T;
  changed: boolean;
}

export class Journal {
  readonly path: string;

  constructor(directory: string) {
    this.path = join(resolve(directory), 'ice-desk.json');
  }

  view(): Ledger {
    return readLedger(this.path);
  }

  edit<T>(operation: (ledger: Ledger) => Edit<T>): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const marker = this.path + '.lock';
    const fd = lock(marker);
    try {
      const ledger = this.view();
      const edited = operation(ledger);
      if (edited.changed) {
        if (ledger.sequence >= Number.MAX_SAFE_INTEGER) throw new Error('台账序号已耗尽');
        ledger.sequence += 1;
        assertStored(ledger);
        commit(this.path, ledger);
      }
      return edited.result;
    } finally {
      closeSync(fd);
      unlinkSync(marker);
    }
  }
}

