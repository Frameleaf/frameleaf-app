import { CallContext, Plugin as ExtismPlugin, newPlugin } from '@extism/extism';
import { Injectable } from '@nestjs/common';
import { Pool, createPool } from 'generic-pool';
import { type Insertable, type Kysely } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { WorkflowParameterSchema } from 'src/utils/workflow-definition.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { PluginMethodSearchDto, PluginSearchDto } from 'src/dtos/plugin.dto.js';
import { LogLevel, WorkflowType } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { PluginMethodTable } from 'src/schema/tables/plugin-method.table.js';
import { PluginTable } from 'src/schema/tables/plugin.table.js';

type PluginMethodRef = { pluginKey: string; methodName: string };
type PluginLoadInput = { key: string; label: string; wasmBytes: Buffer };

export type PluginHostFunction = (callContext: CallContext, input: bigint) => Promise<bigint> | bigint;

export type PluginLoadOptions = {
  runInWorker?: boolean;
  functions?: Record<string, PluginHostFunction>;
  /** Maximum runtime per call before a worker-backed plugin is restarted. */
  timeoutMs?: number;
};

/** Default call timeout for worker-isolated plugins so runaway invocations cannot wedge the pool. */
export const PLUGIN_CALL_TIMEOUT_MS = 30_000;

export type PluginMethodSearchResponse = {
  id: string;
  name: string;
  pluginName: string;
  types: WorkflowType[];
  schema: WorkflowParameterSchema | null;
};

const EXTISM_LOG_LEVEL_MAP = {
  [LogLevel.Verbose]: 'trace',
  [LogLevel.Debug]: 'debug',
  [LogLevel.Log]: 'info',
  [LogLevel.Warn]: 'warn',
  [LogLevel.Error]: 'error',
  [LogLevel.Fatal]: 'error',
} as const;

const mapExtismLogLevel = (level: LogLevel) => EXTISM_LOG_LEVEL_MAP[level] || 'info';

const createPluginConsoleBridge = (logger: LoggingRepository): Console =>
  ({
    trace: (message: string) => logger.verbose(message),
    info: (message: string) => logger.log(message),
    debug: (message: string) => logger.debug(message),
    warn: (message: string) => logger.warn(message),
    error: (message: string) => logger.error(message),
  }) as Console;

