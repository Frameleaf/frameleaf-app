import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, Selectable, SqlBool, type Transaction, Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DesktopEnrollmentDto } from 'src/dtos/desktop.dto.js';
import type { MlEndpoint, MlSelection } from 'src/repositories/machine-learning.repository.js';
import type { CloudProbeFacts } from 'src/utils/frameleaf-cloud.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import {
  AssetVisibility,
  MediaOperationKind,
  MediaOperationStatus,
  MlDestinationHealth,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkload,
  SystemMetadataKey,
} from 'src/enum.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import {
  MlCloudModelChoiceTable,
  MlDestinationTable,
  MlProbeHardware,
  MlWorkloadAccountingTable,
  MlWorkloadRouteTable,
} from 'src/schema/tables/ml-destination.table.js';
import { hiddenContentAssetIdExists, hiddenFromOthers } from 'src/utils/database.js';
import {
  desktopAccountPermitted,
  desktopAssistancePolicySchema,
  householdDevices,
} from 'src/utils/desktop-assistance-policy.js';
import {
  DESKTOP_CHOICE_FIELD,
  type DesktopChoice,
  type DesktopChoices,
  readDesktopChoices,
} from 'src/utils/desktop-choice.js';
import {
  DEFAULT_DESKTOP_CATEGORY_SWITCHES,
  DESKTOP_CATEGORIES_METADATA_KEY,
  DESKTOP_RENDER_LINK_METADATA_KEY,
  DESKTOP_TELEMETRY_METADATA_KEY,
  type DesktopCategorySwitches,
  DesktopCategorySwitchesSchema,
  type DesktopHardwareProfile,
  DesktopHardwareProfileSchema,
  type DesktopProGpuPackStatus,
  type DesktopSleepState,
} from 'src/utils/desktop-gpu-policy.js';
import { type DesktopWorkloadRatesMap, desktopScanPerHour, parseDesktopWorkloadRates } from 'src/utils/desktop-rate.js';
import {
  desktopTranscodeClaimantDevice,
  desktopTranscodeEnabled,
  desktopTranscodesEveryone,
} from 'src/utils/desktop-transcode.js';
import { DESKTOP_PRESENCE_SECONDS, desktopChecksIn } from 'src/utils/desktop-worker-timing.js';
import { type HiddenContentFilter, hasHiddenContentFilter } from 'src/utils/hidden-content.js';
import { ML_BUDGET_WINDOW_DAYS } from 'src/utils/ml-destination.js';
import {
  ML_PROCESSING_ORDER_DEFAULT_SCOPE,
  MlProcessingOrder,
  MlRouteCandidate,
  MlRoutePlanInput,
  firstCandidate,
  planMlRoute,
  processingOrderOf,
} from 'src/utils/ml-processing-order.js';
import {
  recoveryAuthorityDigest,
  recoveryMlAdmissionIdentity,
  recoveryMlBindingSchema,
  recoveryMlEndpointIdentity,
  recoveryMlRefusal,
  recoveryMlRegistrySchema,
} from 'src/utils/recovery-ml-authority.js';

export type MlDestinationRow = Selectable<MlDestinationTable> & {
  /** Preserve PostgreSQL microseconds across the driver's Date conversion for probe CAS. */
  updatedAtToken: string;
};
/** An approved Frameleaf Desktop helper (FL-456), as the Computers page and the processing order read it. */
export type DesktopHelperRow = {
  id: string;
  name: string;
  platform: DesktopEnrollmentDto['platform'];
  architecture?: string;
  ready: boolean;
  lastSeenAt: Date | null;
  /** FL-1484: whose account is signed in on it */
  ownerName: string;
  /** FL-1484: it works on everyone's photos at home */
  household: boolean;
  /** FL-1761: it makes playback copies, and whether of other people's videos too */
  transcodeEnabled?: boolean;
  transcodeEveryone?: boolean;
  /** FL-1761: the copy it is making now. No file name for a Locked video or one hidden from this viewer. */
  transcoding?: { fileName: string | null; progress: number } | null;
  /**
   * Work taken away from it after it failed that work three times in a row, and until when it is held back
   * from qualifying again (null once the hold is over and it only has to qualify again).
   */
  withdrawn: Array<{ workload: 'clip' | 'face' | 'ocr'; until: Date | null }>;
  withdrawnWorkloads?: Array<{ workload: string; until: Date | null }>;
  hardwareProfile?: DesktopHardwareProfile | null;
  sleeping?: boolean;
  sleepingSince?: Date | null;
  sleepState?: DesktopSleepState;
  /** FL-2543: a changed permission signed it out moments ago, and it has not signed in again yet */
  signingIn?: boolean;
  /** FL-2543: it offered its search model and this server's search index could not take it */
  searchRefused?: boolean;
  categorySwitches?: DesktopCategorySwitches;
  proGpuPack?: DesktopProGpuPackStatus | null;
  linkedRenderWorkerId?: string | null;
  protocolVersion?: number;
  qualifiedWorkloads?: string[];
  /** FL-2380: per-workload measured throughput rates (from qualification or completed jobs). */
  workloadRates?: DesktopWorkloadRatesMap;
  /** FL-2380: overall measured first-scan items per hour on this computer, or null before measurement. */
  perHour?: number | null;
};
/** FL-2537: how many tasks of one kind a desktop is working on. */
export type DesktopWorkRow = { deviceId: string; workload: string; active: number };
export type MlCloudModelChoiceRow = Selectable<MlCloudModelChoiceTable>;
export type MlWorkloadRouteRow = Selectable<MlWorkloadRouteTable>;
export type MlWorkloadAccountingRow = Selectable<MlWorkloadAccountingTable>;

export type MlDestinationInsert = {
  kind: MlDestinationKind;
  name: string;
  url: string | null;
  authToken: string | null;
  enabled: boolean;
  workloads: MlWorkload[];
  budgetLimitUsd: number | null;
  maxRuntimeMinutes: number | null;
  maxUploadBytes: number | null;
  /** FL-72: a restoration worker on the GPU library analysis uses. Defaults to false. */
  sharesLibraryHardware?: boolean;
  /** FL-159: the Frameleaf Cloud data region. */
  region?: string | null;
};

