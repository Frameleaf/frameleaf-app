import path from 'node:path';
import type { FileCause } from 'src/utils/file-problem.js';
import type { FindingStep, FixState } from 'src/utils/file-steps.js';
import type { JpegRepairMethod } from 'src/utils/jpeg-repair.js';

/**
 * The fix job's timings and small rules (FL-1337, design §3). The job itself is
 * `MediaHealthService.handleFixAsset`.
 */

/** How long a busy file waits before each of its three tries (FL-845's three tries). */
export const BUSY_RETRY_DELAYS_MS: readonly number[] = [5, 30, 120].map((minutes) => minutes * 60_000);
/** How long a fix waits for an unplugged drive, or for Cloud Backup to finish, before it looks again. */
export const FIX_WAIT_MS = 30 * 60_000;
/** How long a fix waits while another fix of the same photo runs (one runs per photo at a time). */
export const FIX_RUNNING_WAIT_MS = 60_000;
/** A day of waits for an unplugged drive. Then it stops until the next file check or Try again. */
export const MAX_DRIVE_WAITS = 48;
/** A day of waits for Cloud Backup to be free. Then the fix carries on without it, naming no backup. */
export const MAX_BACKUP_WAITS = 48;
/** How long the owner's shared search waits for more fixes to ask, so a burst of them is one walk. */
export const FIX_SEARCH_DELAY_MS = 2 * 60_000;

/**
 * Which repair wrote a finding's result, kept on it as `repairEngine`. Engine 1 (no number kept) stopped
 * reading a JPEG that gave many decoder warnings and saved only the part before a cut it made itself.
 * Raise this when a repair is fixed again: every repair by an older engine is undone and redone once.
 */
export const REPAIR_ENGINE = 2;

/** A settled repair an older engine made, which the current one should make again from the kept file. */
export const isOldRepair = (finding: { evidence: unknown; resolvedAt: unknown; dismissedAt: unknown }): boolean => {
  const { fixState, repairEngine, redoLeft } = (finding.evidence ?? {}) as Record<string, unknown>;
  return (
    !!finding.resolvedAt &&
    !finding.dismissedAt &&
    (fixState === 'repaired' || fixState === 'part-saved') &&
    (typeof repairEngine === 'number' ? repairEngine : 1) < REPAIR_ENGINE &&
    // this engine was already refused, because another photo is the kept file (FL-2202)
    (typeof redoLeft === 'number' ? redoLeft : 1) < REPAIR_ENGINE
  );
};

/**
 * How a repair turned out for the history and the list. Part saved: the picture was rebuilt from a file
 * cut short, or only its small embedded picture could be saved. A lossless repair saves all of it.
 */
export const repairResult = ({ method, percentSaved }: { method: JpegRepairMethod; percentSaved?: number }) => {
  const saved = method === 'preview' ? undefined : (percentSaved ?? 100);
  const partSaved = method === 'preview' || (saved ?? 100) < 100;
  const fixState: FixState = partSaved ? 'part-saved' : 'repaired';
  return { percentSaved: saved, partSaved, fixState };
};

/**
 * Where a file is, as the owner's history may say it: its folder inside one of the owner's own roots,
 * with `/` between parts (shown as "Library › 2019 › 03"), and its name. A file anywhere else, such as
 * another account's folder, is not described at all: facts never hold another account's paths.
 */
export const folderFacts = (roots: string[], filePath: string): { folder?: string; name?: string } => {
  for (const root of roots) {
    const relative = path.relative(root, filePath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      const folder = path.dirname(relative);
      return { folder: folder === '.' ? '' : folder.split(path.sep).join('/'), name: path.basename(filePath) };
    }
  }
  return {};
};

/** "Checked the file. Damaged: {cause}" (or busy: it could not be checked). */
export const checkedStep = (cause: FileCause): FindingStep => ({
  step: 'checked',
  outcome: 'failed',
  facts: { cause },
});
