import { Graph, depthFirstSearch, hasCycle } from 'graph-data-structure';
import { BaseContext } from './context.js';
import {
  asRenameKey,
  getColumnType,
  isDefaultEqual,
  normalizeIndexSql,
  sequenceDiff,
  transformSchemaItem,
} from './sql-format.js';
import {
  ConstraintType,
  Reason,
  type Comparer,
  type DatabaseCheckConstraint,
  type DatabaseColumn,
  type DatabaseConstraint,
  type DatabaseEnum,
  type DatabaseExtension,
  type DatabaseForeignKeyConstraint,
  type DatabaseFunction,
  type DatabaseIndex,
  type DatabaseOverride,
  type DatabaseParameter,
  type DatabasePrimaryKeyConstraint,
  type DatabaseSchema,
  type DatabaseTable,
  type DatabaseTrigger,
  type DatabaseUniqueConstraint,
  type IgnoreOptions,
  type SchemaDiff,
  type SchemaDiffOptions,
  type SchemaDiffResult,
  type SchemaDiffToSqlOptions,
  type SchemaItem,
} from './types.js';

// ---------------------------------------------------------------------------
// Generic comparison helpers
// ---------------------------------------------------------------------------

export const haveEqualColumns = (sourceColumns?: string[], targetColumns?: string[]): boolean => {
  const src = sourceColumns ?? [];
  const tgt = targetColumns ?? [];
  if (src.length !== tgt.length) return false;
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== tgt[i]) return false;
  }
  return true;
};

export const haveEqualOverrides = <T extends { override?: DatabaseOverride }>(source: T, target: T): boolean => {
  if (!source.override || !target.override) return false;
  return (
    source.override.value.name === target.override.value.name &&
    source.override.value.sql === target.override.value.sql
  );
};

const isIgnored = (source: unknown, target: unknown, options: IgnoreOptions): boolean => {
  if (typeof options === 'boolean') return !options;
  return Boolean((options.ignoreExtra && !source) || (options.ignoreMissing && !target));
};

const isSynchronizeDisabled = (
  source?: { synchronize: boolean },
  target?: { synchronize: boolean },
): boolean => source?.synchronize === false || target?.synchronize === false;

export const compare = <T extends { name: string; synchronize: boolean; override?: DatabaseOverride }>(
  sources: T[],
  targets: T[],
  options: IgnoreOptions | undefined,
  comparer: Comparer<T>,
): SchemaDiff[] => {
  const effectiveOptions: IgnoreOptions = options ?? {};
  const sourceMap = Object.fromEntries(sources.map((entry) => [entry.name, entry]));
  const targetMap = Object.fromEntries(targets.map((entry) => [entry.name, entry]));
  const diffs: SchemaDiff[] = [];

  const allKeys = new Set([...Object.keys(sourceMap), ...Object.keys(targetMap)]);
  const missingKeys = new Set<string>();
  const extraKeys = new Set<string>();

  for (const key of allKeys) {
    const source = sourceMap[key];
    const target = targetMap[key];
    if (isIgnored(source, target, effectiveOptions)) continue;
    if (isSynchronizeDisabled(source, target)) continue;

    if (source && !target) {
      missingKeys.add(key);
      continue;
    }
    if (!source && target) {
      extraKeys.add(key);
      continue;
    }
    if (haveEqualOverrides(source, target)) continue;
    diffs.push(...comparer.onCompare(source, target));
  }

  if (comparer.getRenameKey && comparer.onRename) {
    const renameCandidates = new Map<string, string>();
    for (const sourceKey of missingKeys) {
      renameCandidates.set(comparer.getRenameKey(sourceMap[sourceKey]), sourceKey);
    }
    for (const targetKey of extraKeys) {
      const target = targetMap[targetKey];
      const matchedSourceKey = renameCandidates.get(comparer.getRenameKey(target));
      if (!matchedSourceKey) continue;
      diffs.push(...comparer.onRename(sourceMap[matchedSourceKey], target));
      missingKeys.delete(matchedSourceKey);
      extraKeys.delete(targetKey);
    }
  }

  for (const key of missingKeys) diffs.push(...comparer.onMissing(sourceMap[key]));
  for (const key of extraKeys) diffs.push(...comparer.onExtra(targetMap[key]));
  return diffs;
};

// ---------------------------------------------------------------------------
// Object comparers
// ---------------------------------------------------------------------------

