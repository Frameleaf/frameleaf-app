import { DefaultNamingStrategy } from './naming.js';
const overrideKey = (type, name) => `${type}:${name}`;
const resolveNamingStrategy = (strategy) => {
    if (strategy && typeof strategy === 'object' && typeof strategy.getName === 'function') {
        return strategy;
    }
    return new DefaultNamingStrategy();
};
const defaultUuidFunction = (version) => (version === 4 ? 'uuidv4()' : 'uuidv7()');
const resolveUuidFactory = (factory) => {
    if (typeof factory === 'string')
        return () => factory;
    return factory ?? defaultUuidFunction;
};
export class BaseContext {
    databaseName;
    schemaName;
    overrideTableName;
    uuidFunctionFactory;
    outputTarget;
    tables = [];
    sequences;
    functions = [];
    enums = [];
    extensions = [];
    parameters = [];
    overrides = [];
    warnings = [];
    namingStrategy;
    constructor(options = {}) {
        this.databaseName = options.databaseName ?? 'postgres';
        this.schemaName = options.schemaName ?? 'public';
        this.overrideTableName = options.overrideTableName ?? 'migration_overrides';
        this.namingStrategy = resolveNamingStrategy(options.namingStrategy);
        this.uuidFunctionFactory = resolveUuidFactory(options.uuidFunction);
        this.outputTarget = options.outputTarget ?? 'javascript';
    }
    getNameFor(item) {
        return this.namingStrategy.getName(item);
    }
    getTableByName(name) {
        return this.tables.find((table) => table.name === name);
    }
    warn(context, message) {
        this.warnings.push(`[${context}] ${message}`);
    }
    build() {
        const overrideMap = new Map();
        for (const override of this.overrides) {
            overrideMap.set(overrideKey(override.value.type, override.value.name), override);
        }
        for (const fn of this.functions) {
            fn.override = overrideMap.get(overrideKey('function', fn.name));
        }
        for (const table of this.tables) {
            for (const index of table.indexes) {
                index.override = overrideMap.get(overrideKey('index', index.name));
            }
            for (const trigger of table.triggers) {
                trigger.override = overrideMap.get(overrideKey('trigger', trigger.name));
            }
        }
        return {
            databaseName: this.databaseName,
            schemaName: this.schemaName,
            tables: this.tables,
            sequences: this.sequences,
            functions: this.functions,
            enums: this.enums,
            extensions: this.extensions,
            parameters: this.parameters,
            overrides: this.overrides,
            warnings: this.warnings,
        };
    }
}
export class ProcessorContext extends BaseContext {
    options;
    classToTable = new WeakMap();
    tableToMetadata = new WeakMap();
    constructor(options = {}) {
        const normalized = {
            ...options,
            createForeignKeyIndexes: options.createForeignKeyIndexes ?? true,
            overrides: options.overrides ?? false,
        };
        super(normalized);
        this.options = normalized;
    }
    getTableByObject(target) {
        return this.classToTable.get(target);
    }
    getTableMetadata(table) {
        const metadata = this.tableToMetadata.get(table);
        if (!metadata) {
            throw new Error(`Table metadata not found for table: ${table.name}`);
        }
        return metadata;
    }
    addTable(table, options, target) {
        this.tables.push(table);
        this.classToTable.set(target, table);
        this.tableToMetadata.set(table, {
            options,
            object: target,
            propertyToColumn: new Map(),
        });
    }
    getColumnByObjectAndPropertyName(target, propertyName) {
        const table = this.getTableByObject(target.constructor);
        if (!table)
            return {};
        const metadata = this.tableToMetadata.get(table);
        if (!metadata)
            return {};
        return {
            table,
            column: metadata.propertyToColumn.get(propertyName),
        };
    }
    addColumn(table, input, propertyName) {
        const definedEntries = Object.entries(input).filter(([, value]) => value !== undefined);
        const column = Object.fromEntries(definedEntries);
        table.columns.push(column);
        this.getTableMetadata(table).propertyToColumn.set(propertyName, column);
    }
    onMissingTable(context, targetOrName, propertyName) {
        const label = typeof targetOrName === 'string'
            ? targetOrName
            : targetOrName.constructor.name + (propertyName ? `.${String(propertyName)}` : '');
        throw new Error(`[${context}] Unable to find table (${label})`);
    }
    onMissingColumn(context, targetOrName, propertyName) {
        const label = typeof targetOrName === 'string'
            ? targetOrName
            : targetOrName.constructor.name + (propertyName ? `.${String(propertyName)}` : '');
        throw new Error(`[${context}] Unable to find column (${label})`);
    }
}
export class ReaderContext extends BaseContext {
    options;
    constructor(options = {}) {
        super(options);
        this.options = options;
    }
}