export type MlDestinationPatch = Partial<MlDestinationInsert> & {
  consentAcknowledgedAt?: Date | null;
  consentAcknowledgedBy?: string | null;
  /** FL-159: the Frameleaf Cloud consent version the administrator accepted. */
  consentVersion?: string | null;
};

export type MlProbeRecord = {
  health: MlDestinationHealth;
  summary: string | null;
  workloads: MlWorkload[] | null;
  probedAt: Date;
  /** FL-72: acceleration facts from the same check. Omitted leaves the stored value alone. */
  hardware?: MlProbeHardware | null;
  latencyMs?: number | null;
  /** FL-159: what a Frameleaf Cloud check learned. Omitted leaves the stored value alone. */
  cloud?: CloudProbeFacts | null;
};

export type MlAccountingInsert = {
  destinationId: string;
  destinationKind: MlDestinationKind;
  workload: MlWorkload;
  jobId: string | null;
  jobName: string | null;
  bytesSent: number;
  bytesReceived: number;
  durationMs: number;
  outcome: 'success' | 'failure';
  costUsd: number | null;
  startedAt: Date;
  finishedAt: Date;
  /** FL-159: the Frameleaf Cloud job this request created, so its settlement can find the row. */
  cloudJobId?: string | null;
};

/** FL-159: one Frameleaf Cloud settlement applied to the accounting row of its job. */
export type MlSettlement = { cloudJobId: string; costUsd: number; credits: number | null };

/** FL-71: the destination that last served a job, for the Job manager's Worker column. */
export type MlJobDestination = {
  jobId: string;
  jobName: string;
  destinationKind: MlDestinationKind;
  destinationName: string | null;
};

/** Measured throughput for one destination and workload, from the accounting rows. */
export type MlThroughputSample = {
  sampleCount: number;
  bytesSent: number;
  durationMs: number;
  spentUsd: number;
};

const destinationVersion = sql<string>`"updatedAt"::text`.as('updatedAtToken');

/** Through text: a parameter typed `jsonb` is JSON-encoded again by the driver, storing a JSON string. */
const toJson = (value: unknown) => sql`${JSON.stringify(value)}::text::jsonb`;

/**
 * Storage for machine-learning destinations, workload routes and per-request accounting
 * (FL-110). Selection and admission live in `src/utils/ml-destination.ts`; this class only
 * reads and writes rows.
 */
@Injectable()
export class MlDestinationRepository {
  private cloudMlSettings?: MlRoutePlanInput['cloudMl'];

  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Common consumer fence; disabled state and cached probes cannot grant replacement authority. */
  async assertRecoveryAuthority(expected: MlDestinationRow): Promise<void> {
    const metadata = new SystemMetadataRepository(this.db);
    const input = await metadata.get(SystemMetadataKey.FrameleafRecoveryMlAuthority);
    const epoch = await metadata.getEffectiveConfigEpoch();
    if (!input && !epoch?.recoveryMlBinding) return;
    const registry = recoveryMlRegistrySchema.safeParse(input);
    if (!registry.success) throw recoveryMlRefusal();
    const binding = epoch?.recoveryMlBinding;
    if (binding && !recoveryMlBindingSchema.safeParse(binding).success) throw recoveryMlRefusal();
    if (
      binding &&
      (binding.recoveryId !== registry.data.recoveryId ||
        binding.preparedPlanDigest !== registry.data.preparedPlanDigest ||
        binding.replacementIdentity !== registry.data.replacementIdentity)
    )
      throw recoveryMlRefusal();
    if (registry.data.quarantine[expected.id]) throw recoveryMlRefusal();
    const current = await this.getById(expected.id);
    if (!current || recoveryMlAdmissionIdentity(current) !== recoveryMlAdmissionIdentity(expected))
      throw recoveryMlRefusal();
  }

  /** Direct endpoint callers also pass this fence; a token must match an admitted current row. */
  async assertEndpointAuthority(endpoint: MlEndpoint): Promise<string> {
    const metadata = new SystemMetadataRepository(this.db);
    const input = await metadata.get(SystemMetadataKey.FrameleafRecoveryMlAuthority);
    const epoch = await metadata.getEffectiveConfigEpoch();
    const rows = await this.getAll();
    const matches = rows.filter((row) =>
      endpoint.cloud
        ? row.kind === MlDestinationKind.FrameleafCloud
        : row.url === endpoint.url && (row.authToken ?? null) === (endpoint.authToken ?? null),
    );
    const parsed = input || epoch?.recoveryMlBinding ? recoveryMlRegistrySchema.safeParse(input) : null;
    if (parsed && !parsed.success) throw recoveryMlRefusal();
    const registry = parsed?.data ?? null;
    const admitted = matches.filter((row) => row.enabled && !registry?.quarantine[row.id]);
    if (registry) {
      if (admitted.length === 0) throw recoveryMlRefusal();
      for (const row of admitted) await this.assertRecoveryAuthority(row);
    }
    // Probe receipts belong to the current policy and recovery binding, not just URL/token.
    return recoveryAuthorityDigest({
      epoch,
      registry,
      admitted: admitted.map((row) => recoveryMlAdmissionIdentity(row)).sort(),
    });
  }

  async recoveryRegistry() {
    const input = await new SystemMetadataRepository(this.db).get(SystemMetadataKey.FrameleafRecoveryMlAuthority);
    if (!input) return null;
    const parsed = recoveryMlRegistrySchema.safeParse(input);
    if (!parsed.success) throw recoveryMlRefusal();
    return parsed.data;
  }

