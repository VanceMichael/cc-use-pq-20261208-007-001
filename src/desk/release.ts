import { Entry, InputError, integerIn, isIssuer, Issuer, LIMITS, Manifest, validDistrict } from '../model';
import { encodeArchive } from '../wire/archive';
import { icePeak } from './admission';
import { getCycle, Journal } from './journal';

export interface Briefing {
  district: string;
  cycle: number;
  counts: Record<Entry['value']['kind'], number>;
  routes: Array<{ key: number; gate: string; peak: number; advisory: number | null; digest: string }>;
}

function validateLookup(district: string, minute?: number): void {
  if (!validDistrict(district) || (minute !== undefined && !integerIn(minute, 1, LIMITS.maxMinute))) {
    throw new InputError('区段查询条件无效');
  }
}

export function briefing(journal: Journal, district: string, minute?: number): Briefing | undefined {
  validateLookup(district, minute);
  const cycle = getCycle(journal.view(), district, minute);
  if (!cycle) return undefined;
  const counts: Briefing['counts'] = { tile: 0, track: 0, advisory: 0 };
  const routes: Briefing['routes'] = [];
  const tileByKey = new Map(cycle.entries.filter(i => i.entry.value.kind === 'tile').map(i => [i.entry.key, i]));
  for (const item of cycle.entries) {
    counts[item.entry.value.kind] += 1;
    if (item.entry.value.kind !== 'track') continue;
    const track = item.entry.value;
    const tile = tileByKey.get(track.tileKey)?.entry.value;
    if (tile?.kind !== 'tile') continue;
    const notices = cycle.entries.filter(i => i.entry.value.kind === 'advisory'
      && i.entry.value.trackKey === item.entry.key
      && i.entry.value.expires > cycle.cycle);
    const limiting = notices.find(i => i.entry.value.kind === 'advisory' && i.entry.value.level === 'hold')
      ?? notices.find(i => i.entry.value.kind === 'advisory' && i.entry.value.level === 'watch')
      ?? notices[0];
    routes.push({
      key: item.entry.key,
      gate: limiting?.entry.value.kind === 'advisory' ? limiting.entry.value.level : 'unconfirmed',
      peak: icePeak(track, tile),
      advisory: limiting?.entry.key ?? null,
      digest: item.digest,
    });
  }
  return { district, cycle: cycle.cycle, counts, routes };
}

export function exportCycle(journal: Journal, district: string, issuer: Issuer, minute?: number): Buffer {
  validateLookup(district, minute);
  if (!isIssuer(issuer)) throw new InputError('交接来源无效');
  const cycle = getCycle(journal.view(), district, minute);
  if (!cycle) throw new InputError('未找到要交接的周期');
  const exported = cycle.entries.filter(item => item.issuer === issuer).map(item => item.entry);
  if (!exported.length) throw new InputError('所选来源没有可交接记录');
  const manifest: Manifest = { district, issuer, cycle: cycle.cycle };
  return encodeArchive(manifest, exported);
}

