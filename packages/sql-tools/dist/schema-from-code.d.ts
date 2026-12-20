import { type DatabaseSchema, type SchemaFromCodeOptions } from './types.js';
/** Load schema metadata registered via decorators and helper functions. */
export declare const schemaFromCode: (options?: SchemaFromCodeOptions) => DatabaseSchema;
