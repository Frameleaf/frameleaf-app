import { readFile, readdir, writeFile, mkdir, realpath, statfs, access } from 'node:fs/promises';
import { constants, realpathSync } from 'node:fs';
import { totalmem } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { load } from 'js-yaml';
import { z } from 'zod';
import { Refusal, imageDigest, type Installation, type Mount, type NasManifest, type Source } from './contracts.js';
import type { VerifiedRelease } from './releases.js';
import { atomicJson, atomicSecret } from './files.js';
import { command, environment, type Container } from './docker.js';
import { folderDetail } from './host-paths.js';
import { UNRAID_ICON, containerName } from './dockerman.js';
import { managerPlatform } from './server-check.js';
import { importsFolder } from './mounts.js';
import { sameFiles } from './folders.js';

export type Acceleration = 'cpu' | 'cuda' | 'rocm' | 'openvino';
/** A card bound to the loaded NVIDIA driver. Docker's nvidia runtime alone proves neither, and reserving a GPU then stops the stack from starting. */
async function hasNvidiaCard(sys: string): Promise<boolean> {
  return (await readdir(join(sys, 'bus/pci/drivers/nvidia')).catch(() => []))
    .some((node) => /^[a-f0-9]{4}:[a-f0-9]{2}:[a-f0-9]{2}\.[0-7]$/i.test(node));
}
/** Match hwaccel.transcoding.yml; video acceleration does not require an ML variant or AMD's KFD. */
export async function detectTranscoding(
  sys = '/sys',
  runtimes = () => command('docker', ['info', '--format', '{{json .Runtimes}}'], { timeout: 10_000 }),
): Promise<Record<string, unknown>> {
  const nvidia = await hasNvidiaCard(sys);
  let unknown = false; // #1954: a card is there but `docker info` failed, so whether Docker can use it is not known
  const docker = nvidia ? await runtimes().then((value) => JSON.parse(value || '{}') ?? {}, () => ((unknown = true), {})) : {};
  if (nvidia && Object.hasOwn(docker, 'nvidia')) return {
    deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: ['gpu', 'compute', 'video'] }] } } },
  };
  const nodes = (await readdir(join(sys, 'class/drm')).catch(() => [])).filter((node) => /^renderD\d+$/.test(node));
  const vendors = await Promise.all(nodes.map((node) => readFile(join(sys, 'class/drm', node, 'device/vendor'), 'utf8')
    .then((value) => value.trim(), () => '')));
  return {
    ...(unknown ? { nvidiaUnknown: true } : {}),
    ...(vendors.some((vendor) => vendor === '0x8086' || vendor === '0x1002') ? { devices: ['/dev/dri:/dev/dri'] } : {}),
  };
}

/** Refresh saved installations too; starting an older stack must not retain missing or stale GPU mappings. */
// `up --wait` rejects a disabled healthcheck on some Compose releases (Unraid); report healthy once running.
const LAN_DISCOVERY_HEALTHCHECK = { test: ['CMD', 'node', '-e', ''], interval: '30s', timeout: '10s', retries: 3 };
export async function configureUnraidCompose(directory: string, hardware?: Record<string, unknown>): Promise<void> {
  const path = join(directory, 'compose.json');
  const compose = JSON.parse(await readFile(path, 'utf8'));
  if (!/^frameleaf-[a-f0-9]{12}$/.test(compose.name)) throw new Refusal('invalid_managed_project');
  for (const [name, service] of Object.entries(compose.services) as [string, any][]) {
    if (service.labels?.['app.frameleaf.manager'] !== compose.name.slice(10)) throw new Refusal('invalid_managed_project');
    service.labels = { ...service.labels, 'net.unraid.docker.managed': 'dockerman', 'net.unraid.docker.icon': UNRAID_ICON,
      ...(name === 'frameleaf-server' ? { 'net.unraid.docker.webui': 'http://[IP]:[PORT:2283]' } : {}) };
  }
  // Saved projects from earlier releases still disable it; resumes and restarts reuse compose.json.
  const lan = compose.services['frameleaf-lan-discovery'];
  if (lan) lan.healthcheck = LAN_DISCOVERY_HEALTHCHECK;
  const detected: any = hardware ?? await detectTranscoding();
  // Without the reservation the saved CUDA image starts and runs on the processor, until the next update or settings change.
  // A failed `docker info` (nvidiaUnknown) keeps it: the stack's label still says CUDA, so nothing would put it back.
  const mlReservations = compose.services['frameleaf-machine-learning']?.deploy?.resources?.reservations;
  if (mlReservations?.devices && !detected.deploy && !detected.nvidiaUnknown && process.env.MANAGER_ML_ACCELERATION !== 'cuda')
    mlReservations.devices = mlReservations.devices.filter((device: any) => device.driver !== 'nvidia');
  const server = compose.services['frameleaf-server'];
  if (server) {
    server.devices = [...(server.devices ?? []).filter((device: any) =>
      (typeof device === 'string' ? device.split(':')[0] : device.source) !== '/dev/dri'), ...(detected.devices ?? [])];
    const reservations = server.deploy?.resources?.reservations;
    if (reservations?.devices) reservations.devices = reservations.devices.filter((device: any) => device.driver !== 'nvidia');
    if (detected.deploy) {
      server.deploy ??= {};
      server.deploy.resources ??= {};
      server.deploy.resources.reservations ??= {};
      server.deploy.resources.reservations.devices = [
        ...(reservations?.devices ?? []), ...detected.deploy.resources.reservations.devices,
      ];
    }
  }
  await atomicJson(path, compose);
}
/**
 * Host RAM in bytes. Manager's own container may sit under a cgroup limit, so the Docker daemon's MemTotal
 * (the host's) wins; os.totalmem() is the fallback.
 */
