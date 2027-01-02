// FL-2556: a source the chosen Frameleaf release cannot import is refused in the review, before anything is stopped.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Backups } from '../src/backups.js';
import { publicSource, type Source } from '../src/contracts.js';
import type { Docker } from '../src/docker.js';
import {
  GALLERY_STRUCTURE_SQL,
  readImportShape,
} from '../src/gallery-preview.js';
import {
  GALLERY_SHAPES,
  galleryRequiredColumns,
} from '../src/gallery-required.js';
import {
  IMMICH4_RELEASE,
  Operations,
  ReviewInput,
  importShapeRefusal,
} from '../src/operations.js';
import type { PostgresStorage } from '../src/postgres-storage.js';
import type { Releases } from '../src/releases.js';
import { Store } from '../src/store.js';
import { readable } from '../ui/src/presentation.js';

const ledger = GALLERY_SHAPES.flatMap((step) => step.migrations);
const shapeOf = (change: (value: any) => void = () => {}) => {
  const value = structuredClone({
    tables: galleryRequiredColumns(ledger)!,
    migrations: ledger,
    frameleaf: false,
  });
  change(value);
  return readImportShape(async (statement) => {
    assert.equal(statement, GALLERY_STRUCTURE_SQL);
    return `SET\n${JSON.stringify(value)}\n`;
  });
};
const immich4 = ({ tables, migrations }: any) => {
  Object.assign(tables.asset_keyframe, {
    pts: 'bigint[]',
    accDuration: 'bigint[]',
    ownDuration: 'bigint[]',
    totalDuration: 'bigint',
  });
  Object.assign(tables.asset_video, {
    bitrate: 'bigint',
    timeBaseNum: 'integer',
  });
  tables.face_search.embedding = 'halfvec(512)';
  tables.smart_search.embedding = 'halfvec(768)';
  migrations.push('1796032388298-ChangeKeyframeTimesAndVideoBitrateToBigint');
};

test('a source is a frozen shape, Immich 4’s, or unknown', async () => {
  assert.equal(await shapeOf(), 'frozen');
  assert.equal(await shapeOf(immich4), 'immich4');
  assert.equal(
    await shapeOf((value) => {
      value.tables.smart_search.embedding = 'vector(768)';
    }),
    'frozen',
  );
  assert.equal(
    await shapeOf((value) => {
      immich4(value);
      value.tables.asset.ownerId = 'text';
    }),
    'unknown',
  );
  assert.equal(
    await shapeOf((value) => {
      value.tables.face_search.embedding = 'halfvec(768)';
    }),
    'unknown',
  );
  assert.equal(
    await shapeOf((value) => {
      delete value.tables.asset_keyframe.pts;
    }),
    'unknown',
  );
  assert.equal(
    await shapeOf((value) => {
      value.migrations = value.migrations.slice(0, 3);
    }),
    'unknown',
  );
});

test('Immich 4 needs a release that reads it; a shape that could not be read is left to the importer', () => {
  assert.equal(
    importShapeRefusal({ importShape: 'immich4' }, 'frameleaf-v2.0.1'),
    'import_release_too_old',
  );
  assert.equal(
    importShapeRefusal({ importShape: 'immich4' }, IMMICH4_RELEASE),
    undefined,
  );
  assert.equal(
    importShapeRefusal({ importShape: 'immich4' }, 'frameleaf-v2.1.0'),
    undefined,
  );
  assert.equal(
    importShapeRefusal({ importShape: 'unknown' }, 'frameleaf-v9.0.0'),
    'import_source_version_unsupported',
  );
  assert.equal(
    importShapeRefusal({ importShape: 'frozen' }, 'frameleaf-v1.2.0'),
    undefined,
  );
  assert.equal(importShapeRefusal({}, 'frameleaf-v2.0.1'), undefined);
  for (const code of [
    'import_release_too_old',
    'import_source_version_unsupported',
  ])
    assert.match(readable(code), /Nothing was stopped\./u);
});

test('the review refuses before any server check, download or stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'manager-import-shape-'));
  const store = new Store(root);
  try {
    const source = {
      id: 'c'.repeat(64),
      product: 'Immich',
      version: 'v4.0.1',
      platform: 'docker',
      importShape: 'immich4',
      settings: null,
      unsupportedSettings: [],
      settingsAuthority: 'database',
      environment: {},
      restart: {},
      mounts: [],
      database: {
        name: 'immich',
        user: 'u',
        host: 'h',
        port: 5432,
        password: 'p',
      },
      postgres: { major: 14, extensions: [] },
    } as unknown as Source;
    store.set(`source:${source.id}`, source);
    assert.equal('importShape' in publicSource(source), false);
    // Docker, Releases and storage are empty: using any of them would throw something other than the refusal.
    const operations = new Operations(
      store,
      {} as Docker,
      {} as Releases,
      {} as Backups,
      [root],
      {} as PostgresStorage,
    );
    Object.assign(operations, {
      reviewedSource: async () => ({ source, backup: null }),
    });
    const input = (tag: string) =>
      ReviewInput.parse({
        kind: 'import',
        tag,
        sourceId: source.id,
        databaseRoot: root,
        port: 2283,
        ml: false,
        lifecycle: 'docker-only',
      });
    await assert.rejects(operations.review(input('frameleaf-v2.0.1')), {
      code: 'import_release_too_old',
    });
    source.importShape = 'unknown';
    await assert.rejects(operations.review(input(IMMICH4_RELEASE)), {
      code: 'import_source_version_unsupported',
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
