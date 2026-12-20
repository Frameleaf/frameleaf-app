import type { BaseContextOptions, DatabaseColumn, DatabaseEnum, DatabaseExtension, DatabaseFunction, DatabaseOverride, DatabaseParameter, DatabaseSchema, DatabaseSequence, DatabaseTable, NamingItem, OutputTarget, SchemaFromCodeOptions, SchemaFromDatabaseOptions, TableOptions, UuidFunctionFactory } from './types.js';
export declare class BaseContext {
    databaseName: string;
    schemaName: string;
    overrideTableName: string;
    uuidFunctionFactory: UuidFunctionFactory;
    outputTarget: OutputTarget;
    tables: DatabaseTable[];
    sequences?: DatabaseSequence[];
    functions: DatabaseFunction[];
    enums: DatabaseEnum[];
    extensions: DatabaseExtension[];
    parameters: DatabaseParameter[];
    overrides: DatabaseOverride[];
    warnings: string[];
    private readonly namingStrategy;
    constructor(options?: BaseContextOptions);
    getNameFor(item: NamingItem): string;
    getTableByName(name: string): DatabaseTable | undefined;
    warn(context: string, message: string): void;
    build(): DatabaseSchema;
}
export type TableMetadata = {
    options: TableOptions;
    object: Function;
    propertyToColumn: Map<string | symbol, DatabaseColumn>;
};
export declare class ProcessorContext extends BaseContext {
    readonly options: SchemaFromCodeOptions;
    readonly classToTable: WeakMap<Function, DatabaseTable>;
    readonly tableToMetadata: WeakMap<DatabaseTable, TableMetadata>;
    constructor(options?: SchemaFromCodeOptions);
    getTableByObject(target: Function): DatabaseTable | undefined;
    getTableMetadata(table: DatabaseTable): TableMetadata;
    addTable(table: DatabaseTable, options: TableOptions, target: Function): void;
    getColumnByObjectAndPropertyName(target: object, propertyName: string | symbol): {
        table?: DatabaseTable;
        column?: DatabaseColumn;
    };
    addColumn(table: DatabaseTable, input: DatabaseColumn, propertyName: string | symbol): void;
    onMissingTable(context: string, targetOrName: string | object, propertyName?: symbol | string): never;
    onMissingColumn(context: string, targetOrName: string | object, propertyName?: symbol | string): never;
}
export declare class ReaderContext extends BaseContext {
    readonly options: SchemaFromDatabaseOptions;
    constructor(options?: SchemaFromDatabaseOptions);
}