export async function hostMemory(
  info = () => command('docker', ['info', '--format', '{{json .MemTotal}}'], { timeout: 10_000 }),
): Promise<number> {
  const bytes: unknown = await info().then((r) => JSON.parse(r)).catch(() => null);
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : totalmem();
}
const MB = 2 ** 20;
const GB = 2 ** 30;
/**
 * Postgres memory settings for a host (or memory limit) this size, capped so a shared NAS keeps room for other
 * apps. RAM is rounded to whole GB first (a "16 GB" box reports ~15.6) so the values stay put across reboots;
 * under 1 GB (an administrator limit) it is used as is and the floors shrink so Postgres stays inside it.
 * Parallel hash joins live in /dev/shm: each query needs about work_mem × hash_mem_multiplier (2) ×
 * (max_parallel_workers_per_gather (2) + 1) = 6 × work_mem there, and shm_size leaves 3-5× that for concurrency.
 *
 * FL-1828: WAL. Every job writes to many indexes of a large table, so after each checkpoint the first change to each
 * page writes the whole page into the WAL: about 30 MB a second under steady background work, which filled the
 * default 16 MB WAL buffer over and over, so every write (the websocket heartbeat too) waited for the disk to take
 * WAL, and statements timed out on slow storage. zstd compresses those page images (about a quarter of the WAL,
 * so checkpoints, which heavy work triggers by WAL size, come about four times less often); a larger buffer absorbs
 * the bursts; and under light work the 15-minute timer, not 5, sets how often the page images come back.
 */
export function postgresTuning(bytes: number): { shm_size: string; command: string[] } {
  const ram = bytes >= GB ? Math.round(bytes / GB) * 1024 : Math.max(64, Math.floor(bytes / MB));
  const mb = (n: number) => `${Math.floor(n)}MB`;
  const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
  const [tierWorkMem, tierShm] = ram >= 64 * 1024 ? [64, 2048] : ram >= 16 * 1024 ? [32, 1024] : [16, 512];
  const shm = Math.min(tierShm, ram / 4);
  // three concurrent parallel hash joins (3 × 6 × work_mem) always fit in shm_size
  const workMem = Math.max(1, Math.min(tierWorkMem, Math.floor(shm / 18)));
  const sharedBuffers = clamp(ram / 8, Math.min(256, ram / 4), 16 * 1024);
  const settings = {
    shared_buffers: mb(sharedBuffers),
    effective_cache_size: mb(Math.min(ram / 2, 64 * 1024)),
    maintenance_work_mem: mb(clamp(ram / 32, Math.min(128, ram / 8), 2 * 1024)),
    autovacuum_work_mem: mb(clamp(ram / 64, Math.min(64, ram / 16), 512)),
    work_mem: mb(workMem),
    max_wal_size: ram >= 32 * 1024 ? '8GB' : ram >= 8 * 1024 ? '4GB' : '2GB',
    random_page_cost: '1.1',
    effective_io_concurrency: '200',
    wal_compression: 'zstd',
    checkpoint_timeout: '15min',
    checkpoint_completion_target: '0.9',
    wal_buffers: mb(clamp(sharedBuffers / 8, 1, 64)),
    autovacuum_naptime: '15s',
    autovacuum_vacuum_cost_limit: '1000',
    autovacuum_vacuum_cost_delay: '2ms',
    log_lock_waits: 'on',
    // The server's own pools can ask for more than the default 100.
    max_connections: '200',
  };
  return { shm_size: `${Math.floor(shm)}mb`, command: ['postgres', ...Object.entries(settings).flatMap(([k, v]) => ['-c', `${k}=${v}`])] };
}
/** A compose memory limit ("2g", "512mb") in bytes. */
const limitBytes = (limit: unknown): number => {
  const match = /^(\d+(?:\.\d+)?)([kmg])b?$/i.exec(String(limit ?? ''));
  return match ? Number(match[1]) * { k: 1024, m: MB, g: GB }[match[2].toLowerCase() as 'k' | 'm' | 'g'] : Infinity;
};
/** Sizes the database service from host RAM, or from its own memory limit when the administrator set a lower one. */
function tuneDatabase(service: Record<string, any>, memory: number): void {
  const limit = limitBytes(service.deploy?.resources?.limits?.memory);
  if (limit < 256 * MB) {
    // A limit saved before the 256 MB minimum existed: leave the database as it was before tuning.
    delete service.command;
    service.shm_size = '128mb';
    return;
  }
  Object.assign(service, postgresTuning(Math.min(memory, limit)));
}
/**
 * Re-applies the RAM-derived Postgres settings to a saved compose.json before Start, so installations made
 * before FL-1258 pick them up without a reconfigure. Writes only when something changed.
 */
export async function retuneDatabase(directory: string, memory?: number): Promise<void> {
  const path = join(directory, 'compose.json');
  const saved = await readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null; // nothing rendered yet; compose reports it
    throw error;
  });
  const compose = saved && JSON.parse(saved);
  const database = compose?.services?.database;
  if (!database) return;
  const before = JSON.stringify(database);
  tuneDatabase(database, memory ?? (await hostMemory()));
  if (JSON.stringify(database) !== before) await atomicJson(path, compose);
}
/** Device passthrough per variant, matching docker/hwaccel.ml.yml. */
const ACCELERATION_SERVICE: Record<Exclude<Acceleration, 'cpu'>, Record<string, unknown>> = {
  cuda: { deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: ['gpu'] }] } } } },
  rocm: { group_add: ['video'], devices: ['/dev/dri:/dev/dri', '/dev/kfd:/dev/kfd'] },
  openvino: { device_cgroup_rules: ['c 189:* rmw'], devices: ['/dev/dri:/dev/dri'] },
};
/**
 * Picks the ML variant for this host: NVIDIA (a card on the loaded driver + Docker's nvidia runtime), then AMD (render node + ROCm
 * kfd), then Intel (render node). Docker mounts host sysfs read-only in every container, so Manager needs
 * no /dev mapping to detect. Unraid also passes visible DRI devices to the server for video acceleration. The ROCm and OpenVINO images
 * are amd64 only; the CUDA image is also built for arm64 (FL-997: Grace and arm64 servers with an NVIDIA GPU), but not
 * for Jetson, whose Tegra GPU needs NVIDIA's L4T base, so a Jetson keeps the CPU image. MANAGER_ML_ACCELERATION
 * overrides detection.
 */
