import type { BaseContext } from './context.js';
import { type ColumnChanges, type ColumnValue, type DatabaseColumn, type DatabaseConstraint, type DatabaseExtension, type DatabaseFunction, type DatabaseIndex, type DatabaseParameter, type DatabaseSequence, type DatabaseTrigger, type OutputTarget, type SchemaDiff, type SchemaItem } from './types.js';
export declare const fromColumnValue: (columnValue?: ColumnValue) => string | undefined | null;
export declare const getColumnType: (column: DatabaseColumn) => string;
export declare const isDefaultEqual: (source: DatabaseColumn, target: DatabaseColumn) => boolean;
export declare const getColumnModifiers: (column: DatabaseColumn) => string;
export declare const asColumnComment: (tableName: string, columnName: string, comment: string) => string;
export declare const asColumnList: (columns: string[]) => string;
export declare const asJsonString: (input: unknown, options: {
    outputTarget: OutputTarget;
}) => string;
export declare const asRenameKey: (values: Array<string | boolean | number | undefined>) => string;
export declare function normalizeIndexSql(value: string): string;
export declare function normalizeIndexSql(value: undefined): undefined;
export declare function normalizeIndexSql(value: string | undefined): string | undefined;
export declare const sequenceDiffSql: (item: SchemaItem) => string | undefined;
/**
 * Computes sequence creation/alteration/ownership/drop diffs.
 * Owned sequences are created before defaults and bound after tables;
 * identity columns create their own sequence automatically.
 */
export declare const sequenceDiff: (source: DatabaseSequence[] | undefined, target: DatabaseSequence[] | undefined, tableChanges: SchemaDiff[]) => {
    before: SchemaDiff[];
    after: SchemaDiff[];
};
export declare const asColumnAdd: (column: DatabaseColumn) => string;
export declare const asColumnAlter: (tableName: string, columnName: string, changes: ColumnChanges) => string[];
export declare const asConstraintBody: (constraint: DatabaseConstraint) => string;
export declare const asExtensionCreate: (extension: DatabaseExtension) => string;
export declare const asExtensionDrop: (extensionName: string) => string;
export declare const asFunctionCreate: (fn: DatabaseFunction) => string;
export declare const asFunctionDrop: (functionName: string) => string;
export declare const asIndexCreate: (index: DatabaseIndex) => string;
export declare const asTriggerCreate: (trigger: DatabaseTrigger) => string;
export declare const asTriggerDrop: (tableName: string, triggerName: string) => string;
export declare const asParameterSet: (parameter: DatabaseParameter) => string;
export declare const asParameterReset: (databaseName: string, parameterName: string) => string;
export declare const transformSchemaItem: (ctx: BaseContext, item: SchemaItem) => string[];