const compareEnums = (): Comparer<DatabaseEnum> => ({
  onMissing: (source) => [{ type: 'EnumCreate', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'EnumDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) => {
    if (source.values.toString() !== target.values.toString()) {
      const reason = `enum values has changed (${source.values} vs ${target.values})`;
      return [
        { type: 'EnumDrop', object: target, reason },
        { type: 'EnumCreate', object: source, reason },
      ];
    }
    return [];
  },
});

const compareExtensions = (): Comparer<DatabaseExtension> => ({
  onMissing: (source) => [{ type: 'ExtensionCreate', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'ExtensionDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: () => [],
});

const compareFunctions = (): Comparer<DatabaseFunction> => ({
  onMissing: (source) => [{ type: 'FunctionCreate', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'FunctionDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) =>
    source.expression !== target.expression
      ? [
          {
            type: 'FunctionCreate',
            object: source,
            reason: `function expression has changed (${source.expression} vs ${target.expression})`,
          },
        ]
      : [],
});

const compareOverrides = (): Comparer<DatabaseOverride> => ({
  onMissing: (source) => [{ type: 'OverrideCreate', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'OverrideDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) =>
    source.value.name !== target.value.name || source.value.sql !== target.value.sql
      ? [
          {
            type: 'OverrideUpdate',
            object: source,
            reason: `value is different (${JSON.stringify(source.value)} vs ${JSON.stringify(target.value)})`,
          },
        ]
      : [],
});

const compareParameters = (): Comparer<DatabaseParameter> => ({
  onMissing: (source) => [{ type: 'ParameterSet', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'ParameterReset', object: target, reason: Reason.MissingInSource }],
  onCompare: () => [],
});

const dropAndRecreateColumn = (source: DatabaseColumn, target: DatabaseColumn, reason: string): SchemaDiff[] => [
  { type: 'ColumnDrop', object: target, reason },
  { type: 'ColumnAdd', object: source, reason },
];

const compareColumns = (): Comparer<DatabaseColumn> => ({
  getRenameKey: (column) =>
    asRenameKey([
      column.tableName,
      column.type,
      column.nullable,
      column.default,
      column.storage,
      column.primary,
      column.isArray,
      column.length,
      column.identity,
      column.enumName,
      column.numericPrecision,
      column.numericScale,
    ]),
  onRename: (source, target) => [{ type: 'ColumnRename', object: { old: target, new: source }, reason: Reason.Rename }],
  onMissing: (source) => [{ type: 'ColumnAdd', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'ColumnDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) => {
    if (
      Boolean(source.identity) !== Boolean(target.identity) ||
      (source.identity && (source.identityMode ?? 'always') !== (target.identityMode ?? 'always'))
    ) {
      return dropAndRecreateColumn(source, target, 'identity generation changed');
    }

    const sourceType = getColumnType(source);
    const targetType = getColumnType(target);
    if (sourceType !== targetType) {
      return dropAndRecreateColumn(source, target, `column type is different (${sourceType} vs ${targetType})`);
    }

    const diffs: SchemaDiff[] = [];
    if (source.nullable !== target.nullable) {
      diffs.push({
        type: 'ColumnAlter',
        object: { old: target, new: source, changes: { nullable: source.nullable } },
        reason: `nullable is different (${source.nullable} vs ${target.nullable})`,
      });
    }
    if (!isDefaultEqual(source, target)) {
      diffs.push({
        type: 'ColumnAlter',
        object: { old: target, new: source, changes: { default: source.default ?? 'NULL' } },
        reason: `default is different (${source.default ?? 'null'} vs ${target.default})`,
      });
    }
    if (source.comment !== target.comment) {
      diffs.push({
        type: 'ColumnAlter',
        object: { old: target, new: source, changes: { comment: String(source.comment) } },
        reason: `comment is different (${source.comment} vs ${target.comment})`,
      });
    }
    return diffs;
  },
});

const dropAndRecreateConstraint = (
  source: DatabaseConstraint,
  target: DatabaseConstraint,
  reason: string,
): SchemaDiff[] => [
  { type: 'ConstraintDrop', object: target, reason },
  { type: 'ConstraintAdd', object: source, reason },
];

const comparePrimaryKeyConstraint = (
  source: DatabasePrimaryKeyConstraint,
  target: DatabasePrimaryKeyConstraint,
): SchemaDiff[] =>
  haveEqualColumns(source.columnNames, target.columnNames)
    ? []
    : dropAndRecreateConstraint(
        source,
        target,
        `Primary key columns are different: (${source.columnNames} vs ${target.columnNames})`,
      );

const compareForeignKeyConstraint = (
  source: DatabaseForeignKeyConstraint,
  target: DatabaseForeignKeyConstraint,
): SchemaDiff[] => {
  const sourceDelete = source.onDelete ?? 'NO ACTION';
  const targetDelete = target.onDelete ?? 'NO ACTION';
  const sourceUpdate = source.onUpdate ?? 'NO ACTION';
  const targetUpdate = target.onUpdate ?? 'NO ACTION';

  let reason = '';
  if (!haveEqualColumns(source.columnNames, target.columnNames)) {
    reason = `columns are different (${source.columnNames} vs ${target.columnNames})`;
  } else if (!haveEqualColumns(source.referenceColumnNames, target.referenceColumnNames)) {
    reason = `reference columns are different (${source.referenceColumnNames} vs ${target.referenceColumnNames})`;
  } else if (source.referenceTableName !== target.referenceTableName) {
    reason = `reference table is different (${source.referenceTableName} vs ${target.referenceTableName})`;
  } else if (sourceDelete !== targetDelete) {
    reason = `ON DELETE action is different (${sourceDelete} vs ${targetDelete})`;
  } else if (sourceUpdate !== targetUpdate) {
    reason = `ON UPDATE action is different (${sourceUpdate} vs ${targetUpdate})`;
  }

  return reason ? dropAndRecreateConstraint(source, target, reason) : [];
};

const compareUniqueConstraint = (
  source: DatabaseUniqueConstraint,
  target: DatabaseUniqueConstraint,
): SchemaDiff[] =>
  haveEqualColumns(source.columnNames, target.columnNames)
    ? []
    : dropAndRecreateConstraint(source, target, `columns are different (${source.columnNames} vs ${target.columnNames})`);

const compareCheckConstraint = (source: DatabaseCheckConstraint, target: DatabaseCheckConstraint): SchemaDiff[] =>
  normalizeIndexSql(source.expression) !== normalizeIndexSql(target.expression)
    ? dropAndRecreateConstraint(source, target, 'check expression changed')
    : [];

const compareConstraints = (): Comparer<DatabaseConstraint> => ({
  getRenameKey: (constraint) => {
    switch (constraint.type) {
      case ConstraintType.PRIMARY_KEY:
      case ConstraintType.UNIQUE:
        return asRenameKey([constraint.type, constraint.tableName, ...constraint.columnNames.toSorted()]);
      case ConstraintType.FOREIGN_KEY:
        return asRenameKey([
          constraint.type,
          constraint.tableName,
          ...constraint.columnNames.toSorted(),
          constraint.referenceTableName,
          ...constraint.referenceColumnNames.toSorted(),
        ]);
      case ConstraintType.CHECK:
        return asRenameKey([constraint.type, constraint.tableName, constraint.expression.replaceAll(/[()]/g, '')]);
    }
  },
  onRename: (source, target) => [
    { type: 'ConstraintRename', object: { old: target, new: source }, reason: Reason.Rename },
  ],
  onMissing: (source) => [{ type: 'ConstraintAdd', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'ConstraintDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) => {
    if (
      source.definition !== undefined &&
      normalizeIndexSql(source.definition) !== normalizeIndexSql(target.definition)
    ) {
      return dropAndRecreateConstraint(source, target, 'constraint definition changed');
    }
    if (source.type !== target.type) {
      return dropAndRecreateConstraint(source, target, `constraint type changed (${source.type} vs ${target.type})`);
    }
    switch (source.type) {
      case ConstraintType.PRIMARY_KEY:
        return comparePrimaryKeyConstraint(source, target as DatabasePrimaryKeyConstraint);
      case ConstraintType.FOREIGN_KEY:
        return compareForeignKeyConstraint(source, target as DatabaseForeignKeyConstraint);
      case ConstraintType.UNIQUE:
        return compareUniqueConstraint(source, target as DatabaseUniqueConstraint);
      case ConstraintType.CHECK:
        return compareCheckConstraint(source, target as DatabaseCheckConstraint);
    }
  },
});

const compareIndexes = (): Comparer<DatabaseIndex> => ({
  getRenameKey: (index) => {
    if (index.override) return index.override.value.sql.replace(index.name, 'INDEX_NAME');
    return asRenameKey([index.tableName, ...(index.columnNames ?? []), index.unique]);
  },
  onRename: (source, target) => [{ type: 'IndexRename', object: { old: target, new: source }, reason: Reason.Rename }],
  onMissing: (source) => [{ type: 'IndexCreate', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'IndexDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) => {
    if (
      source.definition !== undefined &&
      normalizeIndexSql(source.definition) !== normalizeIndexSql(target.definition)
    ) {
      return [
        { type: 'IndexDrop', object: target, reason: 'index definition changed' },
        { type: 'IndexCreate', object: source, reason: 'index definition changed' },
      ];
    }

    const sourceUsing = source.using ?? 'btree';
    const targetUsing = target.using ?? 'btree';
    let reason = '';
    if (!haveEqualColumns(source.columnNames, target.columnNames)) {
      reason = `columns are different (${source.columnNames} vs ${target.columnNames})`;
    } else if (source.unique !== target.unique) {
      reason = `uniqueness is different (${source.unique} vs ${target.unique})`;
    } else if (sourceUsing !== targetUsing) {
      reason = `using method is different (${source.using} vs ${target.using})`;
    } else if (normalizeIndexSql(source.where) !== normalizeIndexSql(target.where)) {
      reason = `where clause is different (${source.where} vs ${target.where})`;
    } else if (normalizeIndexSql(source.expression) !== normalizeIndexSql(target.expression)) {
      reason = `expression is different (${source.expression} vs ${target.expression})`;
    }

    return reason
      ? [
          { type: 'IndexDrop', object: target, reason },
          { type: 'IndexCreate', object: source, reason },
        ]
      : [];
  },
});

const compareTriggers = (): Comparer<DatabaseTrigger> => ({
  onMissing: (source) => [{ type: 'TriggerCreate', object: source, reason: Reason.MissingInTarget }],
  onExtra: (target) => [{ type: 'TriggerDrop', object: target, reason: Reason.MissingInSource }],
  onCompare: (source, target) => {
    if (source.definition !== undefined && source.definition !== target.definition) {
      return [
        { type: 'TriggerDrop', object: target, reason: 'trigger definition changed' },
        { type: 'TriggerCreate', object: source, reason: 'trigger definition changed' },
      ];
    }

    let reason = '';
    if (source.functionName !== target.functionName) {
      reason = `function is different (${source.functionName} vs ${target.functionName})`;
    } else if (source.actions.join(' OR ') !== target.actions.join(' OR ')) {
      reason = `action is different (${source.actions} vs ${target.actions})`;
    } else if (source.timing !== target.timing) {
      reason = `timing method is different (${source.timing} vs ${target.timing})`;
    } else if (source.scope !== target.scope) {
      reason = `scope is different (${source.scope} vs ${target.scope})`;
    } else if (source.referencingNewTableAs !== target.referencingNewTableAs) {
      reason = `new table reference is different (${source.referencingNewTableAs} vs ${target.referencingNewTableAs})`;
    } else if (source.referencingOldTableAs !== target.referencingOldTableAs) {
      reason = `old table reference is different (${source.referencingOldTableAs} vs ${target.referencingOldTableAs})`;
    }

    return reason ? [{ type: 'TriggerCreate', object: source, reason }] : [];
  },
});

const deferredForeignKeys = (table: DatabaseTable): DatabaseForeignKeyConstraint[] =>
  table.constraints.filter(
    (constraint): constraint is DatabaseForeignKeyConstraint =>
      constraint.type === ConstraintType.FOREIGN_KEY && Boolean(constraint.deferred),
  );

const compareTables = (options: SchemaDiffOptions): Comparer<DatabaseTable> => ({
  onMissing: (source) =>
    (
      [
        { type: 'TableCreate', object: source },
        ...source.indexes.map((object): SchemaItem => ({ type: 'IndexCreate', object })),
        ...source.triggers.map((object): SchemaItem => ({ type: 'TriggerCreate', object })),
        ...deferredForeignKeys(source).map((object): SchemaItem => ({ type: 'ConstraintAdd', object })),
      ] as SchemaItem[]
    ).map((item) => ({ ...item, reason: Reason.MissingInTarget })),
  onExtra: (target) =>
    (
      [
        { type: 'TableDrop', object: target },
        ...target.triggers.map((object): SchemaItem => ({ type: 'TriggerDrop', object })),
        ...deferredForeignKeys(target).map((object): SchemaItem => ({ type: 'ConstraintDrop', object })),
      ] as SchemaItem[]
    ).map((item) => ({ ...item, reason: Reason.MissingInSource })),
  onCompare: (source, target) => [
    ...compare(source.columns, target.columns, options.columns, compareColumns()),
    ...compare(source.indexes, target.indexes, options.indexes, compareIndexes()),
    ...compare(source.constraints, target.constraints, options.constraints, compareConstraints()),
    ...compare(source.triggers, target.triggers, options.triggers, compareTriggers()),
  ],
});

// ---------------------------------------------------------------------------
// Topological dependency ordering
// ---------------------------------------------------------------------------

export const getSchemaItemId = (item: SchemaItem): string => {
  switch (item.type) {
    case 'SequenceCreate':
    case 'SequenceAlter':
    case 'SequenceDrop':
    case 'SequenceOwnership':
    case 'ExtensionCreate':
    case 'ExtensionDrop':
    case 'FunctionCreate':
    case 'FunctionDrop':
    case 'EnumCreate':
    case 'EnumDrop':
    case 'ParameterSet':
    case 'ParameterReset':
    case 'OverrideCreate':
    case 'OverrideUpdate':
    case 'OverrideDrop':
    case 'TableCreate':
    case 'TableDrop':
      return `${item.type}:${item.object.name}`;
    case 'ColumnAdd':
    case 'ColumnDrop':
    case 'ConstraintAdd':
    case 'ConstraintDrop':
    case 'IndexCreate':
    case 'IndexDrop':
    case 'TriggerCreate':
    case 'TriggerDrop':
      return `${item.type}:${item.object.tableName}.${item.object.name}`;
    case 'ColumnAlter':
    case 'ColumnRename':
    case 'ConstraintRename':
    case 'IndexRename':
      return `${item.type}:${item.object.old.tableName}.${item.object.old.name}`;
  }
};

const getSchemaItemDependencies = (ctx: BaseContext, item: SchemaItem, allItems: SchemaItem[]): Array<string | undefined> => {
  switch (item.type) {
    case 'TriggerCreate':
      return [
        `TriggerDrop:${item.object.tableName}.${item.object.name}`,
        `TableCreate:${item.object.tableName}`,
        `FunctionCreate:${item.object.functionName}`,
      ];
    case 'FunctionCreate':
      return [`FunctionDrop:${item.object.name}`];
    case 'FunctionDrop':
      return allItems
        .filter((entry): entry is Extract<SchemaItem, { type: 'TriggerDrop' }> => entry.type === 'TriggerDrop')
        .filter((entry) => entry.object.functionName === item.object.name)
        .map((entry) => `TriggerDrop:${entry.object.tableName}.${entry.object.name}`);
    case 'TableCreate':
      return [
        ...item.object.constraints
          .filter(
            (c): c is DatabaseForeignKeyConstraint => c.type === ConstraintType.FOREIGN_KEY && !c.deferred,
          )
          .map((c) => `TableCreate:${c.referenceTableName}`),
        ...item.object.columns.map((c) => (c.enumName ? `EnumCreate:${c.enumName}` : undefined)),
      ];
    case 'TableDrop': {
      const constraintDrops = allItems
        .filter((entry): entry is Extract<SchemaItem, { type: 'ConstraintDrop' }> => entry.type === 'ConstraintDrop')
        .map((entry) => entry.object);

      return [
        ...(item.object.name === ctx.overrideTableName
          ? allItems
              .filter((entry): entry is Extract<SchemaItem, { type: 'OverrideDrop' }> => entry.type === 'OverrideDrop')
              .map((entry) => `OverrideDrop:${entry.object.name}`)
          : []),
        ...constraintDrops
          .filter((c) => c.type === ConstraintType.FOREIGN_KEY)
          .map((c) => `ConstraintDrop:${c.tableName}.${c.name}`),
        ...allItems
          .filter((entry): entry is Extract<SchemaItem, { type: 'TableDrop' }> => entry.type === 'TableDrop')
          .filter((entry) =>
            entry.object.constraints.some(
              (c) =>
                c.type === ConstraintType.FOREIGN_KEY &&
                c.referenceTableName === item.object.name &&
                !c.deferred,
            ),
          )
          .map((entry) => `TableDrop:${entry.object.name}`),
        ...constraintDrops
          .filter(
            (c): c is DatabaseForeignKeyConstraint =>
              c.type === ConstraintType.FOREIGN_KEY && c.referenceTableName === item.object.name,
          )
          .map((c) => `ConstraintDrop:${c.referenceTableName}.${c.name}`),
      ];
    }
    case 'ColumnAdd':
      return [`ColumnDrop:${item.object.tableName}.${item.object.name}`];
    case 'ColumnDrop':
      return [`TableCreate:${item.object.tableName}`];
    case 'ColumnAlter':
      return [`TableCreate:${item.object.new.tableName}`];
    case 'EnumCreate':
      return [`EnumDrop:${item.object.name}`];
    case 'EnumDrop':
      return allItems
        .filter((entry): entry is Extract<SchemaItem, { type: 'TableDrop' }> => entry.type === 'TableDrop')
        .filter((entry) => entry.object.columns.some((c) => c.enumName === item.object.name))
        .map((entry) => `TableDrop:${entry.object.name}`);
    case 'ConstraintAdd':
      return [
        `ConstraintDrop:${item.object.tableName}.${item.object.name}`,
        `TableCreate:${item.object.tableName}`,
        item.object.type === ConstraintType.FOREIGN_KEY ? `TableCreate:${item.object.referenceTableName}` : undefined,
      ];
    case 'IndexCreate':
      return [
        `IndexDrop:${item.object.tableName}.${item.object.name}`,
        `TableCreate:${item.object.tableName}`,
        ...(item.object.columnNames ?? []).map((col) => `ColumnAdd:${item.object.tableName}.${col}`),
      ];
    case 'IndexRename':
      return [`TableCreate:${item.object.old.tableName}`, `TableCreate:${item.object.new.tableName}`];
    case 'OverrideCreate':
    case 'OverrideUpdate':
      return [`TableCreate:${ctx.overrideTableName}`];
    default:
      return [];
  }
};

export type NodeOptions<T> = {
  getId: (item: T) => string;
  getChildrenIds: (item: T) => Array<string | undefined>;
};

export const topologicalSort = <T>(items: T[], { getId, getChildrenIds }: NodeOptions<T>): T[] => {
  const graph = new Graph();
  const itemMap = new Map<string, T>();

  for (const item of items) {
    const id = getId(item);
    graph.addNode(id);
    itemMap.set(id, item);
  }
  for (const item of items) {
    const id = getId(item);
    for (const childId of getChildrenIds(item)) {
      if (childId && itemMap.has(childId)) {
        graph.addEdge(id, childId);
      }
    }
  }

  if (hasCycle(graph)) {
    console.log('[Warning] Circular dependency detected in schema diff items');
  }

  return depthFirstSearch(graph)
    .map((id) => itemMap.get(id))
    .filter((entry): entry is T => entry !== undefined);
};

// ---------------------------------------------------------------------------
// Public diff, SQL & human formatting API
// ---------------------------------------------------------------------------

/** Compute the difference between two database schemas. */
export const schemaDiff = (
  source: DatabaseSchema,
  target: DatabaseSchema,
  options: SchemaDiffOptions = {},
): SchemaDiffResult => {
  const ctx = new BaseContext(options);
  const items: SchemaDiff[] = [
    ...compare(source.parameters, target.parameters, options.parameters, compareParameters()),
    ...compare(source.extensions, target.extensions, options.extensions, compareExtensions()),
    ...compare(source.functions, target.functions, options.functions, compareFunctions()),
    ...compare(source.enums, target.enums, options.enums, compareEnums()),
    ...compare(source.tables, target.tables, options.tables, compareTables(options)),
    ...compare(source.overrides, target.overrides, options.overrides, compareOverrides()),
  ];

  const droppingOverridesTable = items.some(
    (item) => item.type === 'TableDrop' && item.object.name === ctx.overrideTableName,
  );
  const filtered = droppingOverridesTable
    ? items.filter((item) => item.type !== 'OverrideCreate' && item.type !== 'OverrideUpdate')
    : items;

  const orderedItems = topologicalSort(filtered, {
    getId: getSchemaItemId,
    getChildrenIds: (item) => getSchemaItemDependencies(ctx, item, items),
  });

  const sequences = sequenceDiff(source.sequences, target.sequences, orderedItems);
  const completeItems = [...sequences.before, ...orderedItems, ...sequences.after];

  return {
    items: completeItems,
    asSql: (diffOptions) => schemaDiffToSql(completeItems, diffOptions),
    asHuman: () => schemaDiffToHuman(completeItems),
  };
};

/** Convert a single schema diff item into one or more SQL statements. */
export const asSql = (item: SchemaDiff, options: SchemaDiffToSqlOptions = {}): string[] => {
  const ctx = new BaseContext(options);
  const suffix = options.comments ? ` -- ${item.reason}` : '';
  return transformSchemaItem(ctx, item).map((statement) => `${statement}${suffix}`);
};

/** Convert schema diffs into SQL statements. */
export const schemaDiffToSql = (items: SchemaDiff[], options: SchemaDiffToSqlOptions = {}): string[] =>
  items.flatMap((item) => asSql(item, options));

/** Convert a single schema diff item into a human-readable summary. */
export const asHuman = ({ object, type }: SchemaDiff): string => {
  switch (type) {
    case 'SequenceCreate':
    case 'SequenceAlter':
    case 'SequenceDrop':
    case 'SequenceOwnership':
      return `${type}: ${object.name}`;
    case 'ExtensionCreate':
      return `The extension "${object.name}" is missing and needs to be created`;
    case 'ExtensionDrop':
      return `The extension "${object.name}" exists but is no longer needed`;
    case 'FunctionCreate':
      return `The function "${object.name}" is missing and needs to be created`;
    case 'FunctionDrop':
      return `The function "${object.name}" exists but should be removed`;
    case 'TableCreate':
      return `The table "${object.name}" is missing and needs to be created`;
    case 'TableDrop':
      return `The table "${object.name}" exists but should be removed`;
    case 'ColumnAdd':
      return `The column "${object.tableName}"."${object.name}" is missing and needs to be created`;
    case 'ColumnRename':
      return `The column "${object.new.tableName}"."${object.old.name}" was renamed to "${object.new.tableName}"."${object.new.name}"`;
    case 'ColumnAlter':
      return `The column "${object.new.tableName}"."${object.new.name}" has changes that need to be applied ${JSON.stringify(object.changes)}`;
    case 'ColumnDrop':
      return `The column "${object.tableName}"."${object.name}" exists but should be removed`;
    case 'ConstraintAdd':
      return `The constraint "${object.tableName}"."${object.name}" (${object.type}) is missing and needs to be created`;
    case 'ConstraintRename':
      return `The constraint "${object.old.tableName}"."${object.old.name}" was renamed to "${object.new.tableName}"."${object.new.name}"`;
    case 'ConstraintDrop':
      return `The constraint "${object.tableName}"."${object.name}" exists but should be removed`;
    case 'IndexCreate':
      return `The index "${object.tableName}"."${object.name}" is missing and needs to be created`;
    case 'IndexRename':
      return `The index "${object.old.tableName}"."${object.old.name}" was renamed to "${object.new.tableName}"."${object.new.name}"`;
    case 'IndexDrop':
      return `The index "${object.name}" exists but is no longer needed`;
    case 'TriggerCreate':
      return `The trigger "${object.tableName}"."${object.name}" is missing and needs to be created`;
    case 'TriggerDrop':
      return `The trigger "${object.tableName}"."${object.name}" exists but is no longer needed`;
    case 'ParameterSet':
      return `The configuration parameter "${object.name}" has a different value and needs to be updated to "${object.value}"`;
    case 'ParameterReset':
      return `The configuration parameter "${object.name}" is set, but should be reset to the default value`;
    case 'EnumCreate':
      return `The enum "${object.name}" is missing and needs to be created`;
    case 'EnumDrop':
      return `The enum "${object.name}" exists but is no longer needed`;
    case 'OverrideCreate':
      return `The override "${object.name}" is missing and needs to be created`;
    case 'OverrideUpdate':
      return `The override "${object.name}" needs to be updated`;
    case 'OverrideDrop':
      return `The override "${object.name}" exists but is no longer needed`;
  }
};

/** Convert schema diffs into human-readable descriptions. */
export const schemaDiffToHuman = (items: SchemaDiff[]): string[] => items.flatMap((item) => asHuman(item));
