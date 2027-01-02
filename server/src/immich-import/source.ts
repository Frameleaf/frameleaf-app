import { createHash } from 'node:crypto';
import {
  CONTENT_TABLES,
  PATH_COLUMNS,
  canonicalJson,
  digest,
  frozenSource,
  newestContainedRelease,
  withForkContent,
} from 'src/immich-import/adapters.js';
import { GALLERY_READS, withGalleryContent } from 'src/immich-import/gallery.js';
import {
  VerifiedMediaRoots,
  assertMediaPolicy,
  lostOriginalReason,
  mapInOrder,
  prepareVerifiedMediaRoots,
  verifyMediaFile,
} from 'src/immich-import/media.js';
import { readSourceStructure, verifyReadableStructure, verifySourceStructure } from 'src/immich-import/schema.js';
import {
  FrozenSource,
  ImportConfig,
  ImportDatabase,
  ImportRefused,
  ImportRow,
  quote,
} from 'src/immich-import/types.js';

// Gallery-only data by source table. Preflight lists those holding rows, unless the named read carries them
// (src/immich-import/gallery.ts); the rest have no Frameleaf counterpart yet.
export const NOODLE_ONLY: Record<string, { name: string; carriedBy?: (typeof GALLERY_READS)[number] }> = {
  shared_space: { name: 'Spaces', carriedBy: 'gallery_space' },
  shared_space_person: { name: 'people named in Spaces', carriedBy: 'gallery_space_person' },
  shared_space_library: { name: 'libraries linked to Spaces' },
  shared_space_album: { name: 'albums linked to Spaces' },
  person_user: { name: 'people shared between accounts' },
  person_pet: { name: 'pets', carriedBy: 'gallery_pet' },
  user_group: { name: 'user groups' },
  asset_image_adjust: { name: 'exposure, contrast, saturation and invert adjustments' },
  asset_video_trim: { name: 'video trims' },
  cleanup_decision: { name: 'clean-up review decisions' },
};
// Each owner's favourite is asset."isFavorite"; asset_favorite also holds favourites other people set.
export const OTHERS_FAVOURITES = `SELECT EXISTS (SELECT 1 FROM public.asset_favorite f JOIN public.asset a ON a.id = f."assetId"
  WHERE f."userId" <> a."ownerId") AS rows`;

/** Rows each Gallery read yields (FL-1742); null where this release's tables cannot be read. */
export type GalleryCounts = {
  spaces: number | null;
  /** People who are in at least one Space. */
  members: number | null;
  /** Memberships: one for each person in each Space. */
  memberships: number | null;
  spacePhotos: number | null;
  people: number | null;
  favourites: number | null;
  pets: number | null;
};
const GALLERY_COUNTS: Record<Exclude<keyof GalleryCounts, 'members'>, (typeof GALLERY_READS)[number]> = {
  spaces: 'gallery_space',
  memberships: 'gallery_space_member',
  spacePhotos: 'gallery_space_asset',
  people: 'gallery_space_person',
  favourites: 'gallery_favorite',
  pets: 'gallery_pet',
};

export class ImmichSource {
  /** Noodle Gallery data that stays in the source, named for people. */
  notImported: string[] = [];
  /** What each Gallery read will carry, counted through the read's own SELECT. Set with `gallery`. */
  galleryCounts: GalleryCounts | null = null;
  /** Set once preflight has recognised the source as Noodle Gallery. */
  gallery = false;
  private frozen: FrozenSource;
  /** The frozen shape, plus pre-Frameleaf fork content once preflight has seen the source. */
  fixture: FrozenSource;
  constructor(
    readonly db: ImportDatabase,
    readonly config: ImportConfig,
  ) {
    this.frozen = this.fixture = frozenSource(config.version);
  }