  /** Only explicit admin update clears quarantine, after waits and under C1-before-row order. */
  async updateRecoveryBinding(auth: AuthDto, expected: MlDestinationRow, patch: MlDestinationPatch) {
    if (
      !auth?.session ||
      !auth.user.isAdmin ||
      auth.apiKey ||
      auth.sharedLink ||
      patch.enabled !== true ||
      (!!expected.authToken && patch.authToken === undefined) ||
      (expected.kind !== MlDestinationKind.FrameleafCloud && typeof patch.url !== 'string')
    )
      throw recoveryMlRefusal();
    return new SystemMetadataRepository(this.db).withConfigTransaction(async (metadata, tx) => {
      if (!(await currentAuth(tx, auth.user.id, auth.session!.id, true))) throw recoveryMlRefusal();
      const actor = await tx
        .selectFrom('user')
        .select('isAdmin')
        .where('id', '=', auth.user.id)
        .where('deletedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!actor?.isAdmin) throw recoveryMlRefusal();
      const current = await tx
        .selectFrom('ml_destination')
        .selectAll()
        .select(destinationVersion)
        .where('id', '=', expected.id)
        .forUpdate()
        .executeTakeFirst();
      if (!current || recoveryMlEndpointIdentity(current) !== recoveryMlEndpointIdentity(expected))
        throw recoveryMlRefusal();
      const registry = recoveryMlRegistrySchema.safeParse(
        await metadata.get(SystemMetadataKey.FrameleafRecoveryMlAuthority),
      );
      if (
        !registry.success ||
        !registry.data.quarantine[current.id] ||
        registry.data.quarantine[current.id] !== recoveryMlEndpointIdentity(current)
      )
        throw recoveryMlRefusal();
      const repository = new MlDestinationRepository(tx);
      const row = await repository.update(current.id, { ...patch });
      await tx
        .updateTable('ml_destination')
        .set({ consentAcknowledgedAt: null, consentAcknowledgedBy: null, consentVersion: null })
        .where('id', '=', row.id)
        .execute();
      await repository.recordProbe(current.id, {
        health: MlDestinationHealth.Unknown,
        summary: null,
        workloads: null,
        probedAt: new Date(),
        hardware: null,
        latencyMs: null,
        cloud: null,
      });
      delete registry.data.quarantine[current.id];
      await metadata.set(SystemMetadataKey.FrameleafRecoveryMlAuthority, registry.data);
      if (!(await currentAuth(tx, auth.user.id, auth.session!.id, true))) throw recoveryMlRefusal();
      return (await repository.getById(row.id))!;
    });
  }

  @GenerateSql()
  getAll(): Promise<MlDestinationRow[]> {
    return this.db
      .selectFrom('ml_destination')
      .selectAll()
      .select(destinationVersion)
      .orderBy('kind', 'asc')
      .orderBy('name', 'asc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getById(id: string): Promise<MlDestinationRow | undefined> {
    return this.db
      .selectFrom('ml_destination')
      .selectAll()
      .select(destinationVersion)
      .where('id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.STRING, DummyValue.STRING] })
  getByUrl(kind: MlDestinationKind, url: string): Promise<MlDestinationRow | undefined> {
    return this.db
      .selectFrom('ml_destination')
      .selectAll()
      .select(destinationVersion)
      .where('kind', '=', kind)
      .where('url', '=', url)
      .executeTakeFirst();
  }

  async create(destination: MlDestinationInsert): Promise<MlDestinationRow> {
    const values: Insertable<MlDestinationTable> = {
      ...destination,
      workloads: toJson(destination.workloads) as unknown as MlWorkload[],
    };
    return this.db
      .insertInto('ml_destination')
      .values(values)
      .returningAll()
      .returning(destinationVersion)
      .executeTakeFirstOrThrow();
  }

  async update(id: string, patch: MlDestinationPatch): Promise<MlDestinationRow> {
    const values: Updateable<MlDestinationTable> = {
      ...patch,
      workloads: patch.workloads === undefined ? undefined : (toJson(patch.workloads) as unknown as MlWorkload[]),
      updatedAt: new Date(),
    };
    return this.db
      .updateTable('ml_destination')
      .set(values)
      .where('id', '=', id)
      .returningAll()
      .returning(destinationVersion)
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string): Promise<void> {
    await this.db.deleteFrom('ml_destination').where('id', '=', id).execute();
  }

  async recordProbe(id: string, probe: MlProbeRecord, expected?: MlDestinationRow): Promise<void> {
    if (expected) await this.assertRecoveryAuthority(expected);
    const diagnostics = {
      ...(probe.hardware !== undefined && {
        lastProbeHardware: probe.hardware === null ? null : (toJson(probe.hardware) as unknown as MlProbeHardware),
      }),
      ...(probe.latencyMs !== undefined && { lastProbeLatencyMs: probe.latencyMs }),
      ...(probe.cloud !== undefined && {
        lastProbeCloud: probe.cloud === null ? null : (toJson(probe.cloud) as unknown as CloudProbeFacts),
      }),
    };
    await this.db
      .updateTable('ml_destination')
      .set({
        lastProbeAt: probe.probedAt,
        lastProbeHealth: probe.health,
        lastProbeSummary: probe.summary,
        lastProbeWorkloads: probe.workloads === null ? null : (toJson(probe.workloads) as unknown as MlWorkload[]),
        ...diagnostics,
      })
      .where('id', '=', id)
      .$if(!!expected, (query) =>
        query
          .where('kind', '=', expected!.kind)
          .where('enabled', '=', expected!.enabled)
          .where(sql<boolean>`"updatedAt" = ${expected!.updatedAtToken}::timestamptz`)
          .where(sql<boolean>`url IS NOT DISTINCT FROM ${expected!.url}`)
          .where(sql<boolean>`"authToken" IS NOT DISTINCT FROM ${expected!.authToken}`),
      )
      // Concurrent admissions may have read the row before this observation was persisted.
      .where((eb) =>
        eb.or([
          eb('lastProbeAt', 'is', null),
          eb('lastProbeAt', '<', probe.probedAt),
          // Admission can cache/persist the observation while a manual probe is still gathering GPU
          // inventory. Let that same observation add diagnostics without rewriting identical records.
          eb.and([
            eb('lastProbeAt', '=', probe.probedAt),
            eb.or(
              Object.entries(diagnostics).map(
                ([column, value]) => sql<SqlBool>`${sql.ref(column)} is distinct from ${value}`,
              ),
            ),
          ]),
        ]),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  getStoredRoute(workload: MlWorkload): Promise<MlWorkloadRouteRow | undefined> {
    return this.db.selectFrom('ml_workload_route').selectAll().where('workload', '=', workload).executeTakeFirst();
  }

  /**
   * FL-456: where a job of this workload goes now: the first place in its processing order that is
   * available, else the first place in it (the job waits there). Undefined when its order names nowhere
   * it could run. Every reader that asks "where is this workload routed" reads this.
   */
  async getRoute(workload: MlWorkload): Promise<MlWorkloadRouteRow | undefined> {
    const candidate = firstCandidate(await this.resolveRoute(workload));
    return candidate && { workload, destinationId: candidate.destinationId, modelId: null, updatedAt: new Date() };
  }

  /** FL-456: `getRoute` for every workload that has somewhere to go, and whether a Frameleaf Desktop does it. */
  async getRoutes(): Promise<(MlWorkloadRouteRow & { desktopPool?: boolean })[]> {
    const plans = await this.resolveRoutes(Object.values(MlWorkload));
    return [...plans].flatMap(([workload, candidates]) => {
      const candidate = firstCandidate(candidates);
      return candidate
        ? [
            {
              workload,
              destinationId: candidate.destinationId,
              modelId: null,
              updatedAt: new Date(),
              desktopPool: candidate.desktopPool,
            },
          ]
        : [];
    });
  }

  /** FL-456: every place a job of this workload may run, in the order it is tried. */
  async resolveRoute(workload: MlWorkload): Promise<MlRouteCandidate[]> {
    return (await this.resolveRoutes([workload])).get(workload) ?? [];
  }

  async resolveRoutes(workloads: MlWorkload[]): Promise<Map<MlWorkload, MlRouteCandidate[]>> {
    const [order, destinations, stored, helpers, choices] = await Promise.all([
      this.getProcessingOrder(),
      this.getAll(),
      this.getRouteStates(),
      this.getDesktopHelpers(),
      this.getDesktopChoices(),
    ]);
    const since = new Date(Date.now() - ML_BUDGET_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const spentUsd = new Map<string, number>();
    for (const destination of destinations) {
      if (destination.budgetLimitUsd !== null) {
        spentUsd.set(destination.id, await this.getSpend(destination.id, since));
      }
    }
    const plans = new Map<MlWorkload, MlRouteCandidate[]>();
    for (const workload of workloads) {
      const storedRoute = stored.find((route) => route.workload === workload);
      const chosen = choices[workload]?.deviceId;
      plans.set(
        workload,
        planMlRoute({
          workload,
          order,
          destinations,
          storedRoute: storedRoute && { destinationId: storedRoute.destinationId, origin: storedRoute.origin },
          cloudMl: this.cloudMlSettings,
          desktopsReady: helpers.some((helper) => helper.ready && (!chosen || helper.id === chosen)),
          desktopChosen: !!chosen,
          spentUsd,
        }),
      );
    }
    return plans;
  }

  /**
   * FL-456: the saved Frameleaf Cloud processing settings, so routing skips Frameleaf Cloud while it is
   * turned off or kept away from a kind of work. Set from the configuration on every change.
   */
  setCloudMlSettings(settings: MlRoutePlanInput['cloudMl']) {
    this.cloudMlSettings = settings && { enabled: settings.enabled, routing: { ...settings.routing } };
  }

  /** FL-456: the main processing order and every workload's own list. */
  async getProcessingOrder(): Promise<MlProcessingOrder> {
    return processingOrderOf(await this.db.selectFrom('ml_processing_order').select(['scope', 'sources']).execute());
  }

  /** FL-2538: this repository inside a transaction, so several placements are saved together or not at all. */
  withTransaction(tx: Transaction<DB>): MlDestinationRepository {
    const scoped = new MlDestinationRepository(tx);
    scoped.setCloudMlSettings(this.cloudMlSettings);
    return scoped;
  }

  private inTransaction<T>(run: (db: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.isTransaction ? run(this.db as Transaction<DB>) : this.db.transaction().execute(run);
  }

  /** FL-2538: the kinds of work given to one Frameleaf Desktop. */
  getDesktopChoices(): Promise<DesktopChoices> {
    return readDesktopChoices(this.db);
  }

  /** FL-2538: give a kind of work whose list names the person's computers to one of them. */
  async setDesktopChoice(workload: MlWorkload, choice: DesktopChoice): Promise<void> {
    await new SystemMetadataRepository(this.db).setEntry(
      SystemMetadataKey.DesktopWorkChoice,
      DESKTOP_CHOICE_FIELD,
      workload,
      choice,
    );
  }

  /**
   * FL-2538: a chosen computer is gone, or may no longer see everyone's photos. Its work goes back to this
   * server where that can run it, else it is off. The computer's name is kept so the page can say so.
   */
  async releaseDesktop(deviceId: string): Promise<void> {
    const choices = await this.getDesktopChoices();
    const workloads = Object.values(MlWorkload).filter((workload) => choices[workload]?.deviceId === deviceId);
    if (workloads.length === 0) return;
    const device = await this.db
      .selectFrom('desktop_device')
      .select('name')
      .where('id', '=', deviceId)
      .executeTakeFirst();
    const local = (await this.getAll()).filter((row) => row.kind === MlDestinationKind.Local && row.enabled);
    for (const workload of workloads) {
      const to = local.some((row) => row.workloads.includes(workload)) ? 'server' : 'off';
      await this.setProcessingOrder(workload, to === 'server' ? [MlProcessingSource.Local] : []);
      await (to === 'server' ? this.restoreDefaultRoute(workload) : this.clearRoute(workload));
      await this.setDesktopChoice(workload, {
        returned: { name: device?.name ?? '', to, at: new Date().toISOString() },
      });
    }
  }

  /**
   * FL-456: save the main list (scope `default`) or a workload's own list; null removes a workload's list.
   * A workload's new list also ends its time on one chosen Frameleaf Desktop (FL-2538).
   */
  async setProcessingOrder(scope: string, sources: MlProcessingSource[] | null): Promise<void> {
    if (scope !== ML_PROCESSING_ORDER_DEFAULT_SCOPE) {
      await new SystemMetadataRepository(this.db).deleteEntry(
        SystemMetadataKey.DesktopWorkChoice,
        DESKTOP_CHOICE_FIELD,
        scope,
      );
    }
    if (sources === null) {
      if (scope === ML_PROCESSING_ORDER_DEFAULT_SCOPE) {
        throw new Error('The main processing order cannot be removed');
      }
      await this.db.deleteFrom('ml_processing_order').where('scope', '=', scope).execute();
      return;
    }
    const json = toJson(sources) as unknown as MlProcessingSource[];
    await this.db
      .insertInto('ml_processing_order')
      .values({ scope, sources: json, updatedAt: new Date() })
      .onConflict((oc) => oc.column('scope').doUpdateSet({ sources: json, updatedAt: new Date() }))
      .execute();
  }

  /** FL-456: approved Frameleaf Desktop helpers, and how many of them are ready now. */
  async getDesktopCounts(): Promise<{ approved: number; ready: number }> {
    const helpers = await this.getDesktopHelpers();
    return { approved: helpers.length, ready: helpers.filter((helper) => helper.ready).length };
  }

  /**
   * Approved Frameleaf Desktop helpers of accounts with desktop assistance, each with whether it is ready
   * now (online within `DESKTOP_PRESENCE_SECONDS` with ready models registered on its active session) and
   * when it last checked in. The Computers page lists these and the processing order counts them, so both
   * read the same helpers.
   */
  async getDesktopHelpers(viewerId?: string, hiddenContent?: HiddenContentFilter): Promise<DesktopHelperRow[]> {
    const metadata = await new SystemMetadataRepository(this.db).get(SystemMetadataKey.FrameleafDesktopAssistance);
    const policy = desktopAssistancePolicySchema.safeParse(metadata ?? { version: 1, accounts: {} });
    if (!policy.success || Object.keys(policy.data.accounts).length === 0) {
      return [];
    }
    const { rows } = await sql<{
      id: string;
      name: string;
      platform: DesktopEnrollmentDto['platform'];
      architecture: string;
      ready: boolean;
      lastSeenAt: Date | null;
      ownerName: string;
      userId: string;
      qualifiedWorkloads: string[];
    }>`
      SELECT d.id, d.name, d.platform, d.architecture, d."userId", u.name AS "ownerName", EXISTS (
        SELECT 1 FROM desktop_worker_session w
        JOIN session p ON p.id = w."photoSessionId" AND p."userId" = d."userId"
        WHERE w."deviceId" = d.id AND w."authorizationEpoch" = d."authorizationEpoch"
          AND w."revokedAt" IS NULL AND w."expiresAt" > clock_timestamp()
          AND w."lastSeenAt" > clock_timestamp() - ${sql.raw(`interval '${DESKTOP_PRESENCE_SECONDS} seconds'`)}
          AND jsonb_typeof(w."modelKeys") = 'array'
          AND jsonb_array_length(w."modelKeys") > 0
          AND (p."expiresAt" IS NULL OR p."expiresAt" > clock_timestamp())
      ) AS ready, (
        SELECT max(w."lastSeenAt") FROM desktop_worker_session w
        WHERE w."deviceId" = d.id AND w."authorizationEpoch" = d."authorizationEpoch"
      ) AS "lastSeenAt",
      COALESCE((
        SELECT array_agg(DISTINCT split_part(k, ':', 1))
        FROM desktop_worker_session w, jsonb_array_elements_text(w."modelKeys") k
        WHERE w."deviceId" = d.id AND w."authorizationEpoch" = d."authorizationEpoch"
          AND w."revokedAt" IS NULL AND w."expiresAt" > clock_timestamp()
          AND jsonb_typeof(w."modelKeys") = 'array'
      ), '{}'::text[]) AS "qualifiedWorkloads"
      FROM desktop_device d JOIN "user" u ON u.id = d."userId" AND u."deletedAt" IS NULL
      WHERE d.state = 'preparing' AND d.mode = 'client-worker' AND d."revokedAt" IS NULL
      ORDER BY d.name, d.id`.execute(this.db);
    const household = householdDevices(policy.data);
    const metadataRepo = new SystemMetadataRepository(this.db);
    const [rawFailures, rawTelemetry, rawCategories, rawRenderLinks] = await Promise.all([
      metadataRepo.get(SystemMetadataKey.FrameleafDesktopModelFailures),
      metadataRepo.get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey),
      metadataRepo.get(DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey),
      metadataRepo.get(DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey),
    ]);
    const failures = (rawFailures as Record<string, { heldUntil?: string }> | null) ?? {};
    const telemetryByDevice =
      (
        rawTelemetry as {
          devices?: Record<
            string,
            {
              hardwareProfile?: unknown;
              protocolVersion?: number;
              sleepState?: DesktopSleepState;
              sleepingSince?: string | null;
              signedOutAt?: string;
              searchRefused?: boolean;
              workloadRates?: unknown;
            }
          >;
        } | null
      )?.devices ?? {};
    const categoriesByDevice = (rawCategories as { devices?: Record<string, unknown> } | null)?.devices ?? {};
    const renderLinksByDevice =
      (rawRenderLinks as { devices?: Record<string, { renderWorkerId?: string }> } | null)?.devices ?? {};
    const withdrawnFor = (id: string, allowed: Set<string> | null) => {
      const workloads = new Map<string, Date | null>();
      for (const [key, entry] of Object.entries(failures)) {
        const [device, workload] = key.split(':', 2);
        if (device !== id || !entry.heldUntil) continue;
        if (allowed && !allowed.has(workload)) continue;
        const until = new Date(entry.heldUntil);
        const held = until.getTime() > Date.now() ? until : null;
        const known = workloads.get(workload);
        workloads.set(workload, held && (!known || held > known) ? held : (known ?? held));
      }
      return [...workloads].map(([workload, until]) => ({ workload, until }));
    };
    const legacyWorkloads = new Set(['clip', 'face', 'ocr']);
    const transcoding = await this.getDesktopConversions(
      policy.data.transcodeEnabledDevices ?? [],
      viewerId,
      hiddenContent,
    );
    return rows
      .filter((row) => desktopAccountPermitted(policy.data, row.userId))
      .map(({ id, name, platform, architecture, ready, lastSeenAt, ownerName, qualifiedWorkloads }) => {
        const telemetry = telemetryByDevice[id];
        const parsedProfile = telemetry?.hardwareProfile
          ? DesktopHardwareProfileSchema.safeParse(telemetry.hardwareProfile)
          : undefined;
        const hardwareProfile = parsedProfile?.success ? parsedProfile.data : null;
        const parsedCategories = DesktopCategorySwitchesSchema.safeParse(
          categoriesByDevice[id] ?? DEFAULT_DESKTOP_CATEGORY_SWITCHES,
        );
        const categorySwitches = parsedCategories.success ? parsedCategories.data : DEFAULT_DESKTOP_CATEGORY_SWITCHES;
        // FL-2543: a computer that checks in without one AI model is awake: it still has to get them
        const online = desktopChecksIn(lastSeenAt, !!qualifiedWorkloads?.length);
        const sleepState: DesktopSleepState =
          telemetry?.sleepState ?? (ready || online ? 'awake' : lastSeenAt ? 'sleeping' : 'offline');
        const sleeping = sleepState === 'sleeping' || sleepState === 'offline' || !(ready || online);
        const sleepingSince = sleeping && telemetry?.sleepingSince ? new Date(telemetry.sleepingSince) : null;
        const workloadRates = parseDesktopWorkloadRates(telemetry?.workloadRates);
        const perHour = desktopScanPerHour(workloadRates);
        return {
          id,
          name,
          platform,
          architecture,
          ready,
          lastSeenAt,
          ownerName,
          household: household.has(id),
          transcodeEnabled: desktopTranscodeEnabled(policy.data, id),
          transcodeEveryone: desktopTranscodesEveryone(policy.data, id),
          transcoding: transcoding.get(id) ?? null,
          withdrawn: withdrawnFor(id, legacyWorkloads) as DesktopHelperRow['withdrawn'],
          withdrawnWorkloads: withdrawnFor(id, null),
          hardwareProfile,
          sleeping,
          sleepingSince,
          sleepState,
          signingIn: !lastSeenAt && desktopChecksIn(telemetry?.signedOutAt ?? null, false),
          searchRefused: telemetry?.searchRefused === true && !qualifiedWorkloads?.includes('clip'),
          categorySwitches,
          proGpuPack: hardwareProfile?.proGpuPack ?? null,
          linkedRenderWorkerId: renderLinksByDevice[id]?.renderWorkerId ?? null,
          protocolVersion: telemetry?.protocolVersion ?? 1,
          qualifiedWorkloads: qualifiedWorkloads ?? [],
          workloadRates,
          perHour,
        };
      });
  }

  /**
   * FL-2537: the tasks every desktop holds a live lease for under its current authorization. Counts only. Apart from
   * `getDesktopHelpers`, which every routed job reads.
   */
  async getDesktopWork(): Promise<DesktopWorkRow[]> {
    const { rows } = await sql<DesktopWorkRow>`
      SELECT a."deviceId", split_part(t."modelKey", ':', 1) AS workload, count(*)::int AS active
      FROM desktop_ml_attempt a
      JOIN desktop_ml_task t ON t."attemptId" = a.id AND t.state = 'running'
      JOIN desktop_device d ON d.id = a."deviceId" AND d."authorizationEpoch" = a."authorizationEpoch"
      WHERE a.outcome IS NULL AND a."expiresAt" > clock_timestamp()
      GROUP BY 1, 2
      ORDER BY 1, 2`.execute(this.db);
    return rows;
  }

  /** FL-2537: which desktop holds a live lease for each of these queue jobs now, by job id. */
  async getDesktopJobNames(jobIds: string[]): Promise<Map<string, string>> {
    if (jobIds.length === 0) return new Map();
    const { rows } = await sql<{ jobId: string; name: string }>`
      SELECT t.disclosure -> 'job' ->> 'id' AS "jobId", d.name
      FROM desktop_ml_task t
      JOIN desktop_ml_attempt a ON a.id = t."attemptId"
      JOIN desktop_device d ON d.id = a."deviceId" AND d."authorizationEpoch" = a."authorizationEpoch"
      WHERE t.state = 'running' AND a.outcome IS NULL AND a."expiresAt" > clock_timestamp()
        AND t.disclosure -> 'job' ->> 'id' = ANY(${jobIds}::text[])`.execute(this.db);
    return new Map(rows.map(({ jobId, name }) => [jobId, name]));
  }

  /** FL-1761: the playback copy each computer that is turned on holds a live lease for. */
  private async getDesktopConversions(deviceIds: string[], viewerId?: string, hiddenContent?: HiddenContentFilter) {
    const conversions = new Map<string, { fileName: string | null; progress: number }>();
    if (deviceIds.length === 0) return conversions;
    const rows = await this.db
      .selectFrom('media_operation as operation')
      .innerJoin('asset', 'asset.id', 'operation.assetId')
      .select(['operation.claimedBy', 'operation.progress', 'asset.originalFileName'])
      .select(
        sql<boolean>`("asset"."visibility" = ${AssetVisibility.Locked} or ${hiddenFromOthers(viewerId, 'asset')}
          or ${hasHiddenContentFilter(hiddenContent) ? hiddenContentAssetIdExists(sql.ref('asset.id'), hiddenContent) : sql.lit(false)})`.as(
          'withheld',
        ),
      )
      .where('operation.kind', '=', MediaOperationKind.PlaybackTranscode)
      .where('operation.status', 'in', [
        MediaOperationStatus.Preparing,
        MediaOperationStatus.Rendering,
        MediaOperationStatus.Validating,
      ])
      // Only a claim under the computer's current authorization is live work.
      .where(
        sql<boolean>`exists (select 1 from desktop_device d where d.id = any(${deviceIds}::uuid[])
          and operation."claimedBy" = 'desktop:' || d.id::text || ':' || d."authorizationEpoch"::text)`,
      )
      .where('operation.claimExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where('operation.cancelRequestedAt', 'is', null)
      .where('asset.deletedAt', 'is', null)
      .execute();
    for (const row of rows) {
      const deviceId = desktopTranscodeClaimantDevice(row.claimedBy);
      if (!deviceId) continue;
      conversions.set(deviceId, {
        fileName: row.withheld ? null : row.originalFileName,
        progress: Math.min(100, Math.max(0, Math.round(Number(row.progress)))),
      });
    }
    return conversions;
  }

  /**
   * FL-456: a workload that follows the processing order again gets back the route this server makes on
   * its own (to its first machine learning that may run it), so the desktop assistance pool can take its
   * work again. A route an administrator pinned is replaced; one this server made is left alone.
   */
  async restoreDefaultRoute(workload: MlWorkload): Promise<void> {
    await this.inTransaction(async (db) => {
      await this.lockRoute(db, workload);
      const inTransaction = new MlDestinationRepository(db);
      const state = (await inTransaction.getRouteStates()).find((row) => row.workload === workload);
      if (state?.origin === 'default') {
        return;
      }
      await db.deleteFrom('ml_workload_route').where('workload', '=', workload).execute();
      await db.deleteFrom('ml_workload_route_origin').where('workload', '=', workload).execute();
      const local = (await inTransaction.getAll()).find(
        (row) => row.kind === MlDestinationKind.Local && row.enabled && row.workloads.includes(workload),
      );
      if (!local) {
        return;
      }
      await this.writeRouteOrigin(db, workload, local.id, 'default');
      await db
        .insertInto('ml_workload_route')
        .values({ workload, destinationId: local.id, updatedAt: new Date() })
        .execute();
    });
  }

  private lockRoute(db: Kysely<DB>, workload: MlWorkload) {
    return sql`SELECT pg_advisory_xact_lock(hashtextextended('frameleaf:ml-route:' || ${workload}::text, 0))`.execute(
      db,
    );
  }

  private writeRouteOrigin(
    db: Kysely<DB>,
    workload: MlWorkload,
    destinationId: string | null,
    origin: 'default' | 'pinned',
  ) {
    const values = { workload, destinationId, origin, revisionId: randomUUID(), updatedAt: new Date() };
    return db
      .insertInto('ml_workload_route_origin')
      .values(values)
      .onConflict((oc) =>
        origin === 'default' ? oc.column('workload').doNothing() : oc.column('workload').doUpdateSet(values),
      )
      .returning(['workload', 'revisionId'])
      .executeTakeFirst();
  }

  /**
   * Route a workload to a destination. FL-186: the route no longer carries the Frameleaf Cloud model
   * (`ml_cloud_model_choice` does), so `modelId` is left untouched and is no longer read.
   */
  async setRoute(workload: MlWorkload, destinationId: string): Promise<void> {
    await this.inTransaction(async (db) => {
      await this.lockRoute(db, workload);
      await db
        .insertInto('ml_workload_route')
        .values({ workload, destinationId, updatedAt: new Date() })
        .onConflict((oc) => oc.column('workload').doUpdateSet({ destinationId, updatedAt: new Date() }))
        .execute();
      await this.writeRouteOrigin(db, workload, destinationId, 'pinned');
    });
  }

  async setDefaultRoute(workload: MlWorkload, destinationId: string): Promise<boolean> {
    return this.inTransaction(async (db) => {
      await this.lockRoute(db, workload);
      const route = await db
        .selectFrom('ml_workload_route')
        .select('workload')
        .where('workload', '=', workload)
        .executeTakeFirst();
      const intent = await db
        .selectFrom('ml_workload_route_origin')
        .select('workload')
        .where('workload', '=', workload)
        .executeTakeFirst();
      if (route || intent) return false;
      const recorded = await this.writeRouteOrigin(db, workload, destinationId, 'default');
      if (!recorded) return false;
      const inserted = await db
        .insertInto('ml_workload_route')
        .values({ workload, destinationId, updatedAt: new Date() })
        .onConflict((oc) => oc.column('workload').doNothing())
        .returning('workload')
        .executeTakeFirst();
      if (!inserted) {
        await db
          .deleteFrom('ml_workload_route_origin')
          .where('workload', '=', workload)
          .where('revisionId', '=', recorded.revisionId)
          .execute();
        return false;
      }
      return true;
    });
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  async clearRoute(workload: MlWorkload): Promise<void> {
    await this.inTransaction(async (db) => {
      await this.lockRoute(db, workload);
      await db.deleteFrom('ml_workload_route').where('workload', '=', workload).execute();
      await this.writeRouteOrigin(db, workload, null, 'pinned');
    });
  }

  @GenerateSql()
  getRouteStates() {
    const current = sql<SqlBool>`(origin.origin='pinned' AND origin."destinationId" IS NULL AND route.workload IS NULL)
      OR (route."destinationId"=origin."destinationId")`;
    return this.db
      .selectFrom('ml_workload_route as route')
      .fullJoin('ml_workload_route_origin as origin', 'origin.workload', 'route.workload')
      .select([
        sql<MlWorkload>`COALESCE(route.workload, origin.workload)`.as('workload'),
        'route.destinationId',
        sql<'default' | 'pinned' | 'legacy'>`CASE WHEN ${current} THEN origin.origin ELSE 'legacy' END`.as('origin'),
        sql<string | null>`CASE WHEN ${current} THEN origin."revisionId" ELSE NULL END`.as('revisionId'),
      ])
      .orderBy('workload', 'asc')
      .execute();
  }

  /**
   * The home destination a desktop stands in for is still the one its work was admitted to. Which route or
   * processing order sent the work there does not matter to a desktop, so routes are not checked.
   */
  async assertDesktopDestination(
    selection: Pick<MlSelection, 'destinationId' | 'kind' | 'endpoint'>,
    tx?: Transaction<DB>,
    workload: MlWorkload = MlWorkload.Clip,
  ) {
    const destination = await (tx ?? this.db)
      .selectFrom('ml_destination')
      .selectAll()
      .where('id', '=', selection.destinationId)
      .executeTakeFirst();
    if (
      !destination ||
      !destination.enabled ||
      destination.kind !== selection.kind ||
      !destination.workloads.includes(workload) ||
      destination.url !== selection.endpoint.url ||
      (destination.authToken ?? null) !== (selection.endpoint.authToken ?? null)
    )
      throw new Error('desktop_pool_destination_changed');
  }

  /** FL-186: the Frameleaf Cloud model an administrator chose per model group. */
  @GenerateSql()
  getCloudModelChoices(): Promise<MlCloudModelChoiceRow[]> {
    return this.db.selectFrom('ml_cloud_model_choice').selectAll().orderBy('modelGroup', 'asc').execute();
  }

  /** FL-186: the chosen Frameleaf Cloud model SKU of one model group, or null for the catalogue default. */
  @GenerateSql({ params: [DummyValue.STRING] })
  async getCloudModelChoice(group: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('ml_cloud_model_choice')
      .select('modelId')
      .where('modelGroup', '=', group)
      .executeTakeFirst();
    return row?.modelId ?? null;
  }

  async setCloudModelChoice(group: string, modelId: string): Promise<void> {
    await this.db
      .insertInto('ml_cloud_model_choice')
      .values({ modelGroup: group, modelId, updatedAt: new Date() })
      .onConflict((oc) => oc.column('modelGroup').doUpdateSet({ modelId, updatedAt: new Date() }))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  async clearCloudModelChoice(group: string): Promise<void> {
    await this.db.deleteFrom('ml_cloud_model_choice').where('modelGroup', '=', group).execute();
  }

  async recordAccounting(entry: MlAccountingInsert): Promise<void> {
    await this.db.insertInto('ml_workload_accounting').values(entry).execute();
  }

  /**
   * FL-163: record a Frameleaf Cloud job once. A job adopted again after a replayed submission (same
   * idempotency key) already has its row, which its settlement fills; a second row would count it twice.
   */
  async recordCloudJobAccounting(entry: MlAccountingInsert & { cloudJobId: string }): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${entry.cloudJobId}))`.execute(trx);
      const existing = await trx
        .selectFrom('ml_workload_accounting')
        .select('id')
        .where('cloudJobId', '=', entry.cloudJobId)
        .executeTakeFirst();
      if (existing) {
        return false;
      }
      await trx.insertInto('ml_workload_accounting').values(entry).execute();
      return true;
    });
  }

  /**
   * FL-159: apply Frameleaf Cloud settlements to the accounting rows of their jobs. Returns how many
   * rows changed; a settlement for a job this server never recorded changes nothing.
   */
  async applySettlements(settlements: MlSettlement[]): Promise<number> {
    // A job reported twice counts once, with its last report: Postgres would otherwise apply one of
    // the duplicate rows arbitrarily.
    const unique = new Map(settlements.map((settlement) => [settlement.cloudJobId, settlement])).values().toArray();
    if (unique.length === 0) {
      return 0;
    }
    // One statement per reconcile, matched through the cloud job id index (fork migration 201); a
    // row already carrying the settled figures is left alone.
    const result = await sql<{ id: string }>`
      UPDATE public.ml_workload_accounting AS a
      SET "costUsd" = s."costUsd", credits = s.credits
      FROM jsonb_to_recordset(${JSON.stringify(unique)}::text::jsonb)
        AS s("cloudJobId" text, "costUsd" double precision, credits double precision)
      WHERE a."cloudJobId" = s."cloudJobId"
        AND (a."costUsd" IS DISTINCT FROM s."costUsd" OR a.credits IS DISTINCT FROM s.credits)
      RETURNING a.id
    `.execute(this.db);
    return result.rows.length;
  }

  /**
   * FL-159: the destination's settled Frameleaf Cloud charges, newest first. Only requests the cloud
   * has settled (a cost on a row with a cloud job id) are listed; nothing about the media is read.
   */
  @GenerateSql({ params: [DummyValue.UUID, 50] })
  getSettlements(destinationId: string, limit: number) {
    return this.db
      .selectFrom('ml_workload_accounting')
      .select(['cloudJobId', 'workload', 'jobName', 'outcome', 'costUsd', 'credits', 'startedAt', 'finishedAt'])
      .where('destinationId', '=', destinationId)
      .where('cloudJobId', 'is not', null)
      .where('costUsd', 'is not', null)
      .orderBy('finishedAt', 'desc')
      .limit(limit)
      .execute();
  }

  /**
   * Successful requests since `since` for one destination, optionally one workload. Bytes
   * and duration are summed so callers can derive a measured throughput, and cost is summed
   * for budget checks.
   */
  async getThroughput(destinationId: string, since: Date, workload?: MlWorkload): Promise<MlThroughputSample> {
    let query = this.db
      .selectFrom('ml_workload_accounting')
      .select((eb) => [
        eb.fn.countAll<number>().as('sampleCount'),
        eb.fn.coalesce(eb.fn.sum<number>('bytesSent'), sql<number>`0`).as('bytesSent'),
        eb.fn.coalesce(eb.fn.sum<number>('durationMs'), sql<number>`0`).as('durationMs'),
        eb.fn.coalesce(eb.fn.sum<number>('costUsd'), sql<number>`0`).as('spentUsd'),
      ])
      .where('destinationId', '=', destinationId)
      .where('outcome', '=', 'success')
      .where('startedAt', '>=', since);
    if (workload) {
      query = query.where('workload', '=', workload);
    }
    const row = await query.executeTakeFirstOrThrow();
    return {
      sampleCount: Number(row.sampleCount),
      bytesSent: Number(row.bytesSent),
      durationMs: Number(row.durationMs),
      spentUsd: Number(row.spentUsd),
    };
  }

  /** Total attributed spend for a destination since `since`, across every outcome. */
  async getSpend(destinationId: string, since: Date): Promise<number> {
    const row = await this.db
      .selectFrom('ml_workload_accounting')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('costUsd'), sql<number>`0`).as('spentUsd'))
      .where('destinationId', '=', destinationId)
      .where('startedAt', '>=', since)
      .executeTakeFirstOrThrow();
    return Number(row.spentUsd);
  }

  /**
   * FL-71: for each job subject (the `jobId` a handler records, usually the asset id), the
   * destination of its most recent accounted request under one of `jobNames`. A destination
   * removed since keeps its kind with no name.
   */
  async getLatestJobDestinations(jobIds: string[], jobNames: string[]): Promise<MlJobDestination[]> {
    if (jobIds.length === 0 || jobNames.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('ml_workload_accounting')
      .leftJoin('ml_destination', 'ml_destination.id', 'ml_workload_accounting.destinationId')
      .distinctOn(['ml_workload_accounting.jobId', 'ml_workload_accounting.jobName'])
      .select([
        'ml_workload_accounting.jobId',
        'ml_workload_accounting.jobName',
        'ml_workload_accounting.destinationKind',
        'ml_destination.name as destinationName',
      ])
      .where('ml_workload_accounting.jobId', 'in', jobIds)
      .where('ml_workload_accounting.jobName', 'in', jobNames)
      .orderBy('ml_workload_accounting.jobId')
      .orderBy('ml_workload_accounting.jobName')
      .orderBy('ml_workload_accounting.startedAt', 'desc')
      .orderBy('ml_workload_accounting.id', 'desc')
      .execute();
    return rows.flatMap(({ jobId, jobName, destinationKind, destinationName }) =>
      jobId && jobName ? [{ jobId, jobName, destinationKind, destinationName }] : [],
    );
  }
}
