import { Entry, Issuer, Kind, Manifest, LIMITS, Tile, Track, Advisory, compareEntries } from '../model';
import { Issue, LocatedEntry, Scan } from '../wire/archive';

export interface SourcedEntry {
  entry: Entry;
  issuer: Issuer;
  digest: string;
  cycle: number;
}

export interface Cycle {
  district: string;
  cycle: number;
  entries: SourcedEntry[];
}

export interface Decision {
  frame: number;
  key: number;
  kind: Kind;
  action: 'retained' | 'duplicate' | 'withheld';
  reason: string;
}

export interface Admission {
  next: Cycle;
  decisions: Decision[];
  blocked: Issue[];
}

const allowed: Record<Issuer, ReadonlySet<Kind>> = {
  station: new Set(['tile']),
  survey: new Set(['tile', 'track']),
  dispatch: new Set(['advisory']),
};

const weights: Record<Issuer, number> = { station: 1, survey: 2, dispatch: 3 };

export function entryID(entry: Entry): string {
  return entry.value.kind + '/' + entry.key;
}

export function emptyCycle(manifest: Manifest): Cycle {
  return { district: manifest.district, cycle: manifest.cycle, entries: [] };
}

function decision(frame: LocatedEntry, action: Decision['action'], reason: string): Decision {
  return { frame: frame.frame, key: frame.item.key, kind: frame.item.value.kind, action, reason };
}

function preferred(current: SourcedEntry, candidate: SourcedEntry): number {
  return candidate.entry.value.revision - current.entry.value.revision
    || weights[candidate.issuer] - weights[current.issuer];
}

function hasSameBody(left: Entry, right: Entry): boolean {
  return JSON.stringify(left.value) === JSON.stringify(right.value);
}

function selectFrames(scan: Scan, current: Map<string, SourcedEntry>, decisions: Decision[]): Set<string> {
  const refreshed = new Set<string>();
  const seen = new Map<string, LocatedEntry>();
  const collisions = new Set<string>();
  for (const frame of scan.entries) {
    const id = entryID(frame.item);
    if (!allowed[scan.manifest.issuer].has(frame.item.value.kind)) {
      decisions.push(decision(frame, 'withheld', '来源权限不包括此记录类型'));
      continue;
    }
    const previous = seen.get(id);
    if (!previous) {
      seen.set(id, frame);
      continue;
    }
    if (!hasSameBody(previous.item, frame.item)) {
      collisions.add(id);
      decisions.push(decision(frame, 'withheld', '同一归档具有冲突的重复记录'));
    } else {
      decisions.push(decision(frame, 'duplicate', '同一归档内重复发送'));
    }
  }
  for (const [id, frame] of seen) {
    if (collisions.has(id)) {
      decisions.push(decision(frame, 'withheld', '同一归档具有冲突的重复记录'));
      continue;
    }
    const candidate: SourcedEntry = {
      entry: frame.item,
      issuer: scan.manifest.issuer,
      digest: scan.digest,
      cycle: scan.manifest.cycle,
    };
    const existing = current.get(id);
    if (existing) {
      const order = preferred(existing, candidate);
      if (order < 0 || (order === 0 && !hasSameBody(existing.entry, candidate.entry))) {
        decisions.push(decision(frame, 'withheld', order < 0 ? '已保留更新记录' : '相同修订内容冲突'));
        continue;
      }
      if (order === 0) {
        decisions.push(decision(frame, 'duplicate', '资料已登记'));
        continue;
      }
    }
    current.set(id, candidate);
    refreshed.add(id);
    decisions.push(decision(frame, 'retained', '进入当期判断'));
  }
  return refreshed;
}

export function inspectTrack(track: Track, tile: Tile): string | undefined {
  if (tile.confidence < 35) return '所引网格置信度不足';
  for (const point of track.points) {
    if (point.east < 0 || point.north < 0 || point.east >= tile.width || point.north >= tile.height) {
      return '航迹离开所引网格范围';
    }
  }
  return undefined;
}

export function icePeak(track: Track, tile: Tile): number {
  let peak = 0;
  for (const point of track.points) {
    peak = Math.max(peak, tile.cells[point.north * tile.width + point.east]);
  }
  return peak;
}

