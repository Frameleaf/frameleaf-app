import { Kysely } from 'kysely';
import type { DatabaseConnectionParams, DatabaseSchema, UuidFunctionFactory } from './types.js';
export type UuidFactoryResolver = (info: {
    db: string;
    major: string;
}) => UuidFunctionFactory;
export type MigratorOptions = {
    connectionParams: DatabaseConnectionParams;
    allowUnorderedMigrations?: boolean;
    migrationFolder: string;
    uuidFactory?: UuidFactoryResolver;
    desiredSchema?: () => DatabaseSchema | Promise<DatabaseSchema>;
};
export declare class Migrator {
    #private;
    constructor(options: MigratorOptions);
    getDatabase(): Kysely<unknown>;
    runMigrations(): Promise<void>;
    revert(sourceFolder: string): Promise<void>;
    generate({ dist, targetPath, withComments, }: {
        dist: string;
        targetPath: string;
        withComments: boolean;
    }): Promise<void>;
    create(path: string, up: string[], down: string[]): void;
    destroy(): Promise<void>;
}
