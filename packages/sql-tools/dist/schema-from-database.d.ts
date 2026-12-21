import { type DatabaseSchema, type SchemaFromDatabaseOptions } from './types.js';
/** Inspect a live PostgreSQL 19 database catalog and return its structured DatabaseSchema. */
export declare const schemaFromDatabase: (options?: SchemaFromDatabaseOptions) => Promise<DatabaseSchema>;
