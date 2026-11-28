import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// main.ts starts Manager when it is imported, so what it hands to the classes and screens is read from its source.
test('Manager is wired to release a failed control, cache the library counts and report an imported gallery', async () => {
  const main = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  // FL-1770: a failed Start, Stop or Restart releases the lock, and only an operation holding it blocks unlocking.
  assert.match(main, /new Store\(directory, \{ releaseFailedControl: runtime === 'docker' \}\)/);
  const unlock = /@Post\('unlock-backups'\)[\s\S]*?\n  \}\n/.exec(main)![0];
  assert.match(unlock, /if \(store\.locked\(\)\) throw new Refusal\('operation_in_progress'\);/);
  assert.doesNotMatch(unlock, /history\(\)/);
  const dashboard = /@Get\('dashboard'\)[\s\S]*?\n  \}\n/.exec(main)![0];
  // FL-1763: polled every few seconds, so the counts come from the minute's cache.
  assert.match(dashboard, /summary: installation \? await operations\.dashboardSummary\(\)/);
  assert.doesNotMatch(dashboard, /librarySummary\(/);
  // FL-1742: the finish screen shows what a Noodle Gallery import carried.
  assert.match(dashboard, /importedGallery: installation \? \(store\.get\(`import-gallery:\$\{installation\.id\}`\) \?\? null\) : null/);
  // FL-1849: locks left by an earlier Manager container are told from a live one's.
  assert.match(main, /runtime === 'docker' \? containerLockOwner\(managerEnded\) : undefined/);
  // Only a container of this same Docker that is not running there, so a copied state folder claims none of another's.
  const ended = /const managerEnded = [\s\S]*?;\n/.exec(main)![0];
  assert.match(ended, /h\.host === host && h\.engine === engine/);
  assert.match(ended, /!\(await docker\.inventory\(\)\)\.some\(\(c\) => c\.Id\.startsWith\(host\) && c\.State\.Running\)/);
  // FL-1732: the recovery point actions stay.
  assert.match(main, /@Post\('backup-delete'\)/);
});