export async function detectAcceleration(
  sys = '/sys',
  runtimes = () => command('docker', ['info', '--format', '{{json .Runtimes}}'], { timeout: 10_000 }),
  arch = process.arch,
): Promise<Acceleration> {
  const forced = process.env.MANAGER_ML_ACCELERATION;
  if (forced === 'cpu' || forced === 'cuda' || forced === 'rocm' || forced === 'openvino') return forced;
  if (arch !== 'x64' && arch !== 'arm64') return 'cpu';
  // WSL 2 reaches the card through dxg, with no NVIDIA driver in sysfs: there the runtime is all there is to go on.
  const card = (await hasNvidiaCard(sys)) || (await access(join(sys, 'class/misc/dxg')).then(() => true, () => false));
  const docker = card ? await runtimes().then((r) => JSON.parse(r || '{}') ?? {}, () => ({})) : {};
  const nvidia = Object.hasOwn(docker, 'nvidia');
  if (arch === 'arm64') return nvidia && !(await isTegra(sys)) ? 'cuda' : 'cpu';
  if (nvidia) return 'cuda';
  const nodes = (await readdir(join(sys, 'class/drm')).catch(() => [])).filter((n) => n.startsWith('renderD'));
  const vendors = await Promise.all(
    nodes.map((n) => readFile(join(sys, 'class/drm', n, 'device/vendor'), 'utf8').then((v) => v.trim(), () => '')),
  );
  const kfd = await access(join(sys, 'class/kfd')).then(() => true, () => false);
  if (kfd && vendors.includes('0x1002')) return 'rocm';
  if (vendors.includes('0x8086')) return 'openvino';
  return 'cpu';
}

/** FL-997: an NVIDIA Jetson (Tegra), whose devicetree names a Tegra SoC. */
async function isTegra(sys: string): Promise<boolean> {
  const compatible = await readFile(join(sys, 'firmware/devicetree/base/compatible'), 'latin1').catch(() => '');
  return compatible.includes('nvidia,tegra');
}

const ML_ACCELERATION_LABEL = 'app.frameleaf.ml-acceleration';
/**
 * #1954: the acceleration the saved stack was rendered for, so Start can notice a changed host or a new
 * MANAGER_ML_ACCELERATION; Start otherwise reuses compose.json as it is. Stacks rendered before the label are read
 * from their passthrough. Null when nothing is rendered or machine learning is off.
 */
export async function renderedAcceleration(directory: string): Promise<Acceleration | null> {
  const compose = await readFile(join(directory, 'compose.json'), 'utf8').then(JSON.parse, () => null);
  const ml = compose?.services?.['frameleaf-machine-learning'];
  if (!ml) return null;
  if (ml.labels?.[ML_ACCELERATION_LABEL]) return ml.labels[ML_ACCELERATION_LABEL];
  const devices: unknown[] = ml.devices ?? [];
  if (ml.deploy?.resources?.reservations?.devices?.some((d: any) => d.driver === 'nvidia')) return 'cuda';
  if (devices.some((d) => String(d).startsWith('/dev/kfd'))) return 'rocm';
  if (ml.device_cgroup_rules) return 'openvino';
  return 'cpu';
}

/**
 * #1954: the host's graphics when Start should render the stack again for them, else null. A failed `docker info`
 * is not taken as "no NVIDIA runtime": that would swap a working CUDA stack for another image. The caller renders
 * with this value, so the render does not ask Docker a second time.
 */
export async function changedAcceleration(
  directory: string,
  sys = '/sys',
  runtimes = () => command('docker', ['info', '--format', '{{json .Runtimes}}'], { timeout: 10_000 }),
): Promise<Acceleration | null> {
  let failed = false;
  const detected = await detectAcceleration(sys, () => runtimes().catch((error) => { failed = true; throw error; }));
  return !failed && (await renderedAcceleration(directory)) !== detected ? detected : null;
}

/** FL-984: an Intel NPU (Core Ultra) the kernel exposes as an accel device, for the OpenVINO image. */
export async function detectNpu(sys = '/sys'): Promise<boolean> {
  const nodes = await readdir(join(sys, 'class/accel')).catch(() => []);
  return nodes.some((n) => n.startsWith('accel'));
}

/** The attested ML variant digest for this acceleration; undefined keeps the CPU image rather than an unverified tag. */
export function mlVariant(images: NasManifest['images'], accel: Acceleration, arch = process.arch): string | undefined {
  if (accel === 'cpu') return undefined;
  // An arm64 host needs a variant the release says was built for arm64; an older release keeps the CPU image.
  if (arch === 'arm64' && !images.machineLearningVariantPlatforms?.[accel]?.includes('linux/arm64')) return undefined;
  return images.machineLearningVariants?.[accel];
}
/**
 * Every image renderCompose references on this host, so the download step pulls exactly what `up --pull never`
 * runs: no ML image when machine learning is off, and only the attested GPU variant (not the CPU image) when one
 * is chosen.
 */
export async function releaseImages(
  images: NasManifest['images'],
  installation: Pick<Installation, 'ml'>,
  acceleration?: Acceleration,
): Promise<string[]> {
  if (!installation.ml) return [images.server, images.postgres];
  const variant = mlVariant(images, acceleration ?? (await detectAcceleration()));
  return [images.server, images.postgres, variant ?? images.machineLearning];
}

/** Names Manager sets itself; an advanced setting may not rewire the stack or move the media. */
export const RESERVED_ENVIRONMENT = /^(DB_|POSTGRES_|FRAMELEAF_MANAGER_|IMMICH_CONFIG_FILE$|IMMICH_MEDIA_LOCATION$|FRAMELEAF_CONFIG_FILE$|FRAMELEAF_MEDIA_LOCATION$)/;
/**
 * Frameleaf 1.4 stops at start-up when it is given an IMMICH_ name, so a value saved under one before then is passed
 * under its FRAMELEAF_ name. The new name wins when both are set, and a name Manager sets itself is left out.
 */
