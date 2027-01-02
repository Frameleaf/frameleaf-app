import { isIP } from 'node:net';
import { posix } from 'node:path';
import { Docker, environment, mounts, type Container } from './docker.js';
import { Refusal, digest, type Source, type SourceFence, type Mount } from './contracts.js';
import { readGalleryPreview, readImportShape } from './gallery-preview.js';

// Recognised by repository name on any registry or owner (forks, mirrors, Docker Hub). Compatibility is
// decided by the version the running server reports, never by the image name.
// Noodle Gallery, an Immich fork, publishes open-noodle/gallery-server and gallery-ml.
const REPOSITORY = (names: string, noodle: string) =>
  new RegExp(
    `^(?:[a-z0-9.-]+(?::\\d+)?\\/)?(?:(?:[a-z0-9._-]+\\/)*immich-(?:${names})|open-noodle\\/gallery-(?:${noodle}))(?::|@)`,
    'i',
  );
const OFFICIAL = REPOSITORY('server|microservices', 'server');
const WORKER = REPOSITORY('server|microservices|machine-learning', 'server|ml');
const FRAMELEAF_SERVER = /^(?:[a-z0-9.-]+(?::\d+)?\/)?(?:[a-z0-9._-]+\/)*frameleaf-server(?::|@)/i;
const FRAMELEAF_WORKER = /^(?:[a-z0-9.-]+(?::\d+)?\/)?(?:[a-z0-9._-]+\/)*frameleaf-(?:server|machine-learning)(?::|@)/i;
// Gallery releases before 5.9 keep their own migrations in kysely_migrations, so the image also marks Gallery.
const GALLERY = /^(?:[a-z0-9.-]+(?::\d+)?\/)?open-noodle\/gallery-server(?::|@)/i;
export const isSourceServer = (image: string) => OFFICIAL.test(image);
/** An unmanaged Frameleaf server container (not already owned by a Manager, not LAN discovery, not a one-off helper). */
export function isExistingFrameleafServer(c: Container): boolean {
  if (!FRAMELEAF_SERVER.test(c.Config.Image)) return false;
  const labels = c.Config.Labels ?? {};
  if (labels['app.frameleaf.manager'] || labels['app.frameleaf.manager.import'] || labels['app.frameleaf.manager.restore'])
    return false;
  if (labels['com.docker.compose.oneoff'] === 'True') return false;
  if (labels['com.docker.compose.service'] === 'frameleaf-lan-discovery') return false;
  if ([...(c.Config.Entrypoint ?? []), ...(c.Config.Cmd ?? [])].some((part) => part.includes('frameleaf-lan-discovery')))
    return false;
  return true;
}
const publishedPort = (c: Container, port: number): number | null => {
  const value = Number(c.HostConfig?.PortBindings?.[`${port}/tcp`]?.[0]?.HostPort);
  return value > 0 ? value : null;
};
/** Internal TCP port the server listens on: FRAMELEAF_PORT (Frameleaf only), IMMICH_PORT, else 2283. */
function listenerPort(env: Record<string, string | undefined>, frameleaf = false): number {
  const rawPort = (frameleaf ? env.FRAMELEAF_PORT : undefined) ?? env.IMMICH_PORT ?? '';
  return /^\d{1,5}$/.test(rawPort) && Number(rawPort) <= 65535 ? Number(rawPort) : 2283;
}
/** Where the server listens inside its own container: PORT and HOST env vars, else defaults. */
export function versionUrl(env: Record<string, string | undefined>, frameleaf = false): string {
  const port = listenerPort(env, frameleaf);
  const host = (frameleaf ? env.FRAMELEAF_HOST : undefined) ?? env.IMMICH_HOST ?? '';
  const address = ['', '0.0.0.0', '::', '[::]'].includes(host) || !isIP(host) ? '127.0.0.1' : isIP(host) === 6 ? `[${host}]` : host;
  return `http://${address}:${port}/api/server/version`;
}
const SECRETS = [
  'DB_URL',
  'DB_HOSTNAME',
  'DB_PORT',
  'DB_USERNAME',
  'DB_PASSWORD',
  'DB_DATABASE_NAME',
  'FRAMELEAF_CONFIG_FILE',
  'IMMICH_CONFIG_FILE',
];
export const COMPATIBLE_SETTINGS = [
  'ffmpeg',
  'image',
  'job',
  'library',
  'logging',
  'machineLearning',
  'map',
  'metadata',
  'newVersionCheck',
  'notifications',
  'passwordLogin',
  'reverseGeocoding',
  'server',
  'storageTemplate',
  'trash',
  'user',
  'backup',
  // Immich 2.x/3.x keys Frameleaf's server reads unchanged.
  'integrityChecks',
  'nightlyTasks',
  'oauth',
  'templates',
  'theme',
];
export const unsupportedSettings = (settings: Record<string, unknown> | null) =>
  Object.keys(settings ?? {}).filter((k) => !COMPATIBLE_SETTINGS.includes(k));
