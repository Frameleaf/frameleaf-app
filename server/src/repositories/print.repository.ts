import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { StoreSummary } from 'src/utils/print-pricing.js';
import { AssetFileType, AssetStatus, AssetType, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { hiddenFromOthers, hiddenFromSession } from 'src/utils/database.js';
import { isLocked } from 'src/utils/locked.js';

/**
 * FL-1065, FL-1067, FL-1069: print orders, book and calendar drafts, and studio price lists. The tables are typed on
 * their own (`PrintTables`) and read with raw SQL: one more table in `DB` takes the server over TypeScript's union
 * limit (TS2590).
 */

export type PrintOrderRow = {
  id: string;
  ownerId: string;
  cloudOrderId: string | null;
  status: string;
  fulfilment: string;
  failure: string | null;
  items: PrintOrderItem[];
  totals: PrintOrderTotals;
  currency: string;
  speedId: string;
  address: Record<string, string>;
  paymentId: string | null;
  /** `pending`, `paid`, `declined` or `failed`. */
  payment: string;
  idempotencyKey: string;
  events: Record<string, string>;
  tracking: { number: string; note: string } | null;
  problem: { at: string; text: string } | null;
  reprint: { at: string; text: string } | null;
  submittedAt: Date | null;
  shootId: string | null;
  client: { email: string; name: string; recipientId?: string } | null;
  createdAt: Date;
  updatedAt: Date;
};
export type PrintOrderItem = {
  assetId: string | null;
  revisionId: string | null;
  projectId: string | null;
  /** Store orders: the shoot's capture. */
  captureId?: string | null;
  productId: string;
  sizeId: string | null;
  optionId: string | null;
  crop: { fit: 'fill' | 'fit'; turn: 0 | 90; x: number; y: number } | null;
  quantity: number;
  title: string;
  detail: string;
  /** What one unit cost the buyer. */
  unitPrice: number;
  /** Store orders: the lab cost and Frameleaf's fee of one unit. */
  unitCost?: number;
  unitFee?: number;
  /** Set once the print-ready file is made. */
  file?: string | null;
  /** Designs: the store's variant, and the revision that was approved. `productId` is then the store's product. */
  variantId?: string;
  designRevision?: number;
  /** Projects: the project's document as ordered, so later edits change nothing already ordered. */
  document?: Record<string, unknown> | null;
};
export type PrintOrderTotals = {
  subtotal: number;
  shipping: number;
  tax: number;
  total: number;
  /** Store orders only. */
  cost?: number;
  fee?: number;
  earnings?: number;
};
export type NewPrintOrder = Pick<
  PrintOrderRow,
  'ownerId' | 'items' | 'totals' | 'currency' | 'speedId' | 'address' | 'idempotencyKey' | 'shootId' | 'client'
>;
export type PrintOrderPatch = Partial<
  Pick<
    PrintOrderRow,
    | 'cloudOrderId'
    | 'payment'
    | 'paymentId'
    | 'status'
    | 'fulfilment'
    | 'failure'
    | 'items'
    | 'events'
    | 'tracking'
    | 'problem'
    | 'reprint'
    | 'submittedAt'
  >
>;

export type PrintProjectRow = {
  id: string;
  ownerId: string;
  kind: 'book' | 'calendar' | 'design';
  productId: string;
  title: string;
  source: Record<string, unknown>;
  pages: Record<string, unknown>;
  revision: number;
  trashedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type PriceListRow = {
  id: string;
  ownerId: string;
  name: string;
  isDefault: boolean;
  defaultMarkup: { type: 'percent' | 'fixed'; value: number };
  rounding: string;
  off: string[];
  markups: Record<string, { type: 'percent' | 'fixed'; value: number }>;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
};
/** `shoots`: a shoot's price list; null sells no prints; a shoot not listed uses the default list. */
export type PrintStoreSettings = { enabled: boolean; shoots: Record<string, string | null> };
export type PriceListInput = Pick<
  PriceListRow,
  'name' | 'isDefault' | 'defaultMarkup' | 'rounding' | 'off' | 'markups'
>;

/** What printing needs to know about a photo. */
export type PrintAssetFacts = {
  id: string;
  ownerId: string;
  isVideo: boolean;
  width: number;
  height: number;
  /** Locked (an `asset_lock` record). */
  locked: boolean;
  /** A copy received through partner sharing (`asset_origin`). */
  partnerCopy: boolean;
  trashed: boolean;
  /** The current edited version, when it is rendered. */
  revisionId: string | null;
  /** A newer edit is still being made, or the current one has no picture to print: `revisionId` is not what it will show. */
  editPending: boolean;
  title: string;
};
/** A photo the layout engine may pick. */
export type PrintLayoutFacts = {
  id: string;
  date: string;
  score: number | null;
  width: number;
  height: number;
  isVideo: boolean;
  stackId: string | null;
  checksum: string | null;
  title: string;
};
export type PrintSource = { path: string; revisionId: string | null };

// Through text: cast straight to jsonb, postgres.js would encode it a second time and store a string.
const json = (value: unknown) => sql`${JSON.stringify(value)}::text::jsonb`;

@Injectable()
export class PrintRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /* ---------- Orders ---------- */

  /**
   * Records an unpaid order; a repeat of the owner's idempotency key returns the order it made (`created` false).
   * With `limit` (a gallery client's orders an hour), the client's orders are counted and the new one inserted under
   * one lock on studio, shoot and client, so concurrent requests can't all pass the count.
   */
  async createOrder(
    order: NewPrintOrder,
    limit?: { recipientId: string; max: number; since: Date },
  ): Promise<{ order: PrintOrderRow; created: boolean } | { limited: true }> {
    if (!limit) return this.insertOrder(this.db, order);
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`print_store:${order.ownerId}:${order.shootId}:${limit.recipientId}`}))`.execute(
        tx,
      );
      const { rows } = await sql<{ count: number; repeat: boolean }>`
        SELECT count(*)::int AS count, bool_or("idempotencyKey" = ${order.idempotencyKey}::uuid) AS repeat FROM print_order
        WHERE "ownerId" = ${order.ownerId}::uuid AND "shootId" = ${order.shootId}::uuid
          AND client->>'recipientId' = ${limit.recipientId} AND "createdAt" >= ${limit.since}`.execute(tx);
      if (!rows[0]?.repeat && (rows[0]?.count ?? 0) >= limit.max) return { limited: true as const };
      return this.insertOrder(tx, order);
    });
  }

  private async insertOrder(db: Kysely<DB>, order: NewPrintOrder): Promise<{ order: PrintOrderRow; created: boolean }> {
    const { rows } = await sql<PrintOrderRow>`
      INSERT INTO print_order ("ownerId", items, totals, currency, "speedId", address, "idempotencyKey", "shootId", client)
      VALUES (${order.ownerId}::uuid, ${json(order.items)}, ${json(order.totals)}, ${order.currency}, ${order.speedId},
        ${json(order.address)}, ${order.idempotencyKey}::uuid, ${order.shootId}::uuid,
        ${order.client ? json(order.client) : null})
      ON CONFLICT ("ownerId", "idempotencyKey") DO NOTHING
      RETURNING *`.execute(db);
    if (rows[0]) return { order: rows[0], created: true };
    const existing = await sql<PrintOrderRow>`
      SELECT * FROM print_order WHERE "ownerId" = ${order.ownerId}::uuid AND "idempotencyKey" = ${order.idempotencyKey}::uuid`.execute(
      db,
    );
    return { order: existing.rows[0], created: false };
  }

  /** The order an idempotency key already made, whoever pays for it. */
  async getOrderByKey(ownerId: string, idempotencyKey: string): Promise<PrintOrderRow | undefined> {
    const { rows } = await sql<PrintOrderRow>`
      SELECT * FROM print_order WHERE "ownerId" = ${ownerId}::uuid AND "idempotencyKey" = ${idempotencyKey}::uuid`.execute(
      this.db,
    );
    return rows[0];
  }

  async getOrder(id: string): Promise<PrintOrderRow | undefined> {
    const { rows } = await sql<PrintOrderRow>`SELECT * FROM print_order WHERE id = ${id}::uuid`.execute(this.db);
    return rows[0];
  }

  /** A household's own orders, newest first (store orders are the studio's, listed apart). */
  async getOrders(ownerId: string): Promise<PrintOrderRow[]> {
    const { rows } = await sql<PrintOrderRow>`
      SELECT * FROM print_order WHERE "ownerId" = ${ownerId}::uuid AND "shootId" IS NULL AND payment = 'paid'
      ORDER BY "createdAt" DESC LIMIT 500`.execute(this.db);
    return rows;
  }

  /** A studio's Clients print store orders, newest first. */
  async getStoreOrders(ownerId: string): Promise<PrintOrderRow[]> {
    const { rows } = await sql<PrintOrderRow>`
      SELECT * FROM print_order WHERE "ownerId" = ${ownerId}::uuid AND "shootId" IS NOT NULL AND payment = 'paid'
      ORDER BY "createdAt" DESC LIMIT 1000`.execute(this.db);
    return rows;
  }

  /** Every store order's sums, whatever the list shows; an order that could not be made earns nothing. */
  async getStoreSummary(ownerId: string): Promise<StoreSummary> {
    const { rows } = await sql<StoreSummary>`
      SELECT count(*)::int AS orders,
        COALESCE(sum((totals->>'subtotal')::bigint), 0)::float8 AS sales,
        COALESCE(sum((totals->>'cost')::bigint), 0)::float8 AS cost,
        COALESCE(sum((totals->>'fee')::bigint), 0)::float8 AS fee,
        COALESCE(sum((totals->>'earnings')::bigint), 0)::float8 AS earnings
      FROM print_order
      WHERE "ownerId" = ${ownerId}::uuid AND "shootId" IS NOT NULL AND payment = 'paid' AND fulfilment <> 'failed'`.execute(
      this.db,
    );
    return rows[0];
  }

  /**
   * With `from`, only while the order still has that status, so one of two requests at once makes the change; with
   * `going`, only while it was not stopped.
   */
  async updateOrder(
    id: string,
    patch: PrintOrderPatch,
    from?: string,
    going = false,
  ): Promise<PrintOrderRow | undefined> {
    const sets = Object.entries(patch)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) =>
        ['items', 'events', 'tracking', 'problem', 'reprint'].includes(key)
          ? sql`${sql.id(key)} = ${value === null ? null : json(value)}`
          : sql`${sql.id(key)} = ${value}`,
      );
    if (sets.length === 0) return this.getOrder(id);
    const { rows } = await sql<PrintOrderRow>`
      UPDATE print_order SET ${sql.join(sets)}, "updatedAt" = clock_timestamp()
      WHERE id = ${id}::uuid AND (${from ?? null}::text IS NULL OR status = ${from ?? null})
        AND (NOT ${going}::boolean OR fulfilment <> 'failed') RETURNING *`.execute(this.db);
    return rows[0];
  }

  /**
   * Records an order Cloud stopped, while it still has that status; undefined when another request already did. Cloud
   * knows about it, so it is never reported as one this server could not make (`getUnreportedFailedOrders`).
   */
  async stopOrder(id: string, failure: string, from: string): Promise<PrintOrderRow | undefined> {
    const { rows } = await sql<PrintOrderRow>`
      UPDATE print_order SET fulfilment = 'failed', failure = ${failure}, "updatedAt" = clock_timestamp(),
        events = events || jsonb_build_object('_supplyReported', now())
      WHERE id = ${id}::uuid AND status = ${from} AND fulfilment <> 'failed' RETURNING *`.execute(this.db);
    return rows[0];
  }

  /**
   * Sets an unpaid order's payment; undefined when it is already paid (another request won), so only one request
   * goes on to make the order.
   */
  async setPayment(id: string, payment: 'pending' | 'paid' | 'declined' | 'failed', paymentId: string | null = null) {
    const { rows } = await sql<PrintOrderRow>`
      UPDATE print_order SET payment = ${payment}, "paymentId" = ${paymentId}, "updatedAt" = clock_timestamp()
      WHERE id = ${id}::uuid AND payment <> 'paid' RETURNING *`.execute(this.db);
    return rows[0] as PrintOrderRow | undefined;
  }

  /**
   * Orders waiting on a charge: Cloud Store orders settle immediately on return (`cloudOrderId` is not a sandbox id),
   * while synchronous sandbox/card charges wait until `before` (a crash between charging and recording it).
   */
  async getPendingOrders(before: Date, ownerId?: string): Promise<PrintOrderRow[]> {
    const { rows } = await sql<PrintOrderRow>`
      SELECT * FROM print_order
      WHERE payment = 'pending'
        AND ("updatedAt" < ${before} OR ("cloudOrderId" IS NOT NULL AND "cloudOrderId" NOT LIKE 'sandbox-%'))
        AND (${ownerId ?? null}::uuid IS NULL OR "ownerId" = ${ownerId ?? null}::uuid)
      ORDER BY "updatedAt" LIMIT 1000`.execute(this.db);
    return rows;
  }

  /** Orders nobody paid for (declined, or never charged) go, with the address they carry. */
  async purgeUnpaidOrders(before: Date): Promise<void> {
    await sql`DELETE FROM print_order WHERE payment IN ('declined', 'failed') AND "updatedAt" < ${before}`.execute(
      this.db,
    );
  }

  /** Orders still being made into files, for a restart to pick up. */
  async getPreparingOrderIds(): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM print_order WHERE fulfilment = 'preparing' AND payment = 'paid' ORDER BY "createdAt" LIMIT 1000`.execute(
      this.db,
    );
    return rows.map(({ id }) => id);
  }

  /**
   * Paid Cloud orders that could not be made and that Cloud has not been told about (`_supplyReported`). After 180 days
   * a card payment can't be returned any more, so older ones are left alone.
   */
  async getUnreportedFailedOrders(): Promise<PrintOrderRow[]> {
    const { rows } = await sql<PrintOrderRow>`
      SELECT * FROM print_order
      WHERE fulfilment = 'failed' AND payment = 'paid' AND "cloudOrderId" NOT LIKE 'sandbox-%'
        AND events->>'_supplyReported' IS NULL AND "createdAt" > now() - interval '180 days'
      ORDER BY "createdAt" DESC LIMIT 1000`.execute(this.db);
    return rows;
  }

  /** Orders the lab still has, whose status can still change. */
  async getOpenOrderIds(): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM print_order
      WHERE fulfilment = 'submitted' AND payment = 'paid' AND (status <> 'delivered' OR problem IS NOT NULL) AND status <> 'reprint'
      ORDER BY "updatedAt" LIMIT 5000`.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /* ---------- Projects ---------- */

  async createProject(
    project: Pick<PrintProjectRow, 'ownerId' | 'kind' | 'productId' | 'title' | 'source' | 'pages'>,
  ): Promise<PrintProjectRow> {
    const { rows } = await sql<PrintProjectRow>`
      INSERT INTO print_project ("ownerId", kind, "productId", title, source, pages)
      VALUES (${project.ownerId}::uuid, ${project.kind}, ${project.productId}, ${project.title}, ${json(project.source)},
        ${json(project.pages)})
      RETURNING *`.execute(this.db);
    return rows[0];
  }

  async getProject(id: string): Promise<PrintProjectRow | undefined> {
    const { rows } = await sql<PrintProjectRow>`SELECT * FROM print_project WHERE id = ${id}::uuid`.execute(this.db);
    return rows[0];
  }

  async getProjects(ownerId: string, trashed: boolean): Promise<PrintProjectRow[]> {
    const { rows } = await sql<PrintProjectRow>`
      SELECT * FROM print_project
      WHERE "ownerId" = ${ownerId}::uuid AND ${trashed ? sql`"trashedAt" IS NOT NULL` : sql`"trashedAt" IS NULL`}
      ORDER BY "updatedAt" DESC LIMIT 500`.execute(this.db);
    return rows;
  }

  /** Saves a draft only when it is still at `revision`; undefined when someone saved it since. */
  async updateProject(
    id: string,
    revision: number,
    patch: Pick<PrintProjectRow, 'title' | 'productId' | 'pages'> & Partial<Pick<PrintProjectRow, 'kind'>>,
  ): Promise<PrintProjectRow | undefined> {
    const { rows } = await sql<PrintProjectRow>`
      UPDATE print_project SET kind = COALESCE(${patch.kind ?? null}::text, kind), title = ${patch.title}, "productId" = ${patch.productId}, pages = ${json(patch.pages)},
        revision = revision + 1, "updatedAt" = clock_timestamp()
      WHERE id = ${id}::uuid AND revision = ${revision} AND "trashedAt" IS NULL
      RETURNING *`.execute(this.db);
    return rows[0];
  }

  /** Records that the proof of a design was approved as it was at `revision`; undefined when it was saved since. */
  async approveDesign(
    id: string,
    revision: number,
    photos: Record<string, string>,
  ): Promise<PrintProjectRow | undefined> {
    const { rows } = await sql<PrintProjectRow>`
      UPDATE print_project SET pages = jsonb_set(pages, '{approved}', ${json({ revision, photos })})
      WHERE id = ${id}::uuid AND kind = 'design' AND revision = ${revision} AND "trashedAt" IS NULL
      RETURNING *`.execute(this.db);
    return rows[0];
  }

  async setProjectTrashed(id: string, trashed: boolean): Promise<PrintProjectRow | undefined> {
    const { rows } = await sql<PrintProjectRow>`
      UPDATE print_project SET "trashedAt" = ${trashed ? sql`clock_timestamp()` : null}, "updatedAt" = clock_timestamp()
      WHERE id = ${id}::uuid RETURNING *`.execute(this.db);
    return rows[0];
  }

  /** FL-2332: deletes one draft for good, only from the trash; whether it went. */
  async deleteTrashedProject(id: string): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      DELETE FROM print_project WHERE id = ${id}::uuid AND "trashedAt" IS NOT NULL RETURNING id`.execute(this.db);
    return rows.length > 0;
  }

  /** Removes drafts trashed before `before`; the ones that went. */
  async purgeTrashedProjects(before: Date): Promise<{ id: string; ownerId: string }[]> {
    const { rows } = await sql<{ id: string; ownerId: string }>`
      DELETE FROM print_project WHERE "trashedAt" IS NOT NULL AND "trashedAt" < ${before} RETURNING id, "ownerId"`.execute(
      this.db,
    );
    return rows;
  }

  /* ---------- Price lists ---------- */

  async getPriceLists(ownerId: string): Promise<PriceListRow[]> {
    const { rows } = await sql<PriceListRow>`
      SELECT * FROM photography_price_list WHERE "ownerId" = ${ownerId}::uuid ORDER BY "isDefault" DESC, name, id`.execute(
      this.db,
    );
    return rows;
  }

  async getPriceList(id: string): Promise<PriceListRow | undefined> {
    const { rows } = await sql<PriceListRow>`SELECT * FROM photography_price_list WHERE id = ${id}::uuid`.execute(
      this.db,
    );
    return rows[0];
  }

  async getDefaultPriceListId(ownerId: string): Promise<string | null> {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM photography_price_list WHERE "ownerId" = ${ownerId}::uuid AND "isDefault"`.execute(this.db);
    return rows[0]?.id ?? null;
  }

  /** Saves a list (a new one without `id`); marking it the default unmarks the studio's other lists. */
  async savePriceList(
    ownerId: string,
    input: PriceListInput,
    currency: string,
    id?: string,
  ): Promise<PriceListRow | undefined> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`photography_price_list:${ownerId}`}))`.execute(tx);
      if (input.isDefault) {
        await sql`UPDATE photography_price_list SET "isDefault" = false, "updatedAt" = clock_timestamp()
          WHERE "ownerId" = ${ownerId}::uuid AND "isDefault" AND id IS DISTINCT FROM ${id ?? null}::uuid`.execute(tx);
      }
      const { rows } = id
        ? await sql<PriceListRow>`
            UPDATE photography_price_list SET name = ${input.name}, "isDefault" = ${input.isDefault},
              "defaultMarkup" = ${json(input.defaultMarkup)}, rounding = ${input.rounding}, "off" = ${json(input.off)},
              markups = ${json(input.markups)}, "updatedAt" = clock_timestamp()
            WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid RETURNING *`.execute(tx)
        : await sql<PriceListRow>`
            INSERT INTO photography_price_list ("ownerId", name, "isDefault", "defaultMarkup", rounding, "off", markups, currency)
            VALUES (${ownerId}::uuid, ${input.name}, ${input.isDefault}, ${json(input.defaultMarkup)}, ${input.rounding},
              ${json(input.off)}, ${json(input.markups)}, ${currency})
            RETURNING *`.execute(tx);
      return rows[0];
    });
  }

  async deletePriceList(ownerId: string, id: string): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      DELETE FROM photography_price_list WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid RETURNING id`.execute(
      this.db,
    );
    return rows.length > 0;
  }

  /** The studio's print store switch and which price list each shoot uses (kept with the studio's workspace). */
  getStoreSettings(ownerId: string): Promise<PrintStoreSettings> {
    return this.readStoreSettings(this.db, ownerId);
  }

  private async readStoreSettings(db: Kysely<DB>, ownerId: string): Promise<PrintStoreSettings> {
    const { rows } = await sql<{ settings: PrintStoreSettings | null }>`
      SELECT value->'printStore' AS settings FROM user_metadata
      WHERE "userId" = ${ownerId}::uuid AND key = ${UserMetadataKey.PhotographyWorkspace}`.execute(db);
    return { enabled: rows[0]?.settings?.enabled ?? false, shoots: rows[0]?.settings?.shoots ?? {} };
  }

  /** Changes the settings as they are now, one change at a time, so two at once both count. */
  async updateStoreSettings(ownerId: string, change: (settings: PrintStoreSettings) => PrintStoreSettings) {
    await this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`print_store_settings:${ownerId}`}))`.execute(tx);
      const settings = change(await this.readStoreSettings(tx, ownerId));
      await sql`
        INSERT INTO user_metadata ("userId", key, value)
        VALUES (${ownerId}::uuid, ${UserMetadataKey.PhotographyWorkspace}, ${json({ shoots: [], printStore: settings })})
        ON CONFLICT ("userId", key) DO UPDATE SET value = user_metadata.value || ${json({ printStore: settings })}`.execute(
        tx,
      );
    });
  }

  /* ---------- Photos ---------- */

  async getAlbumName(id: string): Promise<string | null> {
    const { rows } = await sql<{ name: string }>`SELECT "albumName" AS name FROM album WHERE id = ${id}::uuid`.execute(
      this.db,
    );
    return rows[0]?.name ?? null;
  }

  async isAlbumLocked(id: string): Promise<boolean> {
    const { rows } = await sql`SELECT 1 FROM album WHERE id = ${id}::uuid AND "isLocked"`.execute(this.db);
    return rows.length > 0;
  }

  /** What printing needs to know about these photos (missing ids are left out). */
  async getAssetFacts(ids: string[]): Promise<PrintAssetFacts[]> {
    if (ids.length === 0) return [];
    const { rows } = await sql<PrintAssetFacts>`
      SELECT asset.id, asset."ownerId", asset.type = ${AssetType.Video} AS "isVideo",
        COALESCE(revision.width, asset.width, exif."exifImageWidth", 0)::int AS width,
        COALESCE(revision.height, asset.height, exif."exifImageHeight", 0)::int AS height,
        ${isLocked('asset')} AS locked,
        EXISTS (SELECT 1 FROM public.asset_origin origin WHERE origin."assetId" = asset.id) AS "partnerCopy",
        (asset."deletedAt" IS NOT NULL OR asset.status <> ${AssetStatus.Active}) AS trashed,
        revision.id AS "revisionId",
        -- a style try-out or an imported edit never becomes the current version by itself
        EXISTS (SELECT 1 FROM public.asset_develop_revision edit WHERE edit."assetId" = asset.id AND (
          (edit."isCurrent" AND (edit.status <> 'rendered' OR edit."masterPath" IS NULL))
          OR (edit.status IN ('queued', 'rendering') AND NOT edit."cancelRequested" AND edit."styleBatchId" IS NULL
            AND NOT (edit.recipe->'imported' IS NOT NULL AND COALESCE(edit.software, '') IN ('Lightroom', 'darktable')))
        )) AS "editPending",
        COALESCE(NULLIF(exif.title, ''), asset."originalFileName") AS title
      FROM asset
      LEFT JOIN asset_exif exif ON exif."assetId" = asset.id
      LEFT JOIN public.asset_develop_revision revision
        ON revision."assetId" = asset.id AND revision."isCurrent" AND revision.status = 'rendered' AND revision."masterPath" IS NOT NULL
      WHERE asset.id = ANY(${ids}::uuid[])`.execute(this.db);
    return rows;
  }

  /**
   * The file to print a photo from: the rendered edit when one is named (nothing when that edit is gone, never another
   * version in its place), else its full-size image (edited first) or original. `unedited` is for a client gallery, whose picture without a rendered edit is the photo as it was taken.
   */
  async getPrintSource(assetId: string, revisionId: string | null, unedited = false): Promise<PrintSource | undefined> {
    if (revisionId) {
      const { rows } = await sql<{ path: string }>`
        SELECT "masterPath" AS path FROM public.asset_develop_revision
        WHERE id = ${revisionId}::uuid AND "assetId" = ${assetId}::uuid AND status = 'rendered' AND "masterPath" IS NOT NULL`.execute(
        this.db,
      );
      return rows[0] && { path: rows[0].path, revisionId };
    }
    const { rows } = await sql<{ path: string }>`
      SELECT COALESCE(
        (SELECT file.path FROM asset_file file WHERE file."assetId" = asset.id AND file.type = ${AssetFileType.FullSize}
            AND NOT (${unedited}::boolean AND file."isEdited")
          ORDER BY file."isEdited" DESC LIMIT 1),
        asset."originalPath") AS path
      FROM asset WHERE asset.id = ${assetId}::uuid AND asset.type = ${AssetType.Image}`.execute(this.db);
    return rows[0] ? { path: rows[0].path, revisionId: null } : undefined;
  }

  /**
   * Photos a book or calendar may pick from an album, a memory or a list of ids: never videos' hidden halves, trashed
   * items, a partner's Locked copy, or anything this session may not see. The viewer's own Locked photos are among
   * them after the PIN, as in an order of prints. A larger source gives its best 5,000.
   */
  async getLayoutCandidates(
    source: { albumId?: string; memoryId?: string; assetIds?: string[] },
    options: HiddenContentQueryOptions,
  ): Promise<PrintLayoutFacts[]> {
    const scope = source.albumId
      ? sql`asset.id IN (SELECT "assetId" FROM album_asset WHERE "albumId" = ${source.albumId}::uuid)`
      : source.memoryId
        ? sql`asset.id IN (SELECT "assetId" FROM memory_asset WHERE "memoriesId" = ${source.memoryId}::uuid)`
        : sql`asset.id = ANY(${source.assetIds ?? []}::uuid[])`;
    const { rows } = await sql<PrintLayoutFacts>`
      SELECT asset.id, to_char(asset."localDateTime" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS date,
        CASE WHEN score.score IS NULL THEN NULL ELSE round(score.score * 100)::int END AS score,
        COALESCE(revision.width, asset.width, exif."exifImageWidth", 0)::int AS width,
        COALESCE(revision.height, asset.height, exif."exifImageHeight", 0)::int AS height,
        asset.type = ${AssetType.Video} AS "isVideo", asset."stackId", encode(asset.checksum, 'hex') AS checksum,
        COALESCE(NULLIF(exif.title, ''), asset."originalFileName") AS title
      FROM asset
      LEFT JOIN asset_exif exif ON exif."assetId" = asset.id
      LEFT JOIN asset_best_photo_score score ON score."assetId" = asset.id
      LEFT JOIN public.asset_develop_revision revision
        ON revision."assetId" = asset.id AND revision."isCurrent" AND revision.status = 'rendered' AND revision."masterPath" IS NOT NULL
      WHERE ${scope}
        AND asset."deletedAt" IS NULL AND asset.status = ${AssetStatus.Active}
        AND asset.visibility <> ${AssetVisibility.Hidden}
        AND NOT (${isLocked('asset')} AND EXISTS (SELECT 1 FROM public.asset_origin origin WHERE origin."assetId" = asset.id))
        AND NOT ${hiddenFromSession(options, 'asset')}
      ORDER BY score.score DESC NULLS LAST, asset."localDateTime" DESC, asset.id
      LIMIT 5000`.execute(this.db);
    return rows;
  }

  /** The photos among `ids` matched by their owner's Locked rules, when that owner is not `viewerId`. */
  async getHiddenFromOthers(ids: string[], viewerId: string): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const { rows } = await sql<{ id: string }>`
      SELECT asset.id FROM asset WHERE asset.id = ANY(${ids}::uuid[]) AND ${hiddenFromOthers(viewerId, 'asset')}`.execute(
      this.db,
    );
    return new Set(rows.map(({ id }) => id));
  }

  /** The photos among `ids` this session may not see (hidden, Locked and not revealed, or another owner's rules). */
  async getHiddenFromSession(ids: string[], options: HiddenContentQueryOptions): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const { rows } = await sql<{ id: string }>`
      SELECT asset.id FROM asset WHERE asset.id = ANY(${ids}::uuid[]) AND ${hiddenFromSession(options, 'asset')}`.execute(
      this.db,
    );
    return new Set(rows.map(({ id }) => id));
  }
}
