import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { AssetController } from 'src/controllers/asset.controller.js';
import { MetadataKey } from 'src/enum.js';

/**
 * FL-2490: the owner's private note lives in a table of its own, so that nothing can hand it on by selecting an item.
 * This is the whole list of code that may touch it. Before adding a file, make sure that only the owner can read
 * what it does with the note: never partners, shared albums, links, client galleries, linked households, search, the
 * assistant, automations, webhooks, phone sync, logs, or a file and its sidecar.
 */
describe('private notes', () => {
  const root = join(import.meta.dirname, '..');
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.spec.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
  const naming = (pattern: RegExp) =>
    files
      .filter((file) => pattern.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file))
      .toSorted();

  it('are read and written by the item repository and the owner’s own backup only', () => {
    expect(naming(/asset_note\b|AssetNoteTable|NoteTables/)).toEqual([
      'repositories/asset.repository.ts',
      'repositories/cloud-backup-index.repository.ts',
      'schema/index.ts',
      'schema/migrations/1798700000000-AssetNote.ts',
      'schema/tables/asset-note.table.ts',
    ]);
  });

  it('leave the repository only through the owner’s own routes', () => {
    expect(naming(/\.getNote\(/)).toEqual([
      'controllers/asset.controller.ts',
      'repositories/asset.repository.ts',
      'services/asset.service.ts',
    ]);
    // the other read that hands it on: the details of an item for its owner's backup
    expect(naming(/\.getAssetDetails\(/)).toEqual([
      'services/buddy-backup-capture.service.ts',
      'services/buddy-backup-restore.service.ts',
      'services/cloud-backup-run.ts',
      'services/cloud-backup.service.ts',
      'utils/cloud-backup-owner-restore.ts',
    ]);
  });

  it('are for a signed-in person: no API key or connected app reaches them', () => {
    for (const handler of ['getAssetNote', 'updateAssetNote'] as const) {
      const options = Reflect.getMetadata(MetadataKey.AuthRoute, AssetController.prototype[handler]);
      expect(options).toMatchObject({ sessionOnly: true });
    }
  });
});
