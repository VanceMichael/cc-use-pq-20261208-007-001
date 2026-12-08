import { InputError, LIMITS, Manifest, WireError } from '../model';
import { archiveDigest, Scan, scanArchive } from '../wire/archive';
import { admit, emptyCycle } from './admission';
import { addReceipt, getCycle, Journal, Receipt, storeCycle } from './journal';

export type ReceiveResult =
  | { state: 'invalid'; digest: string; code: string; message: string }
  | { state: 'duplicate' | 'committed' | 'blocked'; receipt: Receipt };

function receiptFor(scan: Scan, now: Date, output: ReturnType<typeof admit>): Receipt {
  return {
    digest: scan.digest,
    district: scan.manifest.district,
    cycle: scan.manifest.cycle,
    state: output.blocked.some(issue => issue.terminal) ? 'blocked' : 'committed',
    decisions: output.decisions,
    issues: output.blocked,
    footprint: scan.footprint,
    receivedAt: now.toISOString(),
  };
}

export function receive(journal: Journal, bytes: Buffer, at = new Date()): ReceiveResult {
  if (bytes.length > LIMITS.archiveBytes) {
    throw new InputError('收件归档超过四兆字节');
  }
  let scan: Scan;
  try {
    scan = scanArchive(bytes);
  } catch (error) {
    if (error instanceof WireError || error instanceof InputError) {
      return {
        state: 'invalid',
        digest: archiveDigest(bytes),
        code: error instanceof WireError ? error.code : 'manifest',
        message: error.message,
      };
    }
    throw error;
  }
  return journal.edit<ReceiveResult>(ledger => {
    const saved = ledger.receipts.find(item => item.digest === scan.digest);
    if (saved) return { changed: false, result: { state: 'duplicate', receipt: saved } };
    const manifest: Manifest = scan.manifest;
    const current = getCycle(ledger, manifest.district, manifest.cycle) ?? emptyCycle(manifest);
    const result = admit(scan, current);
    const receipt = receiptFor(scan, at, result);
    if (receipt.state === 'committed' && receipt.decisions.some(i => i.action === 'retained')) {
      storeCycle(ledger, result.next);
    }
    addReceipt(ledger, receipt);
    return { changed: true, result: { state: receipt.state, receipt } };
  });
}