  async preflight(): Promise<string> {
    assertMediaPolicy(this.config.mediaRoots, this.config.media);
    if (!this.config.writersStopped || !this.config.sourceId || this.config.mediaRoots.length === 0) {
      throw new ImportRefused('OFFLINE_SOURCE_AND_MEDIA_MAP_REQUIRED');
    }
    const [role] = await this.db.query(`SELECT r.rolsuper, r.rolbypassrls,
      current_setting('transaction_read_only') AS readonly FROM pg_roles r WHERE r.rolname = current_user`);
    if (!role || role.rolsuper || role.rolbypassrls || role.readonly !== 'on') {
      throw new ImportRefused('SOURCE_ROLE_MUST_BE_READ_ONLY');
    }
    const elevated = await this.db.query(`SELECT 1 FROM pg_roles WHERE
      (rolsuper OR rolbypassrls) AND pg_has_role(current_user, oid, 'MEMBER') LIMIT 1`);
    const writable = await this.db.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND (
        has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
        OR pg_has_role(current_user,c.relowner,'MEMBER')) LIMIT 1`);
    // An unprivileged reader sees other roles' sessions but PostgreSQL hides their backend_type.
    // Unknown session metadata cannot prove that every writer has stopped.
    const others = await this.db.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
      AND pid <> pg_backend_pid() AND (backend_type = 'client backend' OR backend_type IS NULL) LIMIT 1`);
    if (elevated.length > 0 || writable.length > 0 || others.length > 0) {
      throw new ImportRefused('SOURCE_WRITERS_OR_WRITE_AUTHORITY_PRESENT');
    }
    const [ledgers] = await this.db.query(`SELECT to_regclass('public.frameleaf_migrations') IS NOT NULL AS present,
      to_regclass('public.gallery_migrations') IS NOT NULL AS noodle`);
    if (ledgers?.present) throw new ImportRefused('SOURCE_IS_FRAMELEAF');
    const migrations = await this.db.query('SELECT name FROM public.kysely_migrations ORDER BY name');
    const names = migrations.map((row) => String(row.name));
    if (ledgers?.noodle || this.config.product === 'Noodle Gallery') {
      // Noodle Gallery's version is its own release (5.x), and its migrations sit in gallery_migrations (5.9+)
      // or beside upstream's: the Immich base comes from the upstream ledger, and its added tables and columns
      // pass the readable-columns check.
      const base = newestContainedRelease(names);
      if (!base) throw new ImportRefused('UNKNOWN_SOURCE_MIGRATIONS');
      this.frozen = { ...frozenSource(base), exact: false };
      this.gallery = true;
    }
    const structure = await readSourceStructure(this.db);
    if (this.frozen.exact && canonicalJson(names) === canonicalJson(this.frozen.migrations)) {
      verifySourceStructure(structure, this.frozen.structure);
    } else {
      // A replayed 2.x shape or a newer release: the selected frozen shape must be the newest one its ledger contains.
      const newest = newestContainedRelease(names);
      if (!newest || frozenSource(newest).migrations !== this.frozen.migrations) {
        throw new ImportRefused('UNKNOWN_SOURCE_MIGRATIONS');
      }
      verifyReadableStructure(structure, this.frozen);
      // Fork sources carry extra migrations, so they always take this path.
      this.fixture = withForkContent(this.frozen, structure);
    }
    if (this.gallery) {
      this.fixture = withGalleryContent(this.fixture, structure);
      this.notImported = await this.noodleOnlyData();
      this.galleryCounts = await this.countGallery();
    }
    const identity = await this.db.query(`SELECT current_database() AS database,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS database_oid,
      system_identifier::text AS system_identifier FROM pg_control_system()`);
    const hash = createHash('sha256').update(
      digest({ structure, identity, migrations, sourceId: this.config.sourceId }),
    );
    let verifiedRootsRead: Promise<VerifiedMediaRoots> | undefined;
    const getVerifiedRoots = () => {
      verifiedRootsRead ??= prepareVerifiedMediaRoots(this.config.mediaRoots, this.config.media).catch((error) => {
        verifiedRootsRead = undefined;
        throw error;
      });
      return verifiedRootsRead;
    };
    for (const table of [...CONTENT_TABLES, ...GALLERY_READS]) {
      if (!this.fixture.tables[table]) {
        continue;
      }
      hash.update(table);
      for await (const batch of this.batches(table)) {
        // Files are checked concurrently; their fingerprint parts are applied in row order.
        for (const parts of await mapInOrder(batch, ({ row }) => this.rowFingerprint(table, row, getVerifiedRoots))) {
          for (const part of parts) hash.update(part);
        }
      }
    }
    return hash.digest('hex');
  }

  /**
   * Where Immich was last moving each original (its `move_history` rows, one per photo and kind), by photo id.
   * Empty when the source has no such table. The pair (entityId, pathType) is unique there.
   */
  async intendedPaths(assetIds: string[]): Promise<Map<string, string>> {
    const moves = new Map<string, string>();
    if (assetIds.length === 0) return moves;
    const [table] = await this.db.query(`SELECT to_regclass('public.move_history') IS NOT NULL AS present`);
    if (!table?.present) return moves;
    for (let index = 0; index < assetIds.length; index += 1000) {
      const rows = await this.db.query(
        `SELECT "entityId"::text AS "entityId", "newPath" FROM public.move_history
        WHERE "pathType" = 'original' AND "entityId" IN (SELECT jsonb_array_elements_text($1::text::jsonb)::uuid)
        ORDER BY "entityId"`,
        [JSON.stringify(assetIds.slice(index, index + 1000))],
      );
      for (const row of rows) {
        if (typeof row.newPath === 'string' && row.newPath) moves.set(String(row.entityId), row.newPath);
      }
    }
    return moves;
  }

  private async noodleOnlyData(): Promise<string[]> {
    const [found] = await this.db.query(
      `SELECT coalesce(array_agg(c.relname::text), '{}') AS tables FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
        AND c.relname IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
      [JSON.stringify([...Object.keys(NOODLE_ONLY), 'asset_favorite'])],
    );
    const tables = new Set(found?.tables as string[] | undefined);
    const names: string[] = [];
    for (const [table, { name, carriedBy }] of Object.entries(NOODLE_ONLY)) {
      if (!tables.has(table) || (carriedBy && this.fixture.tables[carriedBy])) continue;
      const [held] = await this.db.query(`SELECT EXISTS (SELECT 1 FROM public.${quote(table)}) AS rows`);
      if (held?.rows) names.push(name);
    }
    if (
      tables.has('asset_favorite') &&
      !this.fixture.tables.gallery_favorite &&
      (await this.db.query(OTHERS_FAVOURITES))[0]?.rows
    ) {
      names.push('favourites set by other people');
    }
    return names;
  }

  /** Count queries over the reads the importer will run; a read this source does not offer counts as null. */
  private async countGallery(): Promise<GalleryCounts> {
    const rows = async (read: (typeof GALLERY_READS)[number], what = '*') => {
      if (!this.fixture.tables[read]) return null;
      const [row] = await this.db.query(
        `SELECT count(${what})::text AS count FROM (${this.fixture.views[read]}) AS rows`,
      );
      return Number(row?.count ?? 0);
    };
    const counts = { members: await rows('gallery_space_member', 'DISTINCT rows."userId"') } as GalleryCounts;
    for (const [name, read] of Object.entries(GALLERY_COUNTS) as [
      keyof typeof GALLERY_COUNTS,
      (typeof GALLERY_READS)[number],
    ][]) {
      counts[name] = await rows(read);
    }
    return counts;
  }

  /** Rows one Gallery read yields, for the verification count. */
  async count(read: (typeof GALLERY_READS)[number]): Promise<string> {
    const [rows] = await this.db.query(`SELECT count(*)::text AS count FROM (${this.fixture.views[read]}) AS rows`);
    return String(rows.count);
  }

  private async rowFingerprint(
    table: string,
    row: ImportRow,
    getVerifiedRoots: () => Promise<VerifiedMediaRoots>,
  ): Promise<string[]> {
    const parts = [canonicalJson(row), '\n'];
    if (this.config.media?.mode !== 'manager-in-place') return parts;
    for (const column of PATH_COLUMNS[table] ?? []) {
      const path = row[column];
      if (typeof path !== 'string' || !path) continue;
      parts.push(canonicalJson({ column, path }));
      try {
        await verifyMediaFile(
          path,
          this.config.mediaRoots,
          undefined,
          undefined,
          this.config.media,
          (identity) => {
            parts.push(identity);
          },
          getVerifiedRoots,
        );
      } catch (error) {
        const lost =
          table === 'asset' ? await lostOriginalReason(error, path, this.config.mediaRoots, this.config.media) : null;
        if (lost) {
          parts.push(`lost-original:${lost}`);
        } else if (
          (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          (table !== 'asset_file' && table !== 'person')
        ) {
          throw error;
        } else {
          parts.push('missing-regenerable-output');
        }
      }
      parts.push('\n');
    }
    return parts;
  }

  async *batches(table: string, after: string[] | null = null): AsyncGenerator<{ row: ImportRow; cursor: string[] }[]> {
    const shape = this.fixture.tables[table];
    if (!shape || shape.key.length === 0 || !([...CONTENT_TABLES, ...GALLERY_READS] as string[]).includes(table)) {
      throw new ImportRefused('UNSUPPORTED_IMPORT_TABLE');
    }
    const fields = shape.columns
      .flatMap((column) => [
        `'${column.replaceAll("'", "''")}'`,
        // Text roundtrip preserves bigint values and bytea without JS number precision loss.
        `CASE pg_typeof(${quote(column)})::text WHEN 'bigint' THEN to_jsonb(${quote(column)}::text)
          WHEN 'bigint[]' THEN to_jsonb(${quote(column)}::text::text[]) ELSE to_jsonb(${quote(column)}) END`,
      ])
      .join(',');
    const keys = shape.key.map((column) => `${quote(column)}::text COLLATE "C"`);
    let cursor = after;
    while (true) {
      const where = cursor
        ? `WHERE ROW(${keys.join(',')}) > ROW(${cursor.map((_, i) => `$${i + 1}::text COLLATE "C"`).join(',')})`
        : '';
      const results = await this.db.query(
        `SELECT jsonb_build_object(${fields}) AS row,
        ARRAY[${shape.key.map((column) => `${quote(column)}::text`).join(',')}] AS cursor
        FROM ${this.fixture.views[table] ? `(${this.fixture.views[table]}) AS ${quote(table)}` : `public.${quote(table)}`}
        ${where} ORDER BY ${keys.join(',')} LIMIT 250`,
        cursor ?? [],
      );
      if (results.length === 0) {
        return;
      }
      const batch = results.map((result) => ({ row: result.row as ImportRow, cursor: result.cursor as string[] }));
      yield batch;
      cursor = batch.at(-1)!.cursor;
    }
  }
}
