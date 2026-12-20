import { Graph, depthFirstSearch } from 'graph-data-structure';
import { ProcessorContext } from './context.js';
import { getRegisteredItems, resetRegisteredItems } from './registry.js';
import { asFunctionCreate, asIndexCreate, asTriggerCreate, fromColumnValue } from './sql-format.js';
import { ConstraintType, } from './types.js';
const processDatabases = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'database')
            continue;
        const { object, options } = entry.item;
        ctx.databaseName = options.name || ctx.getNameFor({ type: 'database', name: object.name });
    }
};
const processConfigurationParameters = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'configurationParameter')
            continue;
        const { options } = entry.item;
        ctx.parameters.push({
            databaseName: ctx.databaseName,
            name: options.name,
            value: fromColumnValue(options.value),
            scope: options.scope,
            synchronize: options.synchronize ?? true,
        });
    }
};
const processEnums = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'enum')
            continue;
        ctx.enums.push(entry.item);
    }
};
const processExtensions = (ctx, items) => {
    if (ctx.options.extensions === false)
        return;
    for (const entry of items) {
        if (entry.type !== 'extension')
            continue;
        const { options } = entry.item;
        ctx.extensions.push({
            name: options.name,
            synchronize: options.synchronize ?? true,
        });
    }
};
const processFunctions = (ctx, items) => {
    if (ctx.options.functions === false)
        return;
    for (const entry of items) {
        if (entry.type !== 'function')
            continue;
        ctx.functions.push(entry.item);
    }
};
const processTables = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'table')
            continue;
        const { object, options } = entry.item;
        const existing = ctx.getTableByObject(object);
        if (existing) {
            throw new Error(`Table ${existing.name} has already been registered. Does ${object.name} have two @Table() decorators?`);
        }
        ctx.addTable({
            name: options.name || ctx.getNameFor({ type: 'table', name: object.name }),
            columns: [],
            constraints: [],
            indexes: [],
            triggers: [],
            synchronize: options.synchronize ?? true,
        }, options, object);
    }
};
const processColumns = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'column' && entry.type !== 'foreignKeyColumn')
            continue;
        const { object, propertyName, options } = entry.item;
        const table = ctx.getTableByObject(object.constructor);
        if (!table) {
            return ctx.onMissingTable(entry.type === 'column' ? '@Column' : '@ForeignKeyColumn', object, propertyName);
        }
        const columnName = options.name ?? ctx.getNameFor({ type: 'column', name: String(propertyName) });
        if (table.columns.some((col) => col.name === columnName))
            continue;
        let columnType = options.type;
        let rawDefault = options.default;
        let identity = options.identity;
        if ('strategy' in options && options.strategy !== undefined) {
            switch (options.strategy) {
                case 'uuid':
                    columnType = 'uuid';
                    rawDefault = () => ctx.uuidFunctionFactory();
                    break;
                case 'uuid-v4':
                    columnType = 'uuid';
                    rawDefault = () => ctx.uuidFunctionFactory(4);
                    break;
                case 'uuid-v7':
                    columnType = 'uuid';
                    rawDefault = () => ctx.uuidFunctionFactory(7);
                    break;
                case 'identity':
                    identity = true;
                    columnType = 'integer';
                    break;
                default:
                    throw new Error(`Unsupported generated column strategy ${String(options.strategy)}`);
            }
        }
        let defaultValue = fromColumnValue(rawDefault);
        let nullable = options.nullable ?? false;
        if (defaultValue === null) {
            nullable = true;
            defaultValue = undefined;
        }
        const enumOption = 'enum' in options ? options.enum : undefined;
        const isArray = 'array' in options ? (options.array ?? false) : false;
        ctx.addColumn(table, {
            name: columnName,
            tableName: table.name,
            primary: options.primary ?? false,
            default: defaultValue,
            nullable,
            isArray,
            length: options.length,
            type: enumOption ? 'enum' : (columnType ?? 'character varying'),
            enumName: enumOption ? enumOption.name : undefined,
            comment: options.comment,
            storage: options.storage,
            identity,
            synchronize: options.synchronize ?? true,
        }, propertyName);
    }
};
const processForeignKeyColumns = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'foreignKeyColumn')
            continue;
        const { object, propertyName, options, target } = entry.item;
        const { table, column } = ctx.getColumnByObjectAndPropertyName(object, propertyName);
        if (!table)
            return ctx.onMissingTable('@ForeignKeyColumn', object);
        if (!column)
            return ctx.onMissingColumn('@ForeignKeyColumn', object, propertyName);
        const referenceTable = ctx.getTableByObject(target());
        if (!referenceTable)
            return ctx.onMissingTable('@ForeignKeyColumn', object, propertyName);
        const columnNames = [column.name];
        const referenceColumns = referenceTable.columns.filter(({ primary }) => primary);
        if (referenceColumns.length === 1) {
            column.type = referenceColumns[0].type;
        }
        const referenceTableName = referenceTable.name;
        const referenceColumnNames = referenceColumns.map(({ name }) => name);
        const name = options.constraintName ||
            ctx.getNameFor({
                type: 'foreignKey',
                tableName: table.name,
                columnNames,
                referenceTableName,
                referenceColumnNames,
            });
        table.constraints.push({
            name,
            tableName: table.name,
            columnNames,
            type: ConstraintType.FOREIGN_KEY,
            referenceTableName,
            referenceColumnNames,
            onUpdate: options.onUpdate,
            onDelete: options.onDelete,
            synchronize: options.synchronize ?? true,
        });
        if (options.unique || options.uniqueConstraintName) {
            table.constraints.push({
                name: options.uniqueConstraintName ||
                    ctx.getNameFor({
                        type: 'unique',
                        tableName: table.name,
                        columnNames,
                    }),
                tableName: table.name,
                columnNames,
                type: ConstraintType.UNIQUE,
                synchronize: options.synchronize ?? true,
            });
        }
    }
};
const processForeignKeyConstraints = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'foreignKeyConstraint')
            continue;
        const { object, options } = entry.item;
        const table = ctx.getTableByObject(object);
        if (!table)
            return ctx.onMissingTable('@ForeignKeyConstraint', { name: 'referenceTable' });
        const targetRef = options.referenceTable();
        const referenceTable = ctx.getTableByObject(targetRef);
        if (!referenceTable) {
            return ctx.onMissingTable('@ForeignKeyConstraint.referenceTable', targetRef?.name ?? '');
        }
        for (const colName of options.columns) {
            if (table.columns.every(({ name }) => name !== colName)) {
                const metadata = ctx.getTableMetadata(table);
                return ctx.onMissingColumn('@ForeignKeyConstraint.columns', `${metadata.object.name}.${colName}`);
            }
        }
        for (const refColName of options.referenceColumns ?? []) {
            if (referenceTable.columns.every(({ name }) => name !== refColName)) {
                const metadata = ctx.getTableMetadata(referenceTable);
                return ctx.onMissingColumn('@ForeignKeyConstraint.referenceColumns', `${metadata.object.name}.${refColName}`);
            }
        }
        const referenceTableName = referenceTable.name;
        const referenceColumnNames = options.referenceColumns ?? referenceTable.columns.filter(({ primary }) => primary).map(({ name }) => name);
        const name = options.name ||
            ctx.getNameFor({
                type: 'foreignKey',
                tableName: table.name,
                columnNames: options.columns,
                referenceTableName,
                referenceColumnNames,
            });
        table.constraints.push({
            type: ConstraintType.FOREIGN_KEY,
            name,
            tableName: table.name,
            columnNames: options.columns,
            referenceTableName,
            referenceColumnNames,
            onUpdate: options.onUpdate,
            onDelete: options.onDelete,
            synchronize: options.synchronize ?? true,
        });
        if (options.index === false)
            continue;
        if (options.index || options.indexName || ctx.options.createForeignKeyIndexes) {
            const indexName = options.indexName ||
                ctx.getNameFor({
                    type: 'index',
                    tableName: table.name,
                    columnNames: options.columns,
                });
            table.indexes.push({
                name: indexName,
                tableName: table.name,
                columnNames: options.columns,
                unique: false,
                synchronize: options.synchronize ?? true,
            });
        }
    }
};
const processUniqueConstraints = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'uniqueConstraint')
            continue;
        const { object, options } = entry.item;
        const table = ctx.getTableByObject(object);
        if (!table)
            return ctx.onMissingTable('@Unique', object);
        table.constraints.push({
            type: ConstraintType.UNIQUE,
            name: options.name ||
                ctx.getNameFor({
                    type: 'unique',
                    tableName: table.name,
                    columnNames: options.columns,
                }),
            tableName: table.name,
            columnNames: options.columns,
            synchronize: options.synchronize ?? true,
        });
    }
    for (const entry of items) {
        if (entry.type !== 'column' && entry.type !== 'foreignKeyColumn')
            continue;
        const { object, propertyName, options } = entry.item;
        const { table, column } = ctx.getColumnByObjectAndPropertyName(object, propertyName);
        if (!table)
            return ctx.onMissingTable('@Column', object);
        if (!column)
            return ctx.onMissingColumn('@Column', object, propertyName);
        if (entry.type === 'column' && !options.primary && (options.unique || options.uniqueConstraintName)) {
            const name = options.uniqueConstraintName ||
                ctx.getNameFor({
                    type: 'unique',
                    tableName: table.name,
                    columnNames: [column.name],
                });
            table.constraints.push({
                type: ConstraintType.UNIQUE,
                name,
                tableName: table.name,
                columnNames: [column.name],
                synchronize: options.synchronize ?? true,
            });
        }
    }
};
const processCheckConstraints = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'checkConstraint')
            continue;
        const { object, options } = entry.item;
        const table = ctx.getTableByObject(object);
        if (!table)
            return ctx.onMissingTable('@Check', object);
        table.constraints.push({
            type: ConstraintType.CHECK,
            name: options.name ||
                ctx.getNameFor({
                    type: 'check',
                    tableName: table.name,
                    expression: options.expression,
                }),
            tableName: table.name,
            expression: options.expression,
            synchronize: options.synchronize ?? true,
        });
    }
};
const processPrimaryKeyConstraints = (ctx) => {
    for (const table of ctx.tables) {
        const columnNames = table.columns.filter((col) => col.primary).map((col) => col.name);
        if (columnNames.length === 0)
            continue;
        const metadata = ctx.getTableMetadata(table);
        table.constraints.push({
            type: ConstraintType.PRIMARY_KEY,
            name: metadata.options.primaryConstraintName ||
                ctx.getNameFor({
                    type: 'primaryKey',
                    tableName: table.name,
                    columnNames,
                }),
            tableName: table.name,
            columnNames,
            synchronize: metadata.options.synchronize ?? true,
        });
    }
};
const processIndexes = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'index')
            continue;
        const { object, options } = entry.item;
        const table = ctx.getTableByObject(object);
        if (!table)
            return ctx.onMissingTable('@Index', object);
        const name = options.name ||
            ctx.getNameFor({
                type: 'index',
                tableName: table.name,
                columnNames: options.columns,
                where: options.where,
            });
        table.indexes.push({
            name,
            tableName: table.name,
            unique: options.unique ?? false,
            expression: options.expression,
            using: options.using,
            with: options.with,
            where: options.where,
            columnNames: options.columns,
            synchronize: options.synchronize ?? true,
        });
    }
    for (const entry of items) {
        if (entry.type !== 'column' && entry.type !== 'foreignKeyColumn')
            continue;
        const { object, propertyName, options } = entry.item;
        const { table, column } = ctx.getColumnByObjectAndPropertyName(object, propertyName);
        if (!table)
            return ctx.onMissingTable('@Column', object);
        if (!column)
            return ctx.onMissingColumn('@Column', object, propertyName);
        if (options.index === false)
            continue;
        const shouldIndex = Boolean(options.indexName || options.index || (entry.type === 'foreignKeyColumn' && ctx.options.createForeignKeyIndexes));
        if (!shouldIndex)
            continue;
        const indexName = options.indexName ||
            ctx.getNameFor({
                type: 'index',
                tableName: table.name,
                columnNames: [column.name],
            });
        if (table.indexes.some((index) => index.name === indexName))
            continue;
        if (options.primary && table.columns.filter(({ primary }) => primary).length === 1)
            continue;
        table.indexes.push({
            name: indexName,
            tableName: table.name,
            unique: false,
            columnNames: [column.name],
            synchronize: options.synchronize ?? true,
        });
    }
};
const processTriggers = (ctx, items) => {
    for (const entry of items) {
        if (entry.type !== 'trigger')
            continue;
        const { object, options } = entry.item;
        const table = ctx.getTableByObject(object);
        if (!table)
            return ctx.onMissingTable('@Trigger', object);
        const triggerName = options.name ||
            ctx.getNameFor({
                type: 'trigger',
                tableName: table.name,
                actions: options.actions,
                scope: options.scope,
                timing: options.timing,
                functionName: options.functionName,
            });
        table.triggers.push({
            name: triggerName,
            tableName: table.name,
            timing: options.timing,
            actions: options.actions,
            when: options.when,
            scope: options.scope,
            referencingNewTableAs: options.referencingNewTableAs,
            referencingOldTableAs: options.referencingOldTableAs,
            functionName: options.functionName,
            synchronize: options.synchronize ?? true,
        });
    }
};
const processOverrides = (ctx) => {
    if (ctx.options.overrides === false)
        return;
    for (const fn of ctx.functions) {
        if (!fn.synchronize)
            continue;
        ctx.overrides.push({
            name: `function_${fn.name}`,
            value: { type: 'function', name: fn.name, sql: asFunctionCreate(fn) },
            synchronize: true,
        });
    }
    for (const { triggers, indexes } of ctx.tables) {
        for (const trigger of triggers) {
            if (!trigger.synchronize)
                continue;
            ctx.overrides.push({
                name: `trigger_${trigger.name}`,
                value: { type: 'trigger', name: trigger.name, sql: asTriggerCreate(trigger) },
                synchronize: true,
            });
        }
        for (const index of indexes) {
            if (!index.synchronize)
                continue;
            if (index.expression || index.using || index.with || index.where) {
                ctx.overrides.push({
                    name: `index_${index.name}`,
                    value: { type: 'index', name: index.name, sql: asIndexCreate(index) },
                    synchronize: true,
                });
            }
        }
    }
};
/**
 * Breaks circular foreign-key dependencies among synchronized tables by
 * marking every FK constraint along each broken directed edge as deferred.
 */