const SECRET_KEY = /secret|password|token|api[_-]?key/i;
export const MASKED = '[unchanged]';
/** Secret values never reach the settings editor; saving the placeholder keeps the source value. */
export function maskSettings(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => maskSettings(item, key));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskSettings(v, k)]));
  return SECRET_KEY.test(key) && typeof value === 'string' && value ? MASKED : value;
}
export function unmaskSettings(value: unknown, original: unknown, key = ''): unknown {
  if (value === MASKED && SECRET_KEY.test(key)) {
    if (typeof original !== 'string') throw new Refusal('masked_secret_missing');
    return original;
  }
  if (Array.isArray(value))
    return value.map((item, i) => unmaskSettings(item, Array.isArray(original) ? original[i] : undefined, key));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, unmaskSettings(v, (original as Record<string, unknown> | undefined)?.[k], k)]),
    );
  return value;
}
export function sourceFingerprint(containers: Container[]): string {
  // Docker returns Mounts (and aliases) in no fixed order: sort every unordered list before hashing.
  // Env, Cmd and Entrypoint keep their order; it is meaningful.
  const sorted = <T>(items: T[], key: (item: T) => string) => [...items].sort((a, b) => key(a).localeCompare(key(b)));
  return digest(
    sorted(containers, (c) => c.Id).map((c) => ({
      id: c.Id,
      image: c.Image,
      config: c.Config,
      mounts: sorted(c.Mounts, (m) => JSON.stringify([m.Destination, m.Type, m.Source, m.Name ?? ''])),
      host: c.HostConfig,
      // Addresses change when a container stops; attachment names and aliases are configuration.
      networks: Object.fromEntries(
        sorted(Object.entries(c.NetworkSettings.Networks), ([name]) => name).map(([name, network]) => [
          name,
          { aliases: sorted(network.Aliases ?? [], (alias) => alias) },
        ]),
      ),
    })),
  );
}
export function databaseCandidates(app: Container, all: Container[], host: string): Container[] {
  return all.filter(
    (c) =>
      c.Id !== app.Id &&
      Object.entries(app.NetworkSettings.Networks).some(([network]) => {
        const target = c.NetworkSettings.Networks[network];
        return (
          target &&
          [target.IPAddress, c.Name.replace(/^\//, ''), ...(target.Aliases ?? []), ...(target.DNSNames ?? [])].includes(
            host,
          )
        );
      }),
  );
}
export function mediaMappings(app: Container, mediaRoot: string, externalPaths: string[]): Mount[] {
  const required = [mediaRoot, ...externalPaths];
  const result = mounts(app).filter((m) =>
    required.some((path) => path === m.target || path.startsWith(`${m.target}/`) || m.target.startsWith(`${path}/`)),
  );
  for (const path of required)
    if (!result.some((m) => path === m.target || path.startsWith(`${m.target}/`)))
      throw new Refusal('unmounted_media_path');
  for (const m of result) {
    if (
      !m.source ||
      m.target === '/' ||
      m.target === '/var/run' ||
      m.target.includes('docker.sock') ||
      posix.normalize(m.target) !== m.target ||
      m.source.includes('\n')
    )
      throw new Refusal('unsafe_media_mapping');
    const actual = app.Mounts.find((a) => a.Destination === m.target)!;
    if (actual.Propagation && !['rprivate', ''].includes(actual.Propagation))
      throw new Refusal('unsupported_mount_propagation');
  }
  return result;
}
export class Discovery {
  constructor(private docker: Docker) {}
  async list(): Promise<{ sources: Source[]; existingServers: Source[]; refused: { id: string; code: string }[] }> {
    const containers = await this.docker.inventory(),
      sources: Source[] = [],
      existingServers: Source[] = [],
      refused: { id: string; code: string }[] = [];
    const seen = new Set<string>();
    for (const app of containers.filter((c) => OFFICIAL.test(c.Config.Image) && c.State.Running)) {
      const project = app.Config.Labels?.['com.docker.compose.project'] ?? app.Id;
      if (seen.has(project)) continue;
      seen.add(project);
      try {
        sources.push(await this.inspect(app, containers));
      } catch (error) {
        refused.push({ id: app.Id, code: error instanceof Refusal ? error.code : 'source_inspection_failed' });
      }
    }
    const seenFrameleaf = new Set<string>();
    for (const app of containers.filter((c) => isExistingFrameleafServer(c) && c.State.Running)) {
      const project = app.Config.Labels?.['com.docker.compose.project'] ?? app.Id;
      if (seenFrameleaf.has(project)) continue;
      seenFrameleaf.add(project);
      try {
        existingServers.push(await this.inspect(app, containers));
      } catch (error) {
        refused.push({ id: app.Id, code: error instanceof Refusal ? error.code : 'source_inspection_failed' });
      }
    }
    return { sources, existingServers, refused };
  }
  async inspect(app: Container, containers: Container[]): Promise<Source> {
    const frameleaf = isExistingFrameleafServer(app);
    const env = environment(app);
    for (const key of SECRETS)
      if (env[`${key}_FILE`]) {
        if (env[key]) throw new Refusal('ambiguous_credential_reference');
        env[key] = (await this.docker.readFile(app.Id, env[`${key}_FILE`])).trimEnd();
      }
    const url = env.DB_URL ? new URL(env.DB_URL) : null;
    if (url && !['postgres:', 'postgresql:'].includes(url.protocol)) throw new Refusal('unsupported_database_url');
    if (url?.search) throw new Refusal('unsupported_database_connection_options');
    const host = url?.hostname ?? env.DB_HOSTNAME ?? 'database';
    const candidates = databaseCandidates(app, containers, host);
    if (candidates.length !== 1) throw new Refusal('database_connection_ambiguous');
    const dbContainer = candidates[0];
    const database = {
      container: dbContainer.Id,
      host,
      port: Number(url?.port || env.DB_PORT || 5432),
      // Only DB_URL parts are percent-encoded; plain DB_* values are used as-is, as Immich does.
      name: url?.pathname.slice(1) ? decodeURIComponent(url.pathname.slice(1)) : env.DB_DATABASE_NAME || (frameleaf ? 'frameleaf' : 'immich'),
      user: url?.username ? decodeURIComponent(url.username) : env.DB_USERNAME || 'postgres',
      password: url?.password ? decodeURIComponent(url.password) : env.DB_PASSWORD || '',
    };
    // Any port: Manager reaches the database from inside its own container or on its network.
    if (!Number.isInteger(database.port) || database.port < 1 || database.port > 65535 || !database.password)
      throw new Refusal('unsupported_database_connection');
    const facts = JSON.parse(
      await this.docker.sql(
        database,
        `SELECT json_build_object(
      'postgres', json_build_object('version', current_setting('server_version'), 'major', current_setting('server_version_num')::int / 10000,
        'identity', (SELECT system_identifier::text FROM pg_control_system()) || ':' || current_database(),
        'extensions', (SELECT json_agg(json_build_object('name',extname,'version',extversion) ORDER BY extname) FROM pg_extension)),
      'summary', json_build_object('users', (SELECT count(*) FROM public.user), 'assets', (SELECT count(*) FROM public.asset),
        'albums', (SELECT count(*) FROM public.album), 'databaseBytes', pg_database_size(current_database())),
      'settings', (SELECT value FROM public.system_metadata WHERE key='system-config'),
      'noodle', to_regclass('public.gallery_migrations') IS NOT NULL,
      'paths', (SELECT coalesce(json_agg(path), '[]') FROM public.library CROSS JOIN LATERAL unnest("importPaths") path));`,
      ),
    );
    const version = (
      await this.docker
        .node(
          app.Id,
          frameleaf
            ? `fetch(process.argv[1],{headers:{'x-gallery-app':'frameleaf-manager'}}).then(r=>{if(!r.ok)throw Error();return r.json()}).then(v=>process.stdout.write('v'+v.major+'.'+v.minor+'.'+v.patch+(v.prereleaseName?'-'+v.prereleaseName:''))).catch(()=>process.exit(1))`
            : `fetch(process.argv[1],{headers:{'x-gallery-app':'frameleaf-manager'}}).then(r=>{if(!r.ok)throw Error();return r.json()}).then(v=>process.stdout.write('v'+v.major+'.'+v.minor+'.'+v.patch)).catch(()=>process.exit(1))`,
          [versionUrl(env, frameleaf)],
        )
        .catch(() => {
          throw new Refusal('source_version_unreachable');
        })
    ).trim();
    if (!(frameleaf ? /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/ : /^v\d+\.\d+\.\d+$/).test(version))
      throw new Refusal('unknown_source_version');
    const project = app.Config.Labels?.['com.docker.compose.project'] ?? null;
    const workers = containers.filter(
      (c) =>
        (frameleaf
          ? (FRAMELEAF_WORKER.test(c.Config.Image) || WORKER.test(c.Config.Image)) && !c.Config.Labels?.['app.frameleaf.manager']
          : WORKER.test(c.Config.Image)) &&
        (project
          ? c.Config.Labels?.['com.docker.compose.project'] === project
          : c.Id === app.Id || databaseCandidates(c, [dbContainer], host).length === 1),
    );
    if (!workers.some((c) => c.Id === app.Id)) workers.push(app);
    const configFile = frameleaf ? env.FRAMELEAF_CONFIG_FILE || env.IMMICH_CONFIG_FILE : env.IMMICH_CONFIG_FILE;
    const settings = configFile
      ? JSON.parse(await this.docker.readFile(app.Id, configFile))
      : (facts.settings ?? null);
    if (settings && (typeof settings !== 'object' || Array.isArray(settings)))
      throw new Refusal('invalid_source_settings');
    const mediaRoot =
      (frameleaf ? env.FRAMELEAF_MEDIA_LOCATION : undefined) ??
      env.IMMICH_MEDIA_LOCATION ??
      (app.Mounts.some((m) => m.Destination === '/data') ? '/data' : '/usr/src/app/upload');
    const mappings = mediaMappings(app, mediaRoot, facts.paths);
    // DB volumes, secret files and host sockets are never carried across as media mounts.
    if (mappings.some((m) => mounts(dbContainer).some((d) => m.type === d.type && m.source === d.source)))
      throw new Refusal('database_and_media_overlap');
    const product = frameleaf ? 'Frameleaf' : facts.noodle || GALLERY.test(app.Config.Image) ? 'Noodle Gallery' : 'Immich';
    // FL-1742: counted now, so the review shows what comes across before anything is stopped. FL-1752: without a
    // readable structure there is no preview here, and reviewedSource refuses the import before Gallery is stopped.
    const gallery =
      product === 'Noodle Gallery'
        ? await readGalleryPreview((statement) => this.docker.sql(database, statement, 60_000)).catch(() => undefined)
        : undefined;
    const importShape = frameleaf
      ? undefined
      : await readImportShape((statement) => this.docker.sql(database, statement, 60_000)).catch(() => undefined);
    return {
      id: app.Id,
      app: app.Id,
      project,
      // Gallery reports its own release (5.x) only to clients sending x-gallery-app, as the version check does;
      // the importer reads its Immich base from the migration ledger.
      product,
      ...(gallery && { gallery }),
      ...(importShape && { importShape }),
      ...(frameleaf && {
        port: publishedPort(app, listenerPort(env, true)),
        ml: workers.some((c) => /machine-learning/i.test(c.Config.Image)),
      }),
      version,
      image: app.Image,
      workers: workers.map((c) => c.Id),
      database,
      mounts: mappings,
      environment: Object.fromEntries(
        [
          ['TZ', env.TZ],
          ['FRAMELEAF_MEDIA_LOCATION', (frameleaf ? env.FRAMELEAF_MEDIA_LOCATION : undefined) ?? env.IMMICH_MEDIA_LOCATION],
          ['FRAMELEAF_LOG_LEVEL', (frameleaf ? env.FRAMELEAF_LOG_LEVEL : undefined) ?? env.IMMICH_LOG_LEVEL],
        ].filter((pair): pair is [string, string] => !!pair[1]),
      ),
      settings,
      settingsAuthority: configFile ? 'file' : 'database',
      unsupportedSettings: frameleaf ? [] : unsupportedSettings(settings),
      fingerprint: sourceFingerprint([...workers, dbContainer]),
      platform: app.Config.Labels?.['net.unraid.docker.managed'] ? 'unraid' : 'docker',
      postgres: facts.postgres,
      summary: facts.summary,
      restart: Object.fromEntries(workers.map((c) => [c.Id, c.HostConfig.RestartPolicy])),
    };
  }
  async revalidate(source: Source | SourceFence, fencing = false): Promise<void> {
    const all = await this.docker.inventory();
    const ids = 'containers' in source ? source.containers : [...source.workers, source.database.container];
    if ('containers' in source && (
      !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
      !Array.isArray(source.workers) || !source.workers.length || new Set(source.workers).size !== source.workers.length ||
      source.workers.some((id) => !ids.includes(id) || !source.restart?.[id])
    )) throw new Refusal('source_changed_review_again');
    const relevant = ids.map((id) => all.find((c) => c.Id === id));
    if (relevant.some((c) => !c)) throw new Refusal('source_changed_review_again');
    const normalized = (relevant as Container[]).map((c) => {
      const original = source.restart[c.Id];
      if ('containers' in source && !fencing && source.workers.includes(c.Id) &&
        digest(original) !== digest(c.HostConfig.RestartPolicy)) throw new Refusal('source_changed_review_again');
      if (!fencing || !original) return c;
      if (c.HostConfig.RestartPolicy.Name !== 'no' && digest(c.HostConfig.RestartPolicy) !== digest(original))
        throw new Refusal('source_changed_review_again');
      return { ...c, HostConfig: { ...c.HostConfig, RestartPolicy: original } };
    });
    if (sourceFingerprint(normalized) !== source.fingerprint) throw new Refusal('source_changed_review_again');
  }
}
