import { type Comparer, type DatabaseOverride, type DatabaseSchema, type IgnoreOptions, type SchemaDiff, type SchemaDiffOptions, type SchemaDiffResult, type SchemaDiffToSqlOptions, type SchemaItem } from './types.js';
export declare const haveEqualColumns: (sourceColumns?: string[], targetColumns?: string[]) => boolean;
export declare const haveEqualOverrides: <T extends {
    override?: DatabaseOverride;
}>(source: T, target: T) => boolean;
export declare const compare: <T extends {
    name: string;
    synchronize: boolean;
    override?: DatabaseOverride;
}>(sources: T[], targets: T[], options: IgnoreOptions | undefined, comparer: Comparer<T>) => SchemaDiff[];
export declare const getSchemaItemId: (item: SchemaItem) => string;
export type NodeOptions<T> = {
    getId: (item: T) => string;
    getChildrenIds: (item: T) => Array<string | undefined>;
};
export declare const topologicalSort: <T>(items: T[], { getId, getChildrenIds }: NodeOptions<T>) => T[];
/** Compute the difference between two database schemas. */
export declare const schemaDiff: (source: DatabaseSchema, target: DatabaseSchema, options?: SchemaDiffOptions) => SchemaDiffResult;
/** Convert a single schema diff item into one or more SQL statements. */
export declare const asSql: (item: SchemaDiff, options?: SchemaDiffToSqlOptions) => string[];
/** Convert schema diffs into SQL statements. */
export declare const schemaDiffToSql: (items: SchemaDiff[], options?: SchemaDiffToSqlOptions) => string[];
/** Convert a single schema diff item into a human-readable summary. */
export declare const asHuman: ({ object, type }: SchemaDiff) => string;
/** Convert schema diffs into human-readable descriptions. */
export declare const schemaDiffToHuman: (items: SchemaDiff[]) => string[];