export function currentNames(environment: Record<string, string>): Record<string, string> {
  const current: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (!name.startsWith('IMMICH_')) continue;
    const renamed = `FRAMELEAF_${name.slice('IMMICH_'.length)}`;
    if (!RESERVED_ENVIRONMENT.test(renamed)) current[renamed] = value;
  }
  for (const [name, value] of Object.entries(environment)) if (!name.startsWith('IMMICH_')) current[name] = value;
  return current;
}
/** Container paths Manager mounts itself; an extra folder may not shadow them. */
export const RESERVED_TARGETS = ['/run/frameleaf', '/var/lib/postgresql', '/cache'];
/**
 * Host paths that are never bind-mounted into the network-exposed stack, whatever an administrator (or a
 * stolen Manager session) asks for: the Docker socket and data root, kernel and device trees, system
 * configuration, the boot flash, root's home and Manager's own state (review L4). Blast radius, not
 * escalation: a later server-side flaw must not become host root.
 */
export const DENIED_MOUNT_SOURCES = Object.freeze([
  '/', '/etc', '/proc', '/sys', '/dev', '/root', '/boot', '/run', '/var/run', '/var/lib/docker',
  '/var/run/docker.sock', '/run/docker.sock',
]);
const under = (path: string, root: string) => root === '/' ? true : path === root || path.startsWith(`${root}/`);
function deniedMountSource(source: string, managerData = process.env.MANAGER_DATA): boolean {
  const path = resolve(source);
  if (path === '/') return true;
  return (
    // A folder above a denied path (/var holds /var/lib/docker) hands over everything inside it too.
    DENIED_MOUNT_SOURCES.filter((denied) => denied !== '/').some((denied) => under(path, denied) || under(denied, path)) ||
    (!!managerData && under(path, resolve(managerData)))
  );
}
/**
 * FL-1770: where Manager's state (the recovery key, the library database password) sits inside an extra folder,
 * as a path relative to that folder, or null when it does not. A folder chosen in Manager may not hold it
 * (assertExternalFolder), but an install from an earlier template may have saved one that does, such as the
 * whole appdata share. Refusing it would stop every update of that install, so the folder stays and Manager's
 * state is hidden inside the container instead (see applyServiceOverrides).
 */
export function managerStateWithin(source: string, managerData = process.env.MANAGER_DATA): string | null {
  if (!managerData) return null;
  const data = resolve(managerData);
  const real = (() => {
    try {
      return realpathSync(data);
    } catch {
      return data;
    }
  })();
  for (const state of new Set([data, real])) {
    const path = resolve(source);
    if (path !== state && under(state, path)) return relative(path, state);
  }
  return null;
}
/**
 * The real path of an extra folder. `resolve()` keeps symlinks, so a link under an approved root that points
 * at /etc (or Manager's state) would pass the lexical checks while Docker binds what it points at: the
 * resolved path is what the deny-list and root checks see, and a source that resolves elsewhere is refused
 * (storagePath does the same). A missing tail is resolved through its nearest existing ancestor, so a
 * linked parent is still seen; Docker never creates it (create_host_path: false) and a saved stack whose
 * folder is absent for now still regenerates. Anything else the filesystem refuses (a link loop, no
 * permission) is refused as unsafe rather than escaping as an I/O error.
 */
function realMountSource(name: string, source: string): string {
  let path = resolve(source);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(path), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || path === '/')
        throw new Refusal('service_override_unsafe_source', 409, `${name}: ${source} cannot be resolved on this host (${code ?? error}).`);
      missing.unshift(basename(path));
      path = dirname(path);
    }
  }
}
export const OVERRIDABLE_SERVICES = ['frameleaf-server', 'frameleaf-machine-learning', 'database'] as const;
const containerPath = z.string().regex(/^\/(?!$)[^\n\0:]+$/).max(4096);
/** What a home-lab administrator may add to one container on top of Manager's own compose service. */
export const ServiceOverride = z
  .object({
    environment: z
      .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/).refine((name) => !RESERVED_ENVIRONMENT.test(name)), z.string().max(4096))
      .default({}),
    mounts: z.array(z.object({ source: containerPath, target: containerPath, readOnly: z.boolean() }).strict()).max(32).default([]),
    memory: z.string().regex(/^\d+(\.\d+)?[kmg]b?$/i).optional(),
    cpus: z.number().positive().max(1024).optional(),
  })
  .strict();
export const ServiceOverrides = z.partialRecord(z.enum(OVERRIDABLE_SERVICES), ServiceOverride);
export type ServiceOverrides = z.infer<typeof ServiceOverrides>;
export const ApplicationConfig = z
  .object({
    environment: z
      .object({
        TZ: z.string().optional(),
        FRAMELEAF_MEDIA_LOCATION: z.string().startsWith('/').optional(),
        FRAMELEAF_LOG_LEVEL: z.string().optional(),
        IMMICH_MEDIA_LOCATION: z.string().startsWith('/').optional(),
        IMMICH_LOG_LEVEL: z.string().optional(),
      })
      .strict(),
    settings: z.record(z.string(), z.unknown()).nullable(),
    authority: z.enum(['database', 'file']).default('database'),
    /** Advanced container settings chosen at setup; re-applied whenever the stack is regenerated. */
    services: ServiceOverrides.default({}),
  })
  .strict();
/**
 * Adds the administrator's extra folders, environment and limits to the generated services. Manager's
 * own mounts win: a folder that shadows one is refused with the service and path named. An override for a
 * service that is not part of this stack (machine learning off) is kept for when it is.
 */
