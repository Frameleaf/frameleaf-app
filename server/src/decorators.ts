import { BeforeUpdateTrigger, Column, ColumnOptions, TriggerFunction } from '@frameleaf/sql-tools';
import { SetMetadata, applyDecorators } from '@nestjs/common';
import { ApiOperation, ApiOperationOptions, ApiTags } from '@nestjs/swagger';
import { ApiCustomExtension, ApiTag, FrameleafWorker, JobName, MetadataKey, QueueName } from 'src/enum.js';
import { EmitEvent } from 'src/repositories/event.repository.js';
import { timeline_change_log, updated_at } from 'src/schema/functions.js';

type UuidColumnOptions = Omit<ColumnOptions, 'type' | 'default' | 'nullable'>;

/** PostgreSQL 19 native UUIDv7 column default helper. */
const nativeUuidV7Column = (options: UuidColumnOptions = {}) =>
  Column({ ...options, type: 'uuid', nullable: false, default: () => 'uuidv7()' });

export const UpdateIdColumn = (options: UuidColumnOptions = {}) => nativeUuidV7Column(options);

export const CreateIdColumn = (options: UuidColumnOptions = {}) => nativeUuidV7Column(options);

export const PrimaryGeneratedUuidV7Column = () => nativeUuidV7Column({ primary: true });

export const UpdatedAtTrigger = (name: string) => BeforeUpdateTrigger({ name, scope: 'row', function: updated_at });

/**
 * FL-1817: attaches a statement-level audit trigger to timeline-read tables so cached summaries
 * invalidate whenever a committing transaction mutates an underlying table.
 */
export const TimelineChangeTrigger = (name: string) =>
  TriggerFunction({
    name,
    timing: 'after',
    actions: ['insert', 'update', 'delete'],
    scope: 'statement',
    function: timeline_change_log,
  });

/**
 * PostgreSQL wire protocol encodes bind parameter count as a 16-bit integer (max 65,535).
 * Leaving headroom for auxiliary filter predicates keeps batched queries safely below the cap.
 */
export const DATABASE_PARAMETER_CHUNK_SIZE = 65_500;

function splitArray<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    batches.push(items.slice(offset, offset + size));
  }
  return batches;
}

function splitSet<T>(items: Set<T>, size: number): Set<T>[] {
  const batches: Set<T>[] = [];
  let batch: Set<T> | undefined;
  for (const item of items) {
    if (!batch || batch.size >= size) {
      batch = new Set<T>();
      batches.push(batch);
    }
    batch.add(item);
  }
  return batches;
}

function splitCollection<T>(collection: T[] | Set<T>, size: number): Array<T[] | Set<T>> {
  return collection instanceof Set ? splitSet(collection, size) : splitArray(collection, size);
}

export type ChunkedOptions = {
  paramIndex?: number;
  chunkSize?: number;
  mergeFn?: (results: any) => any;
};

/**
 * Splits a large array or Set argument into bounded slices, dispatches each slice concurrently,
 * and merges settled results in input order. Small inputs bypass wrapping synchronously.
 */
export function Chunked(options: ChunkedOptions = {}): MethodDecorator {
  const paramIndex = options.paramIndex ?? 0;
  const maxChunk = options.chunkSize || DATABASE_PARAMETER_CHUNK_SIZE;
  const { mergeFn } = options;

  return (_target: object, _propertyKey: string | symbol, descriptor: PropertyDescriptor) => {
    const wrapped = descriptor.value as (...args: unknown[]) => unknown;
    descriptor.value = function (...args: unknown[]) {
      const targetArg = args[paramIndex];
      const withinLimit =
        (Array.isArray(targetArg) && targetArg.length <= maxChunk) ||
        (targetArg instanceof Set && targetArg.size <= maxChunk);

      if (withinLimit) {
        // eslint-disable-next-line unicorn/no-this-outside-of-class
        return Reflect.apply(wrapped, this, args);
      }

      const leading = args.slice(0, paramIndex);
      const trailing = args.slice(paramIndex + 1);
      const pending: unknown[] = [];

      try {
        for (const slice of splitCollection(targetArg as unknown[] | Set<unknown>, maxChunk)) {
          // eslint-disable-next-line unicorn/no-this-outside-of-class
          pending.push(Reflect.apply(wrapped, this, [...leading, slice, ...trailing]));
        }
      } catch (error) {
        // Observe already-started chunk promises so rejections are never left unhandled.
        void Promise.allSettled(pending);
        throw error;
      }

      return Promise.all(pending).then((settled) => (mergeFn ? mergeFn(settled) : settled));
    };
  };
}

export function ChunkedArray(options?: { paramIndex?: number; chunkSize?: number }): MethodDecorator {
  return Chunked({
    ...options,
    mergeFn: (chunks: unknown[][]) => chunks.flat(),
  });
}

