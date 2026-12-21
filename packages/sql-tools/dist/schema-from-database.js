import { Kysely, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { ReaderContext } from './context.js';
import { createPostgres } from './postgres.js';
import { ActionType, ConstraintType, } from './types.js';
const MIGRATION_LEDGER_TABLES = new Set(['frameleaf_migrations', 'frameleaf_migrations_lock']);
const readSequences = async (ctx, db) => {
    const { rows } = await sql `
    SELECT c.relname AS name, format_type(s.seqtypid, NULL) AS "dataType", s.seqstart::text AS start,
      s.seqmin::text AS min, s.seqmax::text AS max, s.seqincrement::text AS increment,
      s.seqcache::text AS cache, s.seqcycle AS cycle, d.deptype = 'i' AS identity,
      t.relname AS "tableName", a.attname AS "columnName"
    FROM pg_sequence s
    JOIN pg_class c ON c.oid = s.seqrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
      AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
    LEFT JOIN pg_class t ON t.oid = d.refobjid
    LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE n.nspname = ${ctx.schemaName}
    ORDER BY c.relname
  `.execute(db);
    ctx.sequences = rows.map(({ tableName, columnName, identity, ...sequence }) => ({
        ...sequence,
        identity: identity === true,
        synchronize: true,
        ...(tableName && columnName ? { owner: { tableName, columnName } } : {}),
    }));
};
const readDatabaseName = async (ctx, db) => {
    const { rows } = await sql `SELECT current_database() as name`.execute(db);
    ctx.databaseName = rows[0].name;
};
const readParameters = async (ctx, db) => {
    const parameters = await db
        .selectFrom('pg_settings')
        .where('source', 'in', [sql.lit('database'), sql.lit('user')])
        .select(['name', 'setting as value', 'source as scope'])
        .execute();
    for (const parameter of parameters) {
        ctx.parameters.push({
            name: parameter.name,
            value: parameter.value,
            databaseName: ctx.databaseName,
            scope: parameter.scope,
            synchronize: true,
        });
    }
};
const readExtensions = async (ctx, db) => {
    const extensions = await db
        .selectFrom('pg_catalog.pg_extension')
        .select(['extname as name', 'extversion as version'])
        .execute();
    for (const { name } of extensions) {
        ctx.extensions.push({ name, synchronize: true });
    }
};
const readFunctions = async (ctx, db) => {
    const routines = await db
        .selectFrom('pg_proc as p')
        .innerJoin('pg_namespace', 'pg_namespace.oid', 'p.pronamespace')
        .leftJoin('pg_depend as d', (join) => join.onRef('d.objid', '=', 'p.oid').on('d.deptype', '=', sql.lit('e')))
        .where('d.objid', 'is', sql.lit(null))
        .where('p.prokind', '=', sql.lit('f'))
        .where('pg_namespace.nspname', '=', ctx.schemaName)
        .select((eb) => [
        'p.proname as name',
        eb.fn('pg_get_function_identity_arguments', ['p.oid']).as('arguments'),
        eb.fn('pg_get_functiondef', ['p.oid']).as('expression'),
    ])
        .execute();
    for (const { name, expression } of routines) {
        ctx.functions.push({ name, expression, synchronize: true });
    }
};
const readTables = async (ctx, db) => {
    const tables = await db
        .selectFrom('information_schema.tables')
        .where('table_schema', '=', ctx.schemaName)
        .where('table_type', '=', sql.lit('BASE TABLE'))
        .selectAll()
        .execute();
    for (const table of tables) {
        ctx.tables.push({
            name: table.table_name,
            columns: [],
            indexes: [],
            triggers: [],
            constraints: [],
            synchronize: true,
        });
    }
};
const readColumns = async (ctx, db) => {
    const { rows: attributes } = await sql `
    SELECT c.relname AS "tableName", a.attname AS "columnName", a.atttypmod AS typmod,
      a.attidentity AS identity
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${ctx.schemaName} AND a.attnum > 0 AND NOT a.attisdropped
  `.execute(db);
    const attributeMap = new Map(attributes.map((attr) => [`${attr.tableName}.${attr.columnName}`, attr]));
    const columns = await db
        .selectFrom('information_schema.columns as c')
        .leftJoin('information_schema.element_types as o', (join) => join
        .onRef('c.table_catalog', '=', 'o.object_catalog')
        .onRef('c.table_schema', '=', 'o.object_schema')
        .onRef('c.table_name', '=', 'o.object_name')
        .on('o.object_type', '=', sql.lit('TABLE'))
        .onRef('c.dtd_identifier', '=', 'o.collection_type_identifier'))
        .select([
        'c.table_name',
        'c.column_name',
        'c.data_type',
        'c.column_default',
        'c.is_nullable',
        'c.character_maximum_length',
        'c.numeric_precision',
        'c.numeric_scale',
        'c.datetime_precision',
        'c.udt_catalog',
        'c.udt_schema',
        'c.udt_name',
        'o.data_type as array_type',
    ])
        .where('table_schema', '=', ctx.schemaName)
        .execute();
    const rawEnums = await db
        .selectFrom('pg_type')
        .innerJoin('pg_namespace', (join) => join.onRef('pg_namespace.oid', '=', 'pg_type.typnamespace').on('pg_namespace.nspname', '=', ctx.schemaName))
        .where('typtype', '=', sql.lit('e'))
        .select((eb) => [
        'pg_type.typname as name',
        jsonArrayFrom(eb
            .selectFrom('pg_enum as e')
            .select(['e.enumlabel as value'])
            .whereRef('e.enumtypid', '=', 'pg_type.oid')
            .orderBy('e.enumsortorder')).as('values'),
    ])
        .execute();
    const enumMap = {};
    for (const row of rawEnums) {
        const values = row.values.map(({ value }) => value);
        enumMap[row.name] = values;
        ctx.enums.push({ name: row.name, values, synchronize: true });
    }
    for (const column of columns) {
        const table = ctx.getTableByName(column.table_name);
        if (!table)
            continue;
        const columnName = column.column_name;
        const attribute = attributeMap.get(`${table.name}.${columnName}`);
        const item = {
            type: column.data_type,
            primary: false,
            name: columnName,
            tableName: column.table_name,
            nullable: column.is_nullable === 'YES',
            isArray: column.array_type !== null,
            numericPrecision: column.numeric_precision ?? undefined,
            numericScale: column.numeric_scale ?? undefined,
            length: column.character_maximum_length ?? undefined,
            default: column.column_default ?? undefined,
            synchronize: true,
        };
        if (attribute?.identity) {
            item.identity = true;
            item.identityMode = attribute.identity === 'd' ? 'by default' : 'always';
        }
        const columnLabel = `${table.name}.${columnName}`;
        switch (column.data_type) {
            case 'ARRAY': {
                if (!column.array_type) {
                    ctx.warnings.push(`Unable to find type for ${columnLabel} (ARRAY)`);
                    continue;
                }
                if (column.array_type === 'USER-DEFINED') {
                    const enumName = column.udt_name.startsWith('_') ? column.udt_name.slice(1) : column.udt_name;
                    if (!Object.hasOwn(enumMap, enumName)) {
                        ctx.warnings.push(`Unable to find type for ${columnLabel} (ENUM)`);
                        continue;
                    }
                    item.type = 'enum';
                    item.enumName = enumName;
                    break;
                }
                item.type = column.array_type;
                break;
            }
            case 'USER-DEFINED': {
                if (column.udt_name === 'vector') {
                    item.type = 'vector';
                    if (attribute && attribute.typmod > 0) {
                        item.length = attribute.typmod;
                    }
                    break;
                }
                if (!Object.hasOwn(enumMap, column.udt_name)) {
                    ctx.warnings.push(`Unable to find type for ${columnLabel} (ENUM)`);
                    continue;
                }
                item.type = 'enum';
                item.enumName = column.udt_name;
                break;
            }
        }
        table.columns.push(item);
    }
};
const readIndexes = async (ctx, db) => {
    const indexes = await db
        .selectFrom('pg_index as ix')
        .innerJoin('pg_class as i', 'ix.indexrelid', 'i.oid')
        .innerJoin('pg_am as a', 'i.relam', 'a.oid')
        .innerJoin('pg_class as t', 'ix.indrelid', 't.oid')
        .innerJoin('pg_namespace', 'pg_namespace.oid', 'i.relnamespace')
        .leftJoin('pg_constraint', (join) => join
        .onRef('pg_constraint.conindid', '=', 'i.oid')
        .on('pg_constraint.contype', 'in', [sql.lit('p'), sql.lit('u')]))
        .where('pg_constraint.oid', 'is', null)
        .select((eb) => [
        'i.relname as index_name',
        eb.fn('pg_get_indexdef', ['i.oid']).as('definition'),
        't.relname as table_name',
        'ix.indisunique as unique',
        'a.amname as using',
        eb.fn('pg_get_expr', ['ix.indexprs', 'ix.indrelid']).as('expression'),
        eb.fn('pg_get_expr', ['ix.indpred', 'ix.indrelid']).as('where'),
        sql `
        (
          SELECT json_agg("a"."attname" ORDER BY "k"."ord")
          FROM unnest("ix"."indkey") WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON "a"."attrelid" = "t"."oid" AND "a"."attnum" = "k"."attnum"
          WHERE "t"."relkind" = 'r'
        )
      `.as('column_names'),
    ])
        .where('pg_namespace.nspname', '=', ctx.schemaName)
        .where('ix.indisprimary', '=', sql.lit(false))
        .execute();
    for (const index of indexes) {
        const table = ctx.getTableByName(index.table_name);
        if (!table)
            continue;
        table.indexes.push({
            name: index.index_name,
            definition: index.definition,
            tableName: index.table_name,
            columnNames: index.column_names ?? undefined,
            expression: index.expression ?? undefined,
            using: index.using,
            where: index.where ?? undefined,
            unique: index.unique,
            synchronize: true,
        });
    }
};
const parseForeignKeyAction = (code) => {
    switch (code) {
        case 'c':
            return ActionType.CASCADE;
        case 'r':
            return ActionType.RESTRICT;
        case 'n':
            return ActionType.SET_NULL;
        case 'd':
            return ActionType.SET_DEFAULT;
        case 'a':
        default:
            return ActionType.NO_ACTION;
    }
};
const readConstraints = async (ctx, db) => {
    const constraints = await db
        .selectFrom('pg_constraint')
        .innerJoin('pg_namespace', 'pg_namespace.oid', 'pg_constraint.connamespace')
        .innerJoin('pg_class as source_table', (join) => join
        .onRef('source_table.oid', '=', 'pg_constraint.conrelid')
        .on('source_table.relkind', 'in', [sql.lit('r'), sql.lit('p'), sql.lit('f')]))
        .leftJoin('pg_class as reference_table', 'reference_table.oid', 'pg_constraint.confrelid')
        .select((eb) => [
        'pg_constraint.contype as constraint_type',
        'pg_constraint.conname as constraint_name',
        'source_table.relname as table_name',
        'reference_table.relname as reference_table_name',
        'pg_constraint.confupdtype as update_action',
        'pg_constraint.confdeltype as delete_action',
        sql `
        (
          SELECT json_agg("a"."attname" ORDER BY "k"."ord")
          FROM unnest("pg_constraint"."conkey") WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON "a"."attrelid" = "pg_constraint"."conrelid" AND "a"."attnum" = "k"."attnum"
        )
      `.as('column_names'),
        sql `
        (
          SELECT json_agg("a"."attname" ORDER BY "k"."ord")
          FROM unnest("pg_constraint"."confkey") WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON "a"."attrelid" = "pg_constraint"."confrelid" AND "a"."attnum" = "k"."attnum"
        )
      `.as('reference_column_names'),
        eb.fn('pg_get_constraintdef', ['pg_constraint.oid']).as('expression'),
    ])
        .where('pg_namespace.nspname', '=', ctx.schemaName)
        .execute();
    for (const constraint of constraints) {
        const table = ctx.getTableByName(constraint.table_name);
        if (!table)
            continue;
        const constraintName = constraint.constraint_name;
        switch (constraint.constraint_type) {
            case 'p': {
                if (!constraint.column_names) {
                    ctx.warnings.push(`Skipping CONSTRAINT "${constraintName}", no columns found`);
                    continue;
                }
                table.constraints.push({
                    type: ConstraintType.PRIMARY_KEY,
                    name: constraintName,
                    definition: constraint.expression,
                    tableName: constraint.table_name,
                    columnNames: constraint.column_names,
                    synchronize: true,
                });
                break;
            }
            case 'f': {
                if (!constraint.column_names || !constraint.reference_table_name || !constraint.reference_column_names) {
                    ctx.warnings.push(`Skipping CONSTRAINT "${constraintName}", missing either columns, referenced table, or referenced columns,`);
                    continue;
                }
                table.constraints.push({
                    type: ConstraintType.FOREIGN_KEY,
                    name: constraintName,
                    definition: constraint.expression,
                    tableName: constraint.table_name,
                    columnNames: constraint.column_names,
                    referenceTableName: constraint.reference_table_name,
                    referenceColumnNames: constraint.reference_column_names,
                    onUpdate: parseForeignKeyAction(constraint.update_action),
                    onDelete: parseForeignKeyAction(constraint.delete_action),
                    synchronize: true,
                });
                break;
            }
            case 'u': {
                table.constraints.push({
                    type: ConstraintType.UNIQUE,
                    name: constraintName,
                    definition: constraint.expression,
                    tableName: constraint.table_name,
                    columnNames: constraint.column_names ?? [],
                    synchronize: true,
                });
                break;
            }
            case 'c': {
                table.constraints.push({
                    type: ConstraintType.CHECK,
                    name: constraintName,
                    definition: constraint.expression,
                    tableName: constraint.table_name,
                    expression: constraint.expression.replace('CHECK ', ''),
                    synchronize: true,
                });
                break;
            }
        }
    }
};
const hasBit = (flags, bit) => (flags & bit) === bit;
const decodeTriggerType = (tgtype) => {
    const scope = hasBit(tgtype, 1) ? 'row' : 'statement';
    let timing = 'after';
    if (hasBit(tgtype, 2))
        timing = 'before';
    else if (hasBit(tgtype, 64))
        timing = 'instead of';
    const actions = [];
    if (hasBit(tgtype, 4))
        actions.push('insert');
    if (hasBit(tgtype, 8))
        actions.push('delete');
    if (hasBit(tgtype, 16))
        actions.push('update');
    if (hasBit(tgtype, 32))
        actions.push('truncate');
    if (actions.length === 0) {
        throw new Error(`Unable to parse trigger type ${tgtype}`);
    }
    return { actions, timing, scope };
};
const readTriggers = async (ctx, db) => {
    const triggers = await db
        .selectFrom('pg_trigger as t')
        .innerJoin('pg_proc as p', 't.tgfoid', 'p.oid')
        .innerJoin('pg_namespace as n', 'p.pronamespace', 'n.oid')
        .innerJoin('pg_class as c', 't.tgrelid', 'c.oid')
        .select((eb) => [
        't.tgname as name',
        eb.fn('pg_get_triggerdef', ['t.oid']).as('definition'),
        't.tgenabled as enabled',
        't.tgtype as type',
        't.tgconstraint as _constraint',
        't.tgdeferrable as is_deferrable',
        't.tginitdeferred as is_initially_deferred',
        't.tgargs as arguments',
        't.tgoldtable as referencing_old_table_as',
        't.tgnewtable as referencing_new_table_as',
        eb.fn('pg_get_expr', ['t.tgqual', 't.tgrelid']).as('when_expression'),
        'p.proname as function_name',
        'c.relname as table_name',
    ])
        .where('t.tgisinternal', '=', false)
        .where('n.nspname', '=', ctx.schemaName)
        .execute();
    for (const trigger of triggers) {
        const table = ctx.getTableByName(trigger.table_name);
        if (!table)
            continue;
        table.triggers.push({
            name: trigger.name,
            definition: trigger.definition,
            tableName: trigger.table_name,
            functionName: trigger.function_name,
            referencingNewTableAs: trigger.referencing_new_table_as ?? undefined,
            referencingOldTableAs: trigger.referencing_old_table_as ?? undefined,
            when: trigger.when_expression ?? undefined,
            synchronize: true,
            ...decodeTriggerType(trigger.type),
        });
    }
};
const readComments = async (ctx, db) => {
    const comments = await db
        .selectFrom('pg_description as d')
        .innerJoin('pg_class as c', 'd.objoid', 'c.oid')
        .leftJoin('pg_attribute as a', (join) => join.onRef('a.attrelid', '=', 'c.oid').onRef('a.attnum', '=', 'd.objsubid'))
        .select([
        'c.relname as object_name',
        'c.relkind as object_type',
        'd.description as value',
        'a.attname as column_name',
    ])
        .where('d.description', 'is not', null)
        .orderBy('object_type')
        .orderBy('object_name')
        .execute();
    for (const comment of comments) {
        if (comment.object_type !== 'r')
            continue;
        const table = ctx.getTableByName(comment.object_name);
        if (!table || !comment.column_name)
            continue;
        const column = table.columns.find(({ name }) => name === comment.column_name);
        if (column)
            column.comment = comment.value;
    }
};
const readOverrides = async (ctx, db) => {
    if (ctx.options.overrides === false)
        return;
    try {
        const result = await sql `
      SELECT name, value FROM ${sql.id(ctx.overrideTableName)}
    `.execute(db);
        for (const { name, value } of result.rows) {
            ctx.overrides.push({ name, value, synchronize: true });
        }
    }
    catch (error) {
        ctx.warn('Overrides', `Error reading override table: ${error}`);
    }
};
const READER_PIPELINE = [
    readSequences,
    readDatabaseName,
    readParameters,
    readExtensions,
    readFunctions,
    readTables,
    readColumns,
    readIndexes,
    readConstraints,
    readTriggers,
    readComments,
    readOverrides,
];
/** Inspect a live PostgreSQL 19 database catalog and return its structured DatabaseSchema. */
export const schemaFromDatabase = async (options = {}) => {
    const ctx = new ReaderContext(options);
    const db = new Kysely({
        dialect: new PostgresJSDialect({ postgres: createPostgres(options) }),
    });
    try {
        for (const reader of READER_PIPELINE) {
            await reader(ctx, db);
        }
        const schema = ctx.build();
        if (options.excludeMigrationTables) {
            schema.tables = schema.tables.filter(({ name }) => !MIGRATION_LEDGER_TABLES.has(name));
        }
        return schema;
    }
    finally {
        await db.destroy();
    }
};