@Injectable()
export class PluginRepository {
  private readonly pluginMap = new Map<string, { label: string; pool: Pool<ExtismPlugin> }>();

  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PluginRepository.name);
  }

  @GenerateSql()
  getForLoad() {
    return this.db
      .selectFrom('plugin')
      .select((eb) => [
        'plugin.id',
        'plugin.name',
        'plugin.version',
        'plugin.wasmBytes',
        jsonArrayFrom(
          eb
            .selectFrom('plugin_method')
            .whereRef('plugin_method.pluginId', '=', 'plugin.id')
            .select(['plugin_method.name', 'plugin_method.hostFunctions']),
        ).as('methods'),
      ])
      .where('enabled', '=', true)
      .execute();
  }

  private basePluginQuery() {
    return this.db.selectFrom('plugin').select((eb) => [
      'plugin.id',
      'plugin.name',
      'plugin.title',
      'plugin.description',
      'plugin.author',
      'plugin.version',
      'plugin.createdAt',
      'plugin.updatedAt',
      'plugin.templates',
      jsonArrayFrom(
        eb
          .selectFrom('plugin_method')
          .select([...columns.pluginMethod, 'plugin.name as pluginName'])
          .whereRef('plugin_method.pluginId', '=', 'plugin.id'),
      ).as('methods'),
    ]);
  }

  @GenerateSql()
  async search(dto: PluginSearchDto = {}) {
    return this.basePluginQuery()
      .$if(!!dto.id, (qb) => qb.where('plugin.id', '=', dto.id!))
      .$if(dto.enabled !== undefined, (qb) => qb.where('plugin.enabled', '=', dto.enabled!))
      .$if(!!dto.name, (qb) => qb.where('plugin.name', '=', dto.name!))
      .$if(!!dto.title, (qb) => qb.where('plugin.title', '=', dto.title!))
      .$if(!!dto.description, (qb) => qb.where('plugin.description', '=', dto.description!))
      .$if(!!dto.version, (qb) => qb.where('plugin.version', '=', dto.version!))
      .orderBy('plugin.name')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  async getByHash(hash: Buffer) {
    return this.basePluginQuery().where('plugin.sha256hash', '=', hash).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  async getByName(name: string) {
    return this.basePluginQuery().where('plugin.name', '=', name).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async get(id: string) {
    return this.basePluginQuery().where('plugin.id', '=', id).executeTakeFirst();
  }

  /** Returns methods belonging to enabled plugins for workflow validation. */
  @GenerateSql()
  getForValidation(): Promise<PluginMethodSearchResponse[]> {
    return this.db
      .selectFrom('plugin_method')
      .innerJoin('plugin', 'plugin_method.pluginId', 'plugin.id')
      .select([
        'plugin_method.id',
        'plugin_method.name',
        'plugin.name as pluginName',
        'plugin_method.types',
        'plugin_method.schema',
      ])
      .where('plugin.enabled', '=', true)
      .$castTo<PluginMethodSearchResponse>()
      .execute();
  }

  @GenerateSql()
  async searchMethods(dto: PluginMethodSearchDto = {}) {
    return this.db
      .selectFrom('plugin_method')
      .innerJoin('plugin', 'plugin.id', 'plugin_method.pluginId')
      .select(['plugin.name as pluginName', 'plugin_method.pluginId', 'plugin_method.id', ...columns.pluginMethod])
      .$if(!!dto.id, (qb) => qb.where('plugin_method.id', '=', dto.id!))
      .$if(!!dto.name, (qb) => qb.where('plugin_method.name', '=', dto.name!))
      .$if(!!dto.title, (qb) => qb.where('plugin_method.title', '=', dto.title!))
      .$if(!!dto.type, (qb) => qb.where('plugin_method.types', '@>', [dto.type!]))
      .$if(!!dto.description, (qb) => qb.where('plugin_method.description', '=', dto.description!))
      .$if(!!dto.pluginVersion, (qb) => qb.where('plugin.version', '=', dto.pluginVersion!))
      .$if(!!dto.pluginName, (qb) => qb.where('plugin.name', '=', dto.pluginName!))
      .where('plugin.enabled', '=', true)
      .orderBy('plugin_method.name')
      .execute();
  }

  async upsert(dto: Insertable<PluginTable>, initialMethods: Omit<Insertable<PluginMethodTable>, 'pluginId'>[]) {
    return this.db.transaction().execute(async (tx) => {
      const plugin = await tx
        .insertInto('plugin')
        .values(dto)
        .onConflict((oc) =>
          oc.columns(['name']).doUpdateSet((eb) => ({
            title: eb.ref('excluded.title'),
            description: eb.ref('excluded.description'),
            author: eb.ref('excluded.author'),
            version: eb.ref('excluded.version'),
            wasmBytes: eb.ref('excluded.wasmBytes'),
            templates: eb.ref('excluded.templates'),
            sha256hash: eb.ref('excluded.sha256hash'),
          })),
        )
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();

      if (initialMethods.length === 0) {
        return { ...plugin, methods: [] };
      }

      await tx
        .deleteFrom('plugin_method')
        .where('plugin_method.pluginId', '=', plugin.id)
        .where(
          'name',
          'not in',
          initialMethods.map((method) => method.name),
        )
        .execute();

      const methods = await tx
        .insertInto('plugin_method')
        .values(initialMethods.map((method) => ({ ...method, pluginId: plugin.id })))
        .onConflict((oc) =>
          oc.columns(['pluginId', 'name']).doUpdateSet(({ ref }) => ({
            pluginId: ref('excluded.pluginId'),
            name: ref('excluded.name'),
            title: ref('excluded.title'),
            description: ref('excluded.description'),
            types: ref('excluded.types'),
            hostFunctions: ref('excluded.hostFunctions'),
            allowedHosts: ref('excluded.allowedHosts'),
            uiHints: ref('excluded.uiHints'),
            schema: ref('excluded.schema'),
          })),
        )
        .returningAll()
        .execute();

      return { ...plugin, methods };
    });
  }

  async load({ key, label, wasmBytes }: PluginLoadInput, { runInWorker, functions, timeoutMs }: PluginLoadOptions) {
    const wasmView = new Uint8Array(wasmBytes.buffer, wasmBytes.byteOffset, wasmBytes.byteLength);
    const pluginLogger = LoggingRepository.create(`Plugin:${label}`);
    const initialized = Promise.withResolvers<void>();

    const pool = createPool<ExtismPlugin>(
      {
        create: async () => {
          try {
            const instance = await newPlugin(
              { wasm: [{ data: wasmView }] },
              {
                useWasi: true,
                allowedPaths: {},
                runInWorker,
                ...(runInWorker && { timeoutMs: timeoutMs ?? PLUGIN_CALL_TIMEOUT_MS }),
                functions: {
                  'extism:host/user': functions ?? {},
                },
                logger: createPluginConsoleBridge(pluginLogger),
                logLevel: mapExtismLogLevel(pluginLogger.getLogLevel()),
                enableWasiOutput: true,
              },
            );
            initialized.resolve();
            return instance;
          } catch (error) {
            initialized.reject(error);
            throw error;
          }
        },
        destroy: (instance) => instance.close(),
      },
      { min: 1, max: 5 },
    );

    try {
      await initialized.promise;
      this.pluginMap.set(key, { pool, label });
    } catch (error: any) {
      await pool.drain().catch(() => {});
      await pool.clear().catch(() => {});
      throw new Error(`Unable to instantiate plugin: ${key}`, { cause: error });
    }
  }

  async callMethod<T>({ pluginKey, methodName }: PluginMethodRef, input: unknown, context?: unknown) {
    const entry = this.pluginMap.get(pluginKey);
    if (!entry) {
      throw new Error(`No loaded plugin found for ${pluginKey}`);
    }

    const { pool, label } = entry;

    try {
      const instance = await pool.acquire();
      try {
        const output = await instance.call(methodName, JSON.stringify(input), context);
        return (output ? output.json() : output) as T;
      } finally {
        await pool.release(instance);
      }
    } catch (error: any) {
      throw new Error(`Plugin method call failed: ${label}#${methodName}`, { cause: error });
    }
  }
}