export function ChunkedSet(options?: { paramIndex?: number; chunkSize?: number }): MethodDecorator {
  return Chunked({
    ...options,
    mergeFn: (sets: Set<unknown>[]) => {
      const merged = new Set<unknown>();
      for (const subset of sets) {
        for (const entry of subset) {
          merged.add(entry);
        }
      }
      return merged;
    },
  });
}

const NIL_UUID = '00000000-0000-4000-a000-000000000000';
const ALT_UUID = '00000000-0000-4000-a000-000000000001';

export const DummyValue = {
  UUID: NIL_UUID,
  UUID_1: ALT_UUID,
  UUID_SET: new Set([NIL_UUID]),
  PAGINATION: { take: 10, skip: 0 },
  EMAIL: 'user@example.com',
  STRING: 'abcdefghi',
  NUMBER: 50,
  BUFFER: Buffer.from('abcdefghi'),
  DATE: new Date(),
  TIME_BUCKET: '2024-01-01T00:00:00.000Z',
  BOOLEAN: true,
  VECTOR: JSON.stringify(Array.from({ length: 512 }, () => 0)),
};

export const GENERATE_SQL_KEY = 'generate-sql-key';

export interface GenerateSqlQueries {
  name?: string;
  params: unknown[];
  stream?: boolean;
}

/** Marks repository methods whose compiled SQL is tracked by the query snapshot generator. */
export const GenerateSql = (...queries: GenerateSqlQueries[]) => SetMetadata(GENERATE_SQL_KEY, queries);

export type EventConfig = {
  name: EmitEvent;
  /** Also subscribe to Socket.IO server lifecycle events. */
  server?: boolean;
  /** Lower values run earlier (default 0). */
  priority?: number;
  /** Restrict handler registration to specific worker processes (default all). */
  workers?: FrameleafWorker[];
};

export const OnEvent = (config: EventConfig) => SetMetadata(MetadataKey.EventConfig, config);

export type JobConfig = {
  name: JobName;
  queue: QueueName;
};

export const OnJob = (config: JobConfig) => SetMetadata(MetadataKey.JobConfig, config);

enum ApiState {
  Stable = 'Stable',
  Alpha = 'Alpha',
  Beta = 'Beta',
  Internal = 'Internal',
  Deprecated = 'Deprecated',
}

type HistoryEntry = {
  version: string;
  state: ApiState | 'Added' | 'Updated';
  description?: string;
  replacementId?: string;
};

type DeprecatedOptions = {
  /** Replacement operationId when deprecating an endpoint. */
  replacementId?: string;
};

type ApiHistoryExtensions = {
  [ApiCustomExtension.State]?: ApiState;
  [ApiCustomExtension.History]?: HistoryEntry[];
};

export class HistoryBuilder {
  private deprecatedFlag = false;
  private readonly entries: HistoryEntry[] = [];

  static v3() {
    return new HistoryBuilder().added('v3.0.0');
  }

  added(version: string, description?: string) {
    return this.record({ version, state: 'Added', description });
  }

  updated(version: string, description: string) {
    return this.record({ version, state: 'Updated', description });
  }

  alpha(version: string) {
    return this.record({ version, state: ApiState.Alpha });
  }

  beta(version: string) {
    return this.record({ version, state: ApiState.Beta });
  }

  internal(version: string) {
    return this.record({ version, state: ApiState.Internal });
  }

  stable(version: string) {
    return this.record({ version, state: ApiState.Stable });
  }

  deprecated(version: string, options?: DeprecatedOptions) {
    this.deprecatedFlag = true;
    return this.record({ version, state: ApiState.Deprecated, replacementId: options?.replacementId });
  }

  isDeprecated(): boolean {
    return this.deprecatedFlag;
  }

  getExtensions(): ApiHistoryExtensions {
    const extensions: ApiHistoryExtensions = {};
    if (this.entries.length > 0) {
      extensions[ApiCustomExtension.History] = this.entries;
    }
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const state = this.entries[index].state;
      if (state !== 'Added' && state !== 'Updated') {
        extensions[ApiCustomExtension.State] = state;
        break;
      }
    }
    return extensions;
  }

  private record(entry: HistoryEntry) {
    if (!entry.version.startsWith('v')) {
      throw new Error(`Version string must start with 'v': received '${JSON.stringify(entry)}'`);
    }
    this.entries.push(entry);
    return this;
  }
}

type EndpointOptions = ApiOperationOptions & { history?: HistoryBuilder };

export const Endpoint = ({ history, ...operation }: EndpointOptions) => {
  const applied: MethodDecorator[] = [];
  const extensions = history?.getExtensions() ?? {};

  if (!extensions[ApiCustomExtension.History]) {
    console.log(`Missing history for endpoint: ${operation.summary}`);
  }

  if (history?.isDeprecated()) {
    operation.deprecated = true;
    applied.push(ApiTags(ApiTag.Deprecated));
  }

  applied.push(ApiOperation({ ...operation, ...extensions }));
  return applyDecorators(...applied);
};

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const extraModels: Function[] = [];

export const ExtraModel = (): ClassDecorator => {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  return (model: Function) => {
    extraModels.push(model);
  };
};