export function applyServiceOverrides(services: Record<string, unknown>, overrides: ServiceOverrides): void {
  for (const [name, override] of Object.entries(overrides)) {
    const service = services[name] as Record<string, any> | undefined;
    if (!service || !override) continue;
    if (name === 'database' && limitBytes(override.memory) < 256 * MB)
      throw new Refusal('service_override_conflict', 409, 'database: the library database needs a memory limit of at least 256 MB.');
    const targets = new Set<string>((service.volumes ?? []).map((mount: { target: string }) => mount.target));
    for (const mount of override.mounts) {
      if (targets.has(mount.target) || RESERVED_TARGETS.some((r) => mount.target === r || mount.target.startsWith(`${r}/`)))
        throw new Refusal('service_override_conflict', 409, `${name}: ${mount.target} is managed by Frameleaf.`);
      const real = mount.source === resolve(mount.source) ? realMountSource(name, mount.source) : mount.source;
      if (mount.source !== resolve(mount.source) || deniedMountSource(mount.source) || deniedMountSource(real))
        throw new Refusal(
          'service_override_unsafe_source',
          409,
          `${name}: ${mount.source} is a host system path (or Manager's own state) that may not be mounted into Frameleaf.`,
        );
      if (real !== mount.source)
        throw new Refusal(
          'service_override_unsafe_source',
          409,
          `${name}: ${mount.source} is a symbolic link (it resolves to ${real}); add the real folder instead.`,
        );
      targets.add(mount.target);
      service.volumes = [
        ...(service.volumes ?? []),
        { type: 'bind', source: mount.source, target: mount.target, read_only: mount.readOnly, bind: { create_host_path: false } },
      ];
      // An older install's folder that holds Manager's state keeps working; an empty in-memory folder covers that
      // state inside the container (Docker mounts the deeper path last), so the library never sees the key files.
      const state = managerStateWithin(mount.source) ?? managerStateWithin(real);
      if (state !== null) {
        console.warn(
          `manager: ${name}: the extra folder ${mount.source} holds Manager's own state; it is hidden from the container. Choose a folder inside it instead.`,
        );
        service.volumes.push({ type: 'tmpfs', target: join(mount.target, state), tmpfs: { size: 4096, mode: 0o500 } });
      }
    }
    // Reserved names never reach here (schema); the rest of the administrator's values win over source defaults.
    if (Object.keys(override.environment).length) service.environment = { ...service.environment, ...currentNames(override.environment) };
    if (override.memory || override.cpus) {
      service.deploy ??= {};
      service.deploy.resources ??= {};
      service.deploy.resources.limits = {
        ...(override.memory ? { memory: override.memory } : {}),
        ...(override.cpus ? { cpus: String(override.cpus) } : {}),
      };
    }
  }
}
/**
 * FL-1477: tells the server where its built-in Imports folder is on the host, from the server's final
 * environment (after the administrator's overrides), so a media location set there is followed. A value the
 * administrator set themselves is kept.
 */
export function withImportsHostPath(server: Record<string, any> | undefined, mounts: Mount[]): void {
  if (!server) return;
  const environment: Record<string, string> = server.environment ?? {};
  if (environment.FRAMELEAF_IMPORTS_HOST_PATH) return;
  const imports = importsFolder(mounts, environment.FRAMELEAF_MEDIA_LOCATION || environment.IMMICH_MEDIA_LOCATION || undefined);
  if (imports) server.environment = { ...environment, FRAMELEAF_IMPORTS_HOST_PATH: imports };
}
export type ApplicationConfig = z.infer<typeof ApplicationConfig>;
/**
 * The conflict and deny-list checks renderCompose runs, against the media targets this installation has,
 * before anything is journaled. With `sourceRoots`, every extra folder must also lie under one of them:
 * Manager's media and database roots plus any folder the administrator allow-listed in MANAGER_MOUNT_ROOTS.
 */
export function checkServiceOverrides(mediaTargets: string[], overrides: ServiceOverrides, sourceRoots?: string[]): void {
  applyServiceOverrides(
    {
      'frameleaf-server': { volumes: mediaTargets.map((target) => ({ target })) },
      'frameleaf-machine-learning': { volumes: [] },
      database: { volumes: [] },
    },
    overrides,
  );
  const roots = (sourceRoots ?? []).filter(Boolean).map((root) => resolve(root));
  if (!roots.length) return;
  for (const [name, override] of Object.entries(overrides))
    for (const mount of override?.mounts ?? [])
      if (!roots.some((root) => under(resolve(mount.source), root) && under(realMountSource(name, mount.source), root)))
        throw new Refusal(
          'service_override_source_outside_roots',
          409,
          `${name}: ${mount.source} is outside the folders Manager may mount (${roots.join(', ')}). Map it into Manager and add its Manager path to MANAGER_MOUNT_ROOTS to allow it.`,
        );
}

/** Paths are explicitly mounted into Manager at the same absolute host path by the launcher. */
export async function storagePath(path: string, roots: string[], bytes: number): Promise<string> {
  // A comma would split the `--mount` CSV the media-move helper and launcher build from this path (review L6).
  if (!path.startsWith('/') || /[\n\0,]/.test(path) || path !== resolve(path)) throw new Refusal('invalid_storage_path', 409, folderDetail(path, roots));
  const actual = await realpath(path).catch(() => {
    throw new Refusal('storage_inaccessible', 409, folderDetail(path, roots));
  });
  // An Unraid exclusive share resolves to its pool (/mnt/user/appdata -> /mnt/cache/appdata); the roots name the share path.
  if (!roots.some((root) => path === root || path.startsWith(`${root}/`)) || (actual !== path && !sameFiles(path, actual)))
    throw new Refusal('storage_outside_approved_roots', 409, folderDetail(path, roots));
  await access(actual, constants.R_OK | constants.W_OK | constants.X_OK).catch(() => {
    throw new Refusal('storage_permissions', 409, folderDetail(path, roots));
  });
  const space = await statfs(actual);
  if (space.bavail * space.bsize < bytes + 64 * 1024 * 1024) throw new Refusal('insufficient_disk_space');
  return actual;
}
/** FL-408: the bundled Studio worker's enrolment, shared by the server (rw) and machine learning (ro). */
export const STUDIO_WORKER_VOLUME = 'studio-worker';
export const STUDIO_WORKER_TARGET = '/run/frameleaf/studio-worker';
/**
 * The library database password lives in one 0600 file in Manager's stack directory, read by the server
 * (DB_PASSWORD_FILE, start.sh) and PostgreSQL (POSTGRES_PASSWORD_FILE) through a read-only bind mount. It no
 * longer appears in the containers' environment, so DockerMan templates saved to Unraid's flash drive,
 * `docker inspect` output and the exported compose text carry a path, not the secret (review L9).
 */
