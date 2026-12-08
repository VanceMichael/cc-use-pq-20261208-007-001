import { Entry, InputError, integerIn, LIMITS, validDistrict } from '../model';
import { getCycle, Journal } from './journal';
import { entryID, icePeak, SourcedEntry } from './admission';

type ChangeKind = 'appeared' | 'vanished' | 'revised' | 'reassigned';

export interface Change {
  id: string;
  action: ChangeKind;
  previousRevision?: number;
  revision?: number;
  previousDigest?: string;
  digest?: string;
}

export interface Delta {
  district: string;
  from: number;
  to: number;
  records: Change[];
  navigational: Array<{ track: number; oldPeak: number; peak: number }>;
}

function classify(id: string, before?: SourcedEntry, after?: SourcedEntry): Change | undefined {
  if (!before && after) {
    return { id, action: 'appeared', revision: after.entry.value.revision, digest: after.digest };
  }
  if (!after && before) {
    return { id, action: 'vanished', previousRevision: before.entry.value.revision, previousDigest: before.digest };
  }
  if (!before || !after) return undefined;
  const previous = before.entry.value;
  const current = after.entry.value;
  if (before.issuer === after.issuer && JSON.stringify(previous) === JSON.stringify(current)) return undefined;
  return {
    id,
    action: before.issuer === after.issuer ? 'revised' : 'reassigned',
    previousRevision: previous.revision,
    revision: current.revision,
    previousDigest: before.digest,
    digest: after.digest,
  };
}

function peaks(entries: SourcedEntry[]): Map<number, number> {
  const tiles = new Map<number, Entry['value']>();
  for (const { entry } of entries) {
    if (entry.value.kind === 'tile') tiles.set(entry.key, entry.value);
  }
  const result = new Map<number, number>();
  for (const { entry } of entries) {
    if (entry.value.kind !== 'track') continue;
    const tile = tiles.get(entry.value.tileKey);
    if (tile?.kind === 'tile') result.set(entry.key, icePeak(entry.value, tile));
  }
  return result;
}

export function compareCycles(journal: Journal, district: string, from: number, to: number): Delta {
  if (!validDistrict(district)
      || !integerIn(from, 1, LIMITS.maxMinute) || !integerIn(to, 1, LIMITS.maxMinute) || from >= to) {
    throw new InputError('请指定同一区段中先后两个有效周期');
  }
  const ledger = journal.view();
  const previous = getCycle(ledger, district, from);
  const current = getCycle(ledger, district, to);
  if (!previous || !current) throw new InputError('至少一个比较周期未登记');
  const before = new Map(previous.entries.map(item => [entryID(item.entry), item]));
  const after = new Map(current.entries.map(item => [entryID(item.entry), item]));
  const ids = new Set([...before.keys(), ...after.keys()]);
  const records: Delta['records'] = [];
  for (const id of [...ids].sort()) {
    const change = classify(id, before.get(id), after.get(id));
    if (change) records.push(change);
  }
  const peakBefore = peaks(previous.entries);
  const navigational: Delta['navigational'] = [];
  for (const [track, peak] of peaks(current.entries)) {
    const oldPeak = peakBefore.get(track);
    if (oldPeak !== undefined && oldPeak !== peak) {
      navigational.push({ track, oldPeak, peak });
    }
  }
  return { district, from, to, records, navigational };
}

