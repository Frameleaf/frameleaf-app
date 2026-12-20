import type { BaseContext } from './context.js';
import {
  ActionType,
  ConstraintType,
  type ColumnChanges,
  type ColumnValue,
  type DatabaseColumn,
  type DatabaseConstraint,
  type DatabaseExtension,
  type DatabaseForeignKeyConstraint,
  type DatabaseFunction,
  type DatabaseIndex,
  type DatabaseParameter,
  type DatabaseSequence,
  type DatabaseTrigger,
  type OutputTarget,
  type SchemaDiff,
  type SchemaItem,
} from './types.js';

// ---------------------------------------------------------------------------
// Value & identifier formatting
// ---------------------------------------------------------------------------

const quoteIdentifier = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

const escapeArrayElement = (value: unknown): unknown => {
  if (value === null) return 'NULL';
  if (typeof value !== 'string') return value;
  if (value.trim() !== value || value.trim().length === 0) return `"${value}"`;
  if (/[{},"\\]/.test(value)) {
    return `"${value.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`;
  }
  if (value.toLowerCase() === 'null') return `"${value}"`;
  return value;
};

export const fromColumnValue = (columnValue?: ColumnValue): string | undefined | null => {
  if (columnValue === undefined) return undefined;
  if (typeof columnValue === 'function') return columnValue();
  if (columnValue === null) return null;
  if (typeof columnValue === 'number') return String(columnValue);
  if (typeof columnValue === 'boolean') return columnValue ? 'true' : 'false';
  if (columnValue instanceof Date) return `'${columnValue.toISOString()}'`;
  if (Array.isArray(columnValue)) {
    const serialized = columnValue
      .map((entry) => (Array.isArray(entry) ? fromColumnValue(entry)?.slice(1, -1) : escapeArrayElement(entry)))
      .join(',');
    return `'{${serialized}}'`;
  }
  return `'${String(columnValue)}'`;
};

export const getColumnType = (column: DatabaseColumn): string => {
  let type: string = column.enumName || column.type;
  if (column.isArray) {
    type += `[${column.length ?? ''}]`;
  } else if (column.length !== undefined) {
    type += `(${column.length})`;
  }
  return type;
};

const withTypeCast = (value: string, type: string): string => {
  const literal = value.startsWith("'") ? value : `'${value}'`;
  return `${literal}::${type}`;
};

export const isDefaultEqual = (source: DatabaseColumn, target: DatabaseColumn): boolean => {
  if (source.default === target.default) return true;
  if (source.default === undefined || target.default === undefined) return false;
  return (
    withTypeCast(source.default, getColumnType(source)) === target.default ||
    withTypeCast(target.default, getColumnType(target)) === source.default
  );
};

export const getColumnModifiers = (column: DatabaseColumn): string => {
  const modifiers: string[] = [];
  if (!column.nullable) modifiers.push('NOT NULL');
  if (column.default) modifiers.push(`DEFAULT ${column.default}`);
  if (column.identity) {
    modifiers.push(`GENERATED ${column.identityMode === 'by default' ? 'BY DEFAULT' : 'ALWAYS'} AS IDENTITY`);
  }
  return modifiers.length === 0 ? '' : ` ${modifiers.join(' ')}`;
};

export const asColumnComment = (tableName: string, columnName: string, comment: string): string =>
  `COMMENT ON COLUMN "${tableName}"."${columnName}" IS '${comment}';`;

export const asColumnList = (columns: string[]): string => columns.map((column) => `"${column}"`).join(', ');

const escapeSqlString = (value: string): string =>
  value
    .replaceAll("'", "''")
    .replaceAll('\\', '\\\\')
    .replaceAll('\b', String.raw`\b`)
    .replaceAll('\f', String.raw`\f`)
    .replaceAll('\n', String.raw`\n`)
    .replaceAll('\r', String.raw`\r`)
    .replaceAll('\t', String.raw`\t`);

export const asJsonString = (input: unknown, options: { outputTarget: OutputTarget }): string => {
  const serialized = JSON.stringify(input);
  const literal = options.outputTarget === 'javascript' ? `'${escapeSqlString(serialized)}'` : `$json$${serialized}$json$`;
  return `${literal}::jsonb`;
};

export const asRenameKey = (values: Array<string | boolean | number | undefined>): string =>
  values.map((value) => value ?? '').join('|');

// ---------------------------------------------------------------------------
// PostgreSQL 19 index & CHECK deparser canonicalization
// ---------------------------------------------------------------------------
// PostgreSQL dump/restore folds `(ARRAY['a'::character varying, ...])::text[]`
// into per-element `ARRAY[('a'::character varying)::text, ...]`, and PG 19.0
// emits an extra pair of parentheses around zoned `date_trunc(...) AT TIME ZONE`
// index expressions compared to PG 19 RC 1. Quoted literals, dollar-quoted
// bodies, double-quoted identifiers, and SQL comments are never rewritten.

const VARCHAR_LITERAL = String.raw`'(?:[^']|'')*'::character varying`;
const ZONED_DATE_TRUNC = String.raw`date_trunc\('[A-Za-z]+'::text, \("(?:[^"]|"")+" AT TIME ZONE '[^']*'::text\)\) AT TIME ZONE '[^']*'::text`;

const SQL_LEXER_RE = new RegExp(
  [
    // Escape string literal (E'...' / e'...')
    String.raw`[Ee]'(?:[^'\\]|\\[\s\S]|'')*'`,
    // Standard single-quoted string literal
    String.raw`'(?:[^']|'')*'`,
    // Double-quoted identifier
    String.raw`"(?:[^"]|"")*"`,
    // Dollar-quoted literal (supports Unicode tag names)
    String.raw`(?<quote>\$(?:[A-Za-z_\u0080-\u{10ffff}][A-Za-z_0-9\u0080-\u{10ffff}]*)?\$)[\s\S]*?\k<quote>`,
    // Block and line comments
    String.raw`/\*[\s\S]*?\*/`,
    String.raw`--[^\n]*(?:\n|$)`,
    // Whole-array varchar -> text[] cast
    String.raw`\(ARRAY\[(?<elements>${VARCHAR_LITERAL}(?:, ${VARCHAR_LITERAL})*)\]\)::text\[\]`,
    // Extra outer parentheses around zoned date_trunc expression
    String.raw`\(\((?<zoned>${ZONED_DATE_TRUNC})\)\)`,
  ].join('|'),
  'gu',
);

const VARCHAR_LITERAL_RE = new RegExp(VARCHAR_LITERAL, 'gu');

const normalizeSqlOnce = (input: string): string =>
  input.replace(SQL_LEXER_RE, (match, ...args) => {
    const groups = args.at(-1) as { elements?: string; zoned?: string } | undefined;
    if (groups?.zoned !== undefined) {
      return `(${groups.zoned})`;
    }
    if (groups?.elements !== undefined) {
      return `ARRAY[${groups.elements.replace(VARCHAR_LITERAL_RE, '($&)::text')}]`;
    }
    return match;
  });

export function normalizeIndexSql(value: string): string;
export function normalizeIndexSql(value: undefined): undefined;
export function normalizeIndexSql(value: string | undefined): string | undefined;
export function normalizeIndexSql(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let current = value;
  for (;;) {
    const next = normalizeSqlOnce(current);
    if (next === current) return current;
    current = next;
  }
}

// ---------------------------------------------------------------------------
// Sequence diffing & DDL formatting
// ---------------------------------------------------------------------------

const SEQUENCE_DATA_TYPES = new Set(['smallint', 'integer', 'bigint']);

const formatSequenceOptions = (sequence: DatabaseSequence): string => {
  if (!SEQUENCE_DATA_TYPES.has(sequence.dataType)) {
    throw new Error('Invalid sequence data type');
  }
  const numericFields = ['start', 'min', 'max', 'increment', 'cache'] as const;
  for (const field of numericFields) {
    if (!/^-?\d+$/.test(sequence[field])) {
      throw new Error(`Invalid sequence ${field}`);
    }
  }
  const cycleClause = sequence.cycle ? 'CYCLE' : 'NO CYCLE';
  return `AS ${sequence.dataType} INCREMENT BY ${sequence.increment} MINVALUE ${sequence.min} MAXVALUE ${sequence.max} START WITH ${sequence.start} CACHE ${sequence.cache} ${cycleClause}`;
};

const qualifiedPublic = (name: string): string => `"public".${quoteIdentifier(name)}`;

export const sequenceDiffSql = (item: SchemaItem): string | undefined => {
  switch (item.type) {
    case 'SequenceCreate':
      return `CREATE SEQUENCE ${qualifiedPublic(item.object.name)} ${formatSequenceOptions(item.object)};`;
    case 'SequenceAlter':
      return `ALTER SEQUENCE ${qualifiedPublic(item.object.name)} ${formatSequenceOptions(item.object)};`;
    case 'SequenceDrop':
      return `DROP SEQUENCE IF EXISTS ${qualifiedPublic(item.object.name)};`;
    case 'SequenceOwnership': {
      const target = item.object.owner
        ? `${qualifiedPublic(item.object.owner.tableName)}.${quoteIdentifier(item.object.owner.columnName)}`
        : 'NONE';
      return `ALTER SEQUENCE ${qualifiedPublic(item.object.name)} OWNED BY ${target};`;
    }
    default:
      return undefined;
  }
};

/**
 * Computes sequence creation/alteration/ownership/drop diffs.
 * Owned sequences are created before defaults and bound after tables;
 * identity columns create their own sequence automatically.
 */
export const sequenceDiff = (
  source: DatabaseSequence[] | undefined,
  target: DatabaseSequence[] | undefined,
  tableChanges: SchemaDiff[],
): { before: SchemaDiff[]; after: SchemaDiff[] } => {
  if (source === undefined) return { before: [], after: [] };

  const before: SchemaDiff[] = [];
  const after: SchemaDiff[] = [];
  const push = (
    list: SchemaDiff[],
    type: 'SequenceCreate' | 'SequenceAlter' | 'SequenceDrop' | 'SequenceOwnership',
    object: DatabaseSequence,
  ) => {
    list.push({ type, object, reason: 'sequence schema changed' });
  };
  const signature = ({ dataType, start, min, max, increment, cache, cycle }: DatabaseSequence) =>
    JSON.stringify({ dataType, start, min, max, increment, cache, cycle });

  const targetList = target ?? [];
  for (const desired of source) {
    const existing = targetList.find(({ name }) => name === desired.name);
    if (!existing) {
      if (desired.identity) {
        push(after, 'SequenceAlter', desired);
      } else {
        push(before, 'SequenceCreate', desired);
        if (desired.owner) push(after, 'SequenceOwnership', desired);
      }
    } else {
      if (signature(desired) !== signature(existing)) {
        push(after, 'SequenceAlter', desired);
      }
      if (!desired.identity && JSON.stringify(desired.owner) !== JSON.stringify(existing.owner)) {
        push(after, 'SequenceOwnership', desired);
      }
    }
  }

  for (const existing of targetList) {
    if (source.some(({ name }) => name === existing.name)) continue;
    const removedWithOwner =
      existing.owner &&
      tableChanges.some(
        (change) =>
          (change.type === 'TableDrop' && change.object.name === existing.owner!.tableName) ||
          (change.type === 'ColumnDrop' &&
            change.object.tableName === existing.owner!.tableName &&
            change.object.name === existing.owner!.columnName),
      );
    if (!removedWithOwner) {
      push(after, 'SequenceDrop', existing);
    }
  }

  return { before, after };
};

// ---------------------------------------------------------------------------
// Object-level DDL statement builders
// ---------------------------------------------------------------------------

export const asColumnAdd = (column: DatabaseColumn): string =>
  `ALTER TABLE "${column.tableName}" ADD "${column.name}" ${getColumnType(column)}${getColumnModifiers(column)};`;

export const asColumnAlter = (tableName: string, columnName: string, changes: ColumnChanges): string[] => {
  const prefix = `ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}"`;
  const statements: string[] = [];
  if (changes.nullable !== undefined) {
    statements.push(changes.nullable ? `${prefix} DROP NOT NULL;` : `${prefix} SET NOT NULL;`);
  }
  if (changes.default !== undefined) {
    statements.push(`${prefix} SET DEFAULT ${changes.default};`);
  }
  if (changes.storage !== undefined) {
    statements.push(`${prefix} SET STORAGE ${changes.storage.toUpperCase()};`);
  }
  if (changes.comment !== undefined) {
    statements.push(asColumnComment(tableName, columnName, changes.comment));
  }
  return statements;
};

const formatForeignKeyActions = (constraint: DatabaseForeignKeyConstraint): string =>
  ` ON UPDATE ${constraint.onUpdate ?? ActionType.NO_ACTION} ON DELETE ${constraint.onDelete ?? ActionType.NO_ACTION}`;

export const asConstraintBody = (constraint: DatabaseConstraint): string => {
  if (constraint.definition !== undefined) {
    return `CONSTRAINT "${constraint.name}" ${constraint.definition}`;
  }
  const base = `CONSTRAINT "${constraint.name}"`;
  switch (constraint.type) {
    case ConstraintType.PRIMARY_KEY:
      return `${base} PRIMARY KEY (${asColumnList(constraint.columnNames)})`;
    case ConstraintType.FOREIGN_KEY:
      return (
        `${base} FOREIGN KEY (${asColumnList(constraint.columnNames)}) ` +
        `REFERENCES "${constraint.referenceTableName}" (${asColumnList(constraint.referenceColumnNames)})` +
        formatForeignKeyActions(constraint)
      );
    case ConstraintType.UNIQUE:
      return `${base} UNIQUE (${asColumnList(constraint.columnNames)})`;
    case ConstraintType.CHECK:
      return `${base} CHECK (${constraint.expression})`;
  }
};

export const asExtensionCreate = (extension: DatabaseExtension): string =>
  `CREATE EXTENSION IF NOT EXISTS "${extension.name}";`;

export const asExtensionDrop = (extensionName: string): string => `DROP EXTENSION "${extensionName}";`;

export const asFunctionCreate = (fn: DatabaseFunction): string => fn.expression;

export const asFunctionDrop = (functionName: string): string => `DROP FUNCTION ${functionName};`;

export const asIndexCreate = (index: DatabaseIndex): string => {
  if (index.definition !== undefined) return `${index.definition};`;
  let statement = 'CREATE';
  if (index.unique) statement += ' UNIQUE';
  statement += ` INDEX "${index.name}" ON "${index.tableName}"`;
  if (index.columnNames) statement += ` (${asColumnList(index.columnNames)})`;
  if (index.using && index.using !== 'btree') statement += ` USING ${index.using}`;
  if (index.expression) statement += ` (${index.expression})`;
  if (index.with) statement += ` WITH (${index.with})`;
  if (index.where) statement += ` WHERE (${index.where})`;
  return `${statement};`;
};

export const asTriggerCreate = (trigger: DatabaseTrigger): string => {
  if (trigger.definition !== undefined) return `${trigger.definition};`;
  const lines = [
    `CREATE OR REPLACE TRIGGER "${trigger.name}"`,
    `${trigger.timing.toUpperCase()} ${trigger.actions.map((action) => action.toUpperCase()).join(' OR ')} ON "${trigger.tableName}"`,
  ];
  if (trigger.referencingOldTableAs || trigger.referencingNewTableAs) {
    let ref = 'REFERENCING';
    if (trigger.referencingOldTableAs) ref += ` OLD TABLE AS "${trigger.referencingOldTableAs}"`;
    if (trigger.referencingNewTableAs) ref += ` NEW TABLE AS "${trigger.referencingNewTableAs}"`;
    lines.push(ref);
  }
  if (trigger.scope) lines.push(`FOR EACH ${trigger.scope.toUpperCase()}`);
  if (trigger.when) lines.push(`WHEN (${trigger.when})`);
  lines.push(`EXECUTE FUNCTION ${trigger.functionName}();`);
  return lines.join('\n  ');
};

export const asTriggerDrop = (tableName: string, triggerName: string): string =>
  `DROP TRIGGER "${triggerName}" ON "${tableName}";`;

export const asParameterSet = (parameter: DatabaseParameter): string => {
  const prefix = parameter.scope === 'database' ? `ALTER DATABASE "${parameter.databaseName}" ` : '';
  return `${prefix}SET ${parameter.name} TO ${parameter.value}`;
};

export const asParameterReset = (databaseName: string, parameterName: string): string =>
  `ALTER DATABASE "${databaseName}" RESET "${parameterName}"`;

export const transformSchemaItem = (ctx: BaseContext, item: SchemaItem): string[] => {
  switch (item.type) {
    case 'SequenceCreate':
    case 'SequenceAlter':
    case 'SequenceDrop':
    case 'SequenceOwnership':
      return [sequenceDiffSql(item)!];

    case 'ColumnAdd':
      return [asColumnAdd(item.object)];
    case 'ColumnAlter':
      return asColumnAlter(item.object.new.tableName, item.object.new.name, item.object.changes);
    case 'ColumnRename':
      return [`ALTER TABLE "${item.object.new.tableName}" RENAME COLUMN "${item.object.old.name}" TO "${item.object.new.name}";`];
    case 'ColumnDrop':
      return [`ALTER TABLE "${item.object.tableName}" DROP COLUMN "${item.object.name}";`];

    case 'ConstraintAdd':
      return [`ALTER TABLE "${item.object.tableName}" ADD ${asConstraintBody(item.object)};`];
    case 'ConstraintRename':
      return [
        `ALTER TABLE "${item.object.new.tableName}" RENAME CONSTRAINT "${item.object.old.name}" TO "${item.object.new.name}";`,
      ];
    case 'ConstraintDrop':
      return [`ALTER TABLE "${item.object.tableName}" DROP CONSTRAINT "${item.object.name}";`];

    case 'EnumCreate':
      return [`CREATE TYPE "${item.object.name}" AS ENUM (${item.object.values.map((v) => `'${v}'`)});`];
    case 'EnumDrop':
      return [`DROP TYPE "${item.object.name}";`];

    case 'ExtensionCreate':
      return [asExtensionCreate(item.object)];
    case 'ExtensionDrop':
      return [asExtensionDrop(item.object.name)];

    case 'FunctionCreate':
      return [asFunctionCreate(item.object)];
    case 'FunctionDrop':
      return [asFunctionDrop(item.object.name)];

    case 'IndexCreate':
      return [asIndexCreate(item.object)];
    case 'IndexRename':
      return [`ALTER INDEX "${item.object.old.name}" RENAME TO "${item.object.new.name}";`];
    case 'IndexDrop':
      return [`DROP INDEX "${item.object.name}";`];

    case 'ParameterSet':
      return [asParameterSet(item.object)];
    case 'ParameterReset':
      return [asParameterReset(item.object.databaseName, item.object.name)];

    case 'TableCreate': {
      const tableName = item.object.name;
      const bodyParts = item.object.columns.map(
        (column) => `"${column.name}" ${getColumnType(column)}${getColumnModifiers(column)}`,
      );
      for (const constraint of item.object.constraints) {
        if (constraint.type === ConstraintType.FOREIGN_KEY && constraint.deferred) continue;
        bodyParts.push(asConstraintBody(constraint));
      }
      const statements = [`CREATE TABLE "${tableName}" (\n  ${bodyParts.join(',\n  ')}\n);`];
      for (const column of item.object.columns) {
        if (column.comment) statements.push(asColumnComment(tableName, column.name, column.comment));
        if (column.storage) statements.push(...asColumnAlter(tableName, column.name, { storage: column.storage }));
      }
      return statements;
    }
    case 'TableDrop':
      return [`DROP TABLE "${item.object.name}";`];

    case 'TriggerCreate':
      return [asTriggerCreate(item.object)];
    case 'TriggerDrop':
      return [asTriggerDrop(item.object.tableName, item.object.name)];

    case 'OverrideCreate':
      return [
        `INSERT INTO "${ctx.overrideTableName}" ("name", "value") VALUES ('${item.object.name}', ${asJsonString(item.object.value, { outputTarget: ctx.outputTarget })});`,
      ];
    case 'OverrideUpdate':
      return [
        `UPDATE "${ctx.overrideTableName}" SET "value" = ${asJsonString(item.object.value, { outputTarget: ctx.outputTarget })} WHERE "name" = '${item.object.name}';`,
      ];
    case 'OverrideDrop':
      return [`DELETE FROM "${ctx.overrideTableName}" WHERE "name" = '${item.object.name}';`];

    default: {
      const exhaustive: never = item;
      throw new Error(`Unhandled schema diff type: ${(exhaustive as SchemaItem).type}`);
    }
  }
};