export const DATABASE_PASSWORD_FILE = 'database-password';
export const DATABASE_PASSWORD_TARGET = '/run/frameleaf/database-password';
function composeMount(m: Mount, volumes: Record<string, unknown>, index: number) {
  if (m.type === 'bind')
    return {
      type: 'bind',
      source: m.source,
      target: m.target,
      read_only: m.readOnly,
      bind: { create_host_path: false },
    };
  const key = `source-media-${index}`;
  volumes[key] = { external: true, name: m.source };
  return { type: 'volume', source: key, target: m.target, read_only: m.readOnly, volume: { nocopy: true } };
}
export const LIBRARY_NAME_LABEL = 'app.frameleaf.library-name';
export const MANAGER_DATA_LABEL = 'app.frameleaf.manager-data';
const hostPort = (c: Container | undefined, port: number) => {
  const value = Number(c?.HostConfig.PortBindings?.[`${port}/tcp`]?.[0]?.HostPort);
  return value > 0 ? value : null;
};
/** Every Frameleaf library on this Docker host, with a link to its own Manager when its stack names one. */
export function hostInstallations(containers: Container[], currentId: string | undefined, origin: string) {
  const seen = new Set<string>();
  return containers
    .filter((c) => c.Config.Labels?.['com.docker.compose.service'] === 'frameleaf-server')
    .sort((a, b) => Number(b.State.Running) - Number(a.State.Running))
    .flatMap((c) => {
      const labels = c.Config.Labels,
        id = labels['app.frameleaf.manager'];
      if (!/^[a-f0-9]{12}$/.test(id ?? '') || seen.has(id)) return [];
      seen.add(id);
      const controller = labels[MANAGER_DATA_LABEL]
        ? containers.find((m) => m.Config.Labels?.['app.frameleaf.manager.role'] === 'controller' &&
            environment(m).MANAGER_DATA === labels[MANAGER_DATA_LABEL])
        : undefined;
      const managerPort = hostPort(controller, 9443),
        url = new URL(origin);
      if (managerPort) url.port = String(managerPort);
      return [{
        name: labels[LIBRARY_NAME_LABEL] || 'Frameleaf library',
        current: id === currentId,
        running: c.State.Running,
        appPort: hostPort(c, 2283),
        managerUrl: managerPort ? url.origin : null,
      }];
    });
}
/** First port from 2283 that no container on this host publishes and Manager itself does not use. */
export function suggestedPort(containers: Container[], reserved: number[] = []): number {
  const used = new Set([
    ...reserved,
    ...containers.flatMap((c) =>
      Object.values(c.HostConfig.PortBindings ?? {}).flatMap((bindings) => (bindings ?? []).map((b) => Number(b.HostPort))),
    ),
  ]);
  let port = 2283;
  while (used.has(port)) port++;
  return port;
}
/** The HTTPS port the administrator gave the server container itself, in its settings. */
const serverHttpsPort = (services?: ServiceOverrides): number | null => {
  const value = services?.['frameleaf-server']?.environment.FRAMELEAF_EDGE_PORT?.trim() ?? '';
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : null;
};
/** Direct HTTPS was turned off on Manager, or Frameleaf answers this machine only: no port is picked for it. */
export const httpsPortUnwanted = () => {
  const bind = process.env.MANAGER_BIND_ADDRESS ?? '127.0.0.1';
  return /^(?:0|false|off|none)$/i.test(process.env.FRAMELEAF_HOST_HTTPS_PORT?.trim() ?? '') ||
    /^(?:127\.|::ffff:127\.|::1$)/.test(bind);
};
const httpsPublication = (port: number, services?: ServiceOverrides) => ({
  target: serverHttpsPort(services) ?? 2443,
  published: String(port),
  host_ip: process.env.MANAGER_BIND_ADDRESS ?? '127.0.0.1',
});
/**
 * Adds the HTTPS port to a saved compose.json, so a library installed before Manager picked one, or before the
 * administrator changed it, gets it on Start. `usable` is asked only about a port the stack does not hold yet;
 * when it says no the stack stays as it is, so Start never fails over this port. True when the stack has the port.
 */
export async function publishHttps(
  directory: string,
  port: number,
  services: ServiceOverrides | undefined,
  usable: (port: number) => Promise<boolean>,
): Promise<boolean> {
  const path = join(directory, 'compose.json');
  const compose = await readFile(path, 'utf8').then(JSON.parse, () => null);
  const server = compose?.services?.['frameleaf-server'];
  if (!server?.ports) return false;
  const [web, ...others] = server.ports;
  const wanted = httpsPublication(port, services);
  const named = server.environment?.FRAMELEAF_HOST_HTTPS_PORT === String(port);
  const held = others.some((p: any) => p.published === wanted.published && p.target === wanted.target);
  if (held && named) return true;
  if (!held && (web.published === wanted.published || !(await usable(port)))) return false;
  server.ports = [web, wanted];
  server.environment = { ...server.environment, FRAMELEAF_HOST_HTTPS_PORT: String(port) };
  await atomicJson(path, compose);
  return true;
}
/** The host port for direct HTTPS: Manager's own setting, else the one set on the server container, else the one Manager picked. */
export function resolveDirectHttpsPort(installation?: Pick<Installation, 'httpsPort'> | null, services?: ServiceOverrides): number | null {
  const rawHttpsPort = process.env.FRAMELEAF_HOST_HTTPS_PORT?.trim();
  if (rawHttpsPort) {
    if (/^(?:0|false|off|none)$/i.test(rawHttpsPort)) return null;
    if (/^\d+$/.test(rawHttpsPort) && Number(rawHttpsPort) >= 1 && Number(rawHttpsPort) <= 65535) {
      return Number(rawHttpsPort);
    }
  }
  return serverHttpsPort(services) ?? installation?.httpsPort ?? null;
}