export function inspectAdvisory(advisory: Advisory, cycle: number, track: Track, tile: Tile): string | undefined {
  if (advisory.expires <= cycle) return '通告已在当前周期失效';
  if (advisory.expires - cycle > 1440) return '通告有效期超过一个工作日';
  if (track.tileKey !== advisory.tileKey) return '航迹与通告引用的区段网格不一致';
  if (advisory.level === 'open' && (icePeak(track, tile) > 55 || track.draft > 120)) {
    return '开放通告遇到不满足通航条件的航迹';
  }
  return undefined;
}

function giveReason(decisions: Decision[], id: string, reason: string): void {
  for (const item of decisions) {
    if (item.action === 'retained' && item.kind + '/' + item.key === id) {
      item.action = 'withheld';
      item.reason = reason;
    }
  }
}

function reconcileDependents(
  current: Map<string, SourcedEntry>,
  previous: ReadonlyMap<string, SourcedEntry>,
  refreshed: ReadonlySet<string>,
  decisions: Decision[],
  cycle: number,
): void {
  for (const [id, { entry }] of current) {
    if (entry.value.kind !== 'track') continue;
    const tile = current.get('tile/' + entry.value.tileKey)?.entry.value;
    const reason = tile?.kind === 'tile' ? inspectTrack(entry.value, tile) : '所引网格尚未接收';
    if (reason) {
      current.delete(id);
      giveReason(decisions, id, reason);
      const prior = previous.get(id);
      if (refreshed.has(id) && prior?.entry.value.kind === 'track') {
        const oldTile = current.get('tile/' + prior.entry.value.tileKey)?.entry.value;
        if (oldTile?.kind === 'tile' && !inspectTrack(prior.entry.value, oldTile)) current.set(id, prior);
      }
    }
  }
  for (const [id, { entry }] of current) {
    if (entry.value.kind !== 'advisory') continue;
    const tile = current.get('tile/' + entry.value.tileKey)?.entry.value;
    const track = current.get('track/' + entry.value.trackKey)?.entry.value;
    const reason = tile?.kind === 'tile' && track?.kind === 'track'
      ? inspectAdvisory(entry.value, cycle, track, tile)
      : '缺少可发布的网格或航迹';
    if (!reason) continue;
    current.delete(id);
    giveReason(decisions, id, reason);
    const prior = previous.get(id);
    if (!refreshed.has(id) || prior?.entry.value.kind !== 'advisory') continue;
    const priorValue = prior.entry.value;
    const oldTile = current.get('tile/' + priorValue.tileKey)?.entry.value;
    const oldTrack = current.get('track/' + priorValue.trackKey)?.entry.value;
    if (oldTile?.kind === 'tile' && oldTrack?.kind === 'track' && !inspectAdvisory(priorValue, cycle, oldTrack, oldTile)) {
      current.set(id, prior);
    }
  }
}

export function admit(scan: Scan, prior = emptyCycle(scan.manifest)): Admission {
  if (scan.manifest.district !== prior.district || scan.manifest.cycle !== prior.cycle) {
    throw new RangeError('归档与工作周期不一致');
  }
  if (scan.issues.some(issue => issue.terminal)) {
    return { next: prior, decisions: [], blocked: scan.issues };
  }
  const previous = new Map(prior.entries.map(record => [entryID(record.entry), record]));
  const current = new Map(previous);
  const decisions: Decision[] = [];
  const refreshed = selectFrames(scan, current, decisions);
  reconcileDependents(current, previous, refreshed, decisions, prior.cycle);
  if (current.size > LIMITS.frames) {
    return {
      next: prior,
      decisions: [],
      blocked: [...scan.issues, { offset: 0, frame: 0, code: 'cycle-capacity', terminal: true, message: '合并超出周期记录上限' }],
    };
  }
  const entries = [...current.values()].sort((a, b) => compareEntries(a.entry, b.entry));
  return { next: { ...prior, entries }, decisions: decisions.sort((a, b) => a.frame - b.frame), blocked: scan.issues };
}

