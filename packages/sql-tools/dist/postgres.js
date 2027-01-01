import { parse as parseConnectionString } from 'pg-connection-string';
import postgres from 'postgres';
import { DatabaseSslMode, } from './types.js';
const VALID_SSL_STRINGS = new Set(['require', 'allow', 'prefer', 'verify-full']);
export const isPostgresSsl = (ssl) => typeof ssl !== 'string' || VALID_SSL_STRINGS.has(ssl);
export const asPostgresConfig = (params) => {
    if (params.connectionType === 'parts') {
        return {
            host: params.host,
            port: params.port,
            username: params.username,
            password: params.password,
            database: params.database,
            ssl: params.ssl === DatabaseSslMode.Disable ? false : params.ssl,
        };
    }
    const parsed = parseConnectionString(params.url);
    if (parsed.ssl !== undefined && !isPostgresSsl(parsed.ssl)) {
        throw new Error(`Invalid ssl option: ${parsed.ssl}`);
    }
    return {
        host: parsed.host ?? undefined,
        port: parsed.port ? Number(parsed.port) : undefined,
        username: parsed.user,
        password: parsed.password,
        database: parsed.database ?? undefined,
        ssl: parsed.ssl,
    };
};
export const createPostgres = (options = {}) => {
    const { connection = {
        connectionType: 'url',
        url: 'postgres://postgres:postgres@localhost:5432/postgres',
    }, maxConnections = 10, timeZone = 'UTC', dateStyle = 'ISO', convertToJsDate = true, convertBigIntToNumber = true, connectTimeoutSeconds = 10, idleTimeoutSeconds = 30, lockTimeoutMs = 5_000, statementTimeoutMs = 600_000, idleTransactionTimeoutMs = 60_000, onNotice, onClose, } = options;
    const config = asPostgresConfig(connection);
    const types = {};
    if (convertToJsDate) {
        types.date = {
            to: 1184,
            from: [1082, 1114, 1184],
            serialize: (value) => (value instanceof Date ? value.toISOString() : value),
            parse: (value) => new Date(value),
        };
    }
    if (convertBigIntToNumber) {
        types.bigint = {
            to: 20,
            from: [20, 1700],
            parse: (value) => Number.parseInt(value, 10),
            serialize: (value) => value.toString(),
        };
    }
    return postgres({
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        database: config.database,
        ssl: config.ssl,
        max: maxConnections,
        idle_timeout: idleTimeoutSeconds,
        connect_timeout: connectTimeoutSeconds,
        connection: {
            TimeZone: timeZone,
            DateStyle: dateStyle,
            lock_timeout: lockTimeoutMs,
            statement_timeout: statementTimeoutMs,
            idle_in_transaction_session_timeout: idleTransactionTimeoutMs,
        },
        types,
        onnotice: onNotice,
        onclose: onClose,
    });
};