export async function renderCompose(
  release: VerifiedRelease,
  installation: Installation,
  password: string,
  directory: string,
  config?: ApplicationConfig,
  acceleration?: Acceleration,
  memory?: number,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const template = load(await readFile(join(release.directory, 'docker-compose.yml'), 'utf8')) as any;
  if (
    !template?.services ||
    !['database', 'frameleaf-server'].every((k) => template.services[k]) ||
    !(template.services['frameleaf-machine-learning'] || template.services['immich-machine-learning'])
  )
    throw new Refusal('unsupported_compose_bundle');
  const { server, machineLearning, postgres } = release.nas.images;
  [server, machineLearning, postgres].forEach((i) => imageDigest.parse(i));
  // FL-408: the server writes the bundled Studio worker's enrolment here; machine learning reads it.
  const volumes: Record<string, unknown> = { 'model-cache': {}, [STUDIO_WORKER_VOLUME]: {} };
  const media = installation.mounts.map((m, i) => composeMount(m, volumes, i));
  const labels: Record<string, string> = {
    'app.frameleaf.manager': installation.id,
    // Lets Managers of other libraries on this host list this one and link to its Manager.
    [MANAGER_DATA_LABEL]: process.env.MANAGER_DATA ?? '',
    ...(installation.name ? { [LIBRARY_NAME_LABEL]: installation.name } : {}),
  };
  const application = ApplicationConfig.parse(config ?? { environment: {}, settings: null });
  const ram = memory ?? (await hostMemory());
  // a memory limit the administrator put on the server container is what its image workers really have
  const serverRam = Math.min(ram, limitBytes(application.services['frameleaf-server']?.memory));
  const normalizedAppEnv: Record<string, string> = {};
  if (application.environment.TZ) normalizedAppEnv.TZ = application.environment.TZ;
  const mediaLocation = application.environment.FRAMELEAF_MEDIA_LOCATION ?? application.environment.IMMICH_MEDIA_LOCATION;
  if (mediaLocation) normalizedAppEnv.FRAMELEAF_MEDIA_LOCATION = mediaLocation;
  const logLevel = application.environment.FRAMELEAF_LOG_LEVEL ?? application.environment.IMMICH_LOG_LEVEL;
  if (logLevel) normalizedAppEnv.FRAMELEAF_LOG_LEVEL = logLevel;
  const environment: Record<string, string> = {
    // The image worker's memory budget, sized like the server's own default: 3 GiB holds a 24-megapixel HDR photo
    // for an edit or an export; a host under 8 GB (it reports a little less, so 7) keeps 1 GiB. The administrator's
    // own value wins.
    FRAMELEAF_SHARP_MAX_BUFFER_BYTES: String((serverRam >= 7 * GB ? 3 : 1) * GB),
    ...normalizedAppEnv,
    DB_HOSTNAME: 'database',
    DB_PORT: '5432',
    DB_USERNAME: 'frameleaf',
    DB_DATABASE_NAME: 'frameleaf',
    DB_PASSWORD_FILE: DATABASE_PASSWORD_TARGET,
    FRAMELEAF_MANAGER_INSTALLATION: installation.id,
    FRAMELEAF_MANAGER_ORIGIN: installation.origin,
    FRAMELEAF_MANAGER_TOKEN_FILE: '/run/frameleaf/manager-token',
    FRAMELEAF_MANAGER_URL: process.env.MANAGER_ORIGIN ?? '',
  };
  if (installation.origin === 'restored_library' && installation.importInstallation) {
    if (!/^[a-f0-9]{12}$/.test(installation.importInstallation)) throw new Refusal('invalid_restore_import_identity');
    environment.FRAMELEAF_MANAGER_IMPORT_INSTALLATION = installation.importInstallation;
  }
  media.push({
    type: 'bind',
    source: join(directory, 'manager-token'),
    target: '/run/frameleaf/manager-token',
    read_only: true,
    bind: { create_host_path: false },
  });
  await atomicSecret(join(directory, DATABASE_PASSWORD_FILE), password);
  const passwordMount = {
    type: 'bind',
    source: join(directory, DATABASE_PASSWORD_FILE),
    target: DATABASE_PASSWORD_TARGET,
    read_only: true,
    bind: { create_host_path: false },
  };
  media.push(passwordMount);
  media.push({
    type: 'volume',
    source: STUDIO_WORKER_VOLUME,
    target: STUDIO_WORKER_TARGET,
    read_only: false,
    volume: { nocopy: true },
  });
  if (application.authority === 'file') {
    const settings = {
      ...application.settings,
      machineLearning: {
        ...(application.settings?.machineLearning as Record<string, unknown> | undefined),
        enabled: installation.ml,
        urls: ['http://frameleaf-machine-learning:3003'],
      },
    };
    await atomicJson(join(directory, 'application-settings.json'), settings);
    environment.FRAMELEAF_CONFIG_FILE = '/run/frameleaf/settings.json';
    // Manager's host state path is explicit; no container-private path is passed to the host engine.
    media.push({
      type: 'bind',
      source: join(directory, 'application-settings.json'),
      target: '/run/frameleaf/settings.json',
      read_only: true,
      bind: { create_host_path: false },
    });
  } else if (installation.origin !== 'restored_library') {
    // Apply the initial choice through the application's configuration writer. Database-backed
    // installations retain their normal settings editor and credential rotation controls.
    environment.FRAMELEAF_MANAGER_ML_ENABLED = String(installation.ml);
  }
  const bindAddress = process.env.MANAGER_BIND_ADDRESS ?? '127.0.0.1';
  const httpsPort = resolveDirectHttpsPort(installation, application.services);
  // The server puts this port in its secure home address.
  if (httpsPort) environment.FRAMELEAF_HOST_HTTPS_PORT = String(httpsPort);
  const services: Record<string, unknown> = {
    database: {
      image: postgres,
      labels,
      restart: 'unless-stopped',
      environment: {
        POSTGRES_USER: 'frameleaf',
        POSTGRES_PASSWORD_FILE: DATABASE_PASSWORD_TARGET,
        POSTGRES_DB: 'frameleaf',
        POSTGRES_INITDB_ARGS: '--data-checksums',
      },
      volumes: [
        {
          type: 'bind',
          source: installation.databasePath,
          target: '/var/lib/postgresql',
          bind: { create_host_path: false },
        },
        passwordMount,
      ],
      healthcheck: {
        test: ['CMD-SHELL', 'pg_isready --host=127.0.0.1 -U frameleaf -d frameleaf'],
        interval: '5s',
        timeout: '5s',
        retries: 60,
      },
    },
    'frameleaf-server': {
      image: server,
      labels,
      restart: 'unless-stopped',
      environment,
      volumes: media,
      ports: [
        {
          target: 2283,
          published: String(installation.port),
          host_ip: bindAddress,
        },
        ...(httpsPort ? [httpsPublication(httpsPort, application.services)] : []),
      ],
      depends_on: { database: { condition: 'service_healthy' } },
      stop_grace_period: '60s',
      // FL-721: encrypted Locked files are decrypted into /dev/shm (RAM); Docker's 64 MB default is too small
      shm_size: '2gb',
      healthcheck: template.services['frameleaf-server'].healthcheck,
    },
  };
  // Older signed bundles do not contain the companion. Loopback-only installations stay private.
  if (
    template.services['frameleaf-lan-discovery'] &&
    !(/^(127\.|::ffff:127\.)/.test(bindAddress) || bindAddress === '::1')
  ) {
    const host =
      bindAddress === '0.0.0.0'
        ? '127.0.0.1'
        : bindAddress === '::'
          ? '[::1]'
          : bindAddress.includes(':')
            ? `[${bindAddress}]`
            : bindAddress;
    services['frameleaf-lan-discovery'] = {
      image: server,
      labels,
      entrypoint: [
        'node',
        '/usr/src/app/server/bin/frameleaf-lan-discovery.mjs',
      ],
      network_mode: 'host',
      user: '65534:65534',
      restart: 'unless-stopped',
      read_only: true,
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      environment: {
        FRAMELEAF_DISCOVERY_URL: `http://${host}:${installation.port}`,
      },
      healthcheck: LAN_DISCOVERY_HEALTHCHECK,
      depends_on: { 'frameleaf-server': { condition: 'service_started' } },
    };
  }
  if (installation.ml) {
    const accel = acceleration ?? (await detectAcceleration());
    const variant = mlVariant(release.nas.images, accel);
    if (variant) imageDigest.parse(variant);
    const passthrough = variant ? ACCELERATION_SERVICE[accel as Exclude<Acceleration, 'cpu'>] : undefined;
    // An NPU is passed through only when the host has one: Docker refuses a missing device.
    const npu = variant && accel === 'openvino' && (await detectNpu());
    services['frameleaf-machine-learning'] = {
      networks: { default: { aliases: ['immich-machine-learning'] } },
      image: variant ?? machineLearning,
      ...(npu ? { ...passthrough, devices: [...(passthrough?.devices as string[]), '/dev/accel:/dev/accel'] } : passthrough),
      labels: { ...labels, [ML_ACCELERATION_LABEL]: accel },
      restart: 'unless-stopped',
      volumes: [
        { type: 'volume', source: 'model-cache', target: '/cache' },
        { type: 'volume', source: STUDIO_WORKER_VOLUME, target: STUDIO_WORKER_TARGET, read_only: true },
      ],
    };
  }
  applyServiceOverrides(services, application.services);
  withImportsHostPath(services['frameleaf-server'] as Record<string, any> | undefined, installation.mounts);
  for (const [name, service] of Object.entries(services)) (service as any).container_name = containerName(installation.id, name);
  tuneDatabase(services.database as Record<string, any>, ram);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const compose = JSON.parse(
    JSON.stringify(
      { name: installation.project, services, volumes, networks: { default: { labels } } },
      (_key, value) => (typeof value === 'string' ? value.replaceAll('$', () => '$$') : value),
    ),
  );
  await atomicJson(join(directory, 'compose.json'), compose);
  if (managerPlatform() === 'unraid') await configureUnraidCompose(directory);
}