const processTableLoops = (ctx) => {
    const tables = ctx.tables.filter((table) => table.synchronize);
    const graph = new Graph();
    for (const table of tables)
        graph.addNode(table.name);
    for (const table of tables) {
        for (const constraint of table.constraints) {
            if (constraint.type === ConstraintType.FOREIGN_KEY) {
                graph.addEdge(constraint.tableName, constraint.referenceTableName);
            }
        }
    }
    for (;;) {
        const cyclicTables = new Set();
        for (const table of tables) {
            for (const adjacent of graph.adjacent(table.name) ?? []) {
                if (depthFirstSearch(graph, { sourceNodes: [adjacent] }).includes(table.name)) {
                    cyclicTables.add(table.name);
                    break;
                }
            }
        }
        const [tableName] = cyclicTables;
        if (!tableName)
            break;
        const constraints = ctx.getTableByName(tableName)?.constraints ?? [];
        const activeTargets = new Set(graph.adjacent(tableName) ?? []);
        const chosen = constraints.find((c) => c.type === ConstraintType.FOREIGN_KEY &&
            cyclicTables.has(c.referenceTableName) &&
            activeTargets.has(c.referenceTableName));
        if (!chosen || chosen.type !== ConstraintType.FOREIGN_KEY) {
            throw new Error(`Table ${tableName} was reported to be in a cycle, but does not have any foreign key references to cyclic tables`);
        }
        // Defer every FK between the same pair of tables so none remain inline when the edge is broken.
        for (const candidate of constraints) {
            if (candidate.type === ConstraintType.FOREIGN_KEY && candidate.referenceTableName === chosen.referenceTableName) {
                candidate.deferred = true;
            }
        }
        graph.removeEdge(chosen.tableName, chosen.referenceTableName);
    }
};
const PROCESSOR_PIPELINE = [
    processDatabases,
    processConfigurationParameters,
    processEnums,
    processExtensions,
    processFunctions,
    processTables,
    processColumns,
    processForeignKeyColumns,
    processForeignKeyConstraints,
    processUniqueConstraints,
    processCheckConstraints,
    processPrimaryKeyConstraints,
    processIndexes,
    processTriggers,
    processOverrides,
    processTableLoops,
];
/** Load schema metadata registered via decorators and helper functions. */
export const schemaFromCode = (options = {}) => {
    try {
        const ctx = new ProcessorContext(options);
        const items = getRegisteredItems();
        for (const processor of PROCESSOR_PIPELINE) {
            processor(ctx, items);
        }
        if (ctx.options.overrides && ctx.overrides.length > 0) {
            ctx.tables.push({
                name: ctx.overrideTableName,
                columns: [
                    {
                        name: 'name',
                        tableName: ctx.overrideTableName,
                        primary: true,
                        type: 'character varying',
                        nullable: false,
                        isArray: false,
                        synchronize: true,
                    },
                    {
                        name: 'value',
                        tableName: ctx.overrideTableName,
                        primary: false,
                        type: 'jsonb',
                        nullable: false,
                        isArray: false,
                        synchronize: true,
                    },
                ],
                indexes: [],
                triggers: [],
                constraints: [
                    {
                        type: ConstraintType.PRIMARY_KEY,
                        name: `${ctx.overrideTableName}_pkey`,
                        tableName: ctx.overrideTableName,
                        columnNames: ['name'],
                        synchronize: true,
                    },
                ],
                synchronize: true,
            });
        }
        return ctx.build();
    }
    finally {
        if (options.reset) {
            resetRegisteredItems();
        }
    }
};
