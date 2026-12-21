import { DefaultNamingStrategy } from './naming.js';
import type {
  BaseContextOptions,
  DatabaseColumn,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseFunction,
  DatabaseOverride,
  DatabaseParameter,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  NamingInterface,
  NamingItem,
  OutputTarget,
  OverrideType,
  SchemaFromCodeOptions,
  SchemaFromDatabaseOptions,
  TableOptions,
  UuidFunctionFactory,
} from './types.js';

const overrideKey = (type: OverrideType, name: string): string => `${type}:${name}`;

const resolveNamingStrategy = (strategy?: 'default' | NamingInterface): NamingInterface => {
  if (strategy && typeof strategy === 'object' && typeof strategy.getName === 'function') {
    return strategy;
  }
  return new DefaultNamingStrategy();
};

const defaultUuidFunction: UuidFunctionFactory = (version) => (version === 4 ? 'uuidv4()' : 'uuidv7()');

const resolveUuidFactory = (factory?: string | UuidFunctionFactory): UuidFunctionFactory => {
  if (typeof factory === 'string') return () => factory;
  return factory ?? defaultUuidFunction;
};

export class BaseContext {
  databaseName: string;
  schemaName: string;
  overrideTableName: string;
  uuidFunctionFactory: UuidFunctionFactory;
  outputTarget: OutputTarget;
  tables: DatabaseTable[] = [];
  sequences?: DatabaseSequence[];
  functions: DatabaseFunction[] = [];
  enums: DatabaseEnum[] = [];
  extensions: DatabaseExtension[] = [];
  parameters: DatabaseParameter[] = [];
  overrides: DatabaseOverride[] = [];
  warnings: string[] = [];

  private readonly namingStrategy: NamingInterface;

  constructor(options: BaseContextOptions = {}) {
    this.databaseName = options.databaseName ?? 'postgres';
    this.schemaName = options.schemaName ?? 'public';
    this.overrideTableName = options.overrideTableName ?? 'migration_overrides';
    this.namingStrategy = resolveNamingStrategy(options.namingStrategy);
    this.uuidFunctionFactory = resolveUuidFactory(options.uuidFunction);
    this.outputTarget = options.outputTarget ?? 'javascript';
  }

  getNameFor(item: NamingItem): string {
    return this.namingStrategy.getName(item);
  }

  getTableByName(name: string): DatabaseTable | undefined {
    return this.tables.find((table) => table.name === name);
  }

  warn(context: string, message: string): void {
    this.warnings.push(`[${context}] ${message}`);
  }

  build(): DatabaseSchema {
    const overrideMap = new Map<string, DatabaseOverride>();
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

export type TableMetadata = {
  options: TableOptions;
  object: Function;
  propertyToColumn: Map<string | symbol, DatabaseColumn>;
};

export class ProcessorContext extends BaseContext {
  readonly options: SchemaFromCodeOptions;
  readonly classToTable = new WeakMap<Function, DatabaseTable>();
  readonly tableToMetadata = new WeakMap<DatabaseTable, TableMetadata>();

  constructor(options: SchemaFromCodeOptions = {}) {
    const normalized: SchemaFromCodeOptions = {
      ...options,
      createForeignKeyIndexes: options.createForeignKeyIndexes ?? true,
      overrides: options.overrides ?? false,
    };
    super(normalized);
    this.options = normalized;
  }

  getTableByObject(target: Function): DatabaseTable | undefined {
    return this.classToTable.get(target);
  }

  getTableMetadata(table: DatabaseTable): TableMetadata {
    const metadata = this.tableToMetadata.get(table);
    if (!metadata) {
      throw new Error(`Table metadata not found for table: ${table.name}`);
    }
    return metadata;
  }

  addTable(table: DatabaseTable, options: TableOptions, target: Function): void {
    this.tables.push(table);
    this.classToTable.set(target, table);
    this.tableToMetadata.set(table, {
      options,
      object: target,
      propertyToColumn: new Map(),
    });
  }

  getColumnByObjectAndPropertyName(
    target: object,
    propertyName: string | symbol,
  ): { table?: DatabaseTable; column?: DatabaseColumn } {
    const table = this.getTableByObject(target.constructor);
    if (!table) return {};
    const metadata = this.tableToMetadata.get(table);
    if (!metadata) return {};
    return {
      table,
      column: metadata.propertyToColumn.get(propertyName),
    };
  }

  addColumn(table: DatabaseTable, input: DatabaseColumn, propertyName: string | symbol): void {
    const definedEntries = Object.entries(input).filter(([, value]) => value !== undefined);
    const column = Object.fromEntries(definedEntries) as DatabaseColumn;
    table.columns.push(column);
    this.getTableMetadata(table).propertyToColumn.set(propertyName, column);
  }

  onMissingTable(context: string, targetOrName: string | object, propertyName?: symbol | string): never {
    const label =
      typeof targetOrName === 'string'
        ? targetOrName
        : targetOrName.constructor.name + (propertyName ? `.${String(propertyName)}` : '');
    throw new Error(`[${context}] Unable to find table (${label})`);
  }

  onMissingColumn(context: string, targetOrName: string | object, propertyName?: symbol | string): never {
    const label =
      typeof targetOrName === 'string'
        ? targetOrName
        : targetOrName.constructor.name + (propertyName ? `.${String(propertyName)}` : '');
    throw new Error(`[${context}] Unable to find column (${label})`);
  }
}

export class ReaderContext extends BaseContext {
  readonly options: SchemaFromDatabaseOptions;

  constructor(options: SchemaFromDatabaseOptions = {}) {
    super(options);
    this.options = options;
  }
}