/**
 * FL-1476: what someone added to a running container outside Manager (in Docker or Unraid), which the next
 * update would remove. Compares the container with the service Manager last rendered: variables neither Manager
 * nor the image set (or set to something else), and folders Manager didn't mount. Docker's anonymous volumes
 * (an image's VOLUME lines) and Manager's own names are never reported. Null when nothing differs.
 */
export function changedOutsideManager(
  service: { environment?: Record<string, string>; volumes?: { target: string }[] },
  container: { Config: { Env: string[] }; Mounts: { Type: string; Source: string; Name?: string; Destination: string; RW: boolean }[] },
  imageEnvironment: string[],
): { environment: Record<string, string>; mounts: { source: string; target: string; readOnly: boolean }[] } | null {
  const pairs = (list: string[]) => new Map(list.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const image = pairs(imageEnvironment);
  const rendered = service.environment ?? {};
  const environment: Record<string, string> = {};
  for (const [name, value] of pairs(container.Config.Env ?? [])) {
    if (!name || RESERVED_ENVIRONMENT.test(name)) continue;
    const expected = Object.hasOwn(rendered, name) ? rendered[name] : image.get(name);
    if (value !== expected) environment[name] = value;
  }
  const targets = new Set((service.volumes ?? []).map((v) => v.target));
  const mounts = (container.Mounts ?? [])
    .filter((m) => !targets.has(m.Destination) && !(m.Type === 'volume' && /^[a-f0-9]{64}$/.test(m.Name ?? '')))
    .filter((m) => !RESERVED_TARGETS.some((t) => m.Destination === t || m.Destination.startsWith(`${t}/`)))
    .map((m) => ({ source: m.Type === 'volume' ? (m.Name ?? m.Source) : m.Source, target: m.Destination, readOnly: !m.RW }));
  return Object.keys(environment).length || mounts.length ? { environment, mounts } : null;
}
