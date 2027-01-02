import 'reflect-metadata';
import {
  Body,
  Catch,
  Controller,
  Get,
  Module,
  Post,
  Req,
  Res,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express, { type Request, type Response } from 'express';
import { existsSync, fstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createNativeService } from './runtime/native-service.js';
import { chmod, mkdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { Store } from './store.js';
import { DesktopGrants } from './desktop-grants.js';
import { desktopApi } from './desktop-api.js';
import { Docker, command } from './docker.js';
import { HOME_ADDRESS_REPORT_MS, homeIpv4 } from './home-address.js';
import { adoptOwnMounts, folderDetail, tidyLocations, toHost } from './host-paths.js';
import { findDrives, suggestFolders } from './drives.js';
import { storageSuggestions } from './storage-suggestions.js';
import { adoptMappedFolders, applyFolderDefaults, broadRoots, browsedOnEarlierInstall, createFolder, ensureChosenFolder, ensureManagerFolder, externalRoots, insideMappedFolders, listFolders, newLibraryFolders, readOnlyMapping } from './folders.js';
import { Cloud } from './cloud-link.js';
import { CloudBackup, reasonOf } from './server-backup-cloud.js';
import { ServerBackup } from './server-backup.js';
import { thumbnailMount } from './mounts.js';
import { Security, originPort, trustedProxyList } from './security.js';
import { Backups, containerHost, containerLockOwner } from './backups.js';
import { Releases } from './releases.js';
import { CommonImportBootstrapCredentials } from './common-import-runtime.js';
import { Operations, PhotoAppPrepareInput, ReviewInput } from './operations.js';
import { detectPlatform } from './server-check.js';
import { folderImportKinds } from './photo-app-folder.js';
import { Refusal, containerId, publicSource, redact, releaseTag, secretEnvironmentValues } from './contracts.js';
import { appdataDefaults } from './appdata.js';
import { nativeListener } from './runtime/native-listener.js';
import { publishNativeClaimProof, requireNativeClaimProof } from './runtime/native-claim.js';
import { PostgresStorage } from './postgres-storage.js';
import { HostAutostart } from './unraid-autostart.js';
import { ServiceOverrides, detectAcceleration, hostInstallations, suggestedPort } from './compose.js';
import { sharePortWithRedirect } from './http-redirect.js';
import { log, print, renderBanner, requestLog } from './banner.js';
import { connectionChecks, redactPaths, redactionRoots, renderReport } from './troubleshooting.js';
import { visibility } from './mounts.js';
import { measurableBy, readStorage, storagePlaces } from './storage-drives.js';
import { selfSignedCertificateArguments } from './tls-certificate.js';

const runtime = process.env.MANAGER_RUNTIME ?? 'docker';
// Docker only: these are Linux paths, and a native Windows path has a colon of its own.
if (runtime === 'docker') {
  applyFolderDefaults();
  tidyLocations();
  adoptMappedFolders(process.env, await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''));
}
const docker = new Docker();
// Before any location is read: a folder may be mapped to a different path inside this container.
// Failing here beats running with untranslated paths; the container's restart policy tries again.
if (runtime === 'docker' && process.env.MANAGER_DATA && existsSync('/var/run/docker.sock')) {
  for (let attempt = 1; ; attempt++) {
    try {
      adoptOwnMounts(await docker.inventory(), process.env.MANAGER_DATA);
      break;
    } catch (error) {
      if (attempt === 5) throw error;
      await delay(2000);
    }
  }
}
const directory = process.env.MANAGER_DATA;
let acceleration: ReturnType<typeof detectAcceleration> | undefined;
// Docker: optional; without it Manager answers on any IP, localhost, .local or single-label address.
const origin = process.env.MANAGER_ORIGIN || undefined;
if (!directory || directory !== resolve(directory) || (runtime === 'native' && !origin))
  throw new Error('MANAGER_DATA is required, and MANAGER_ORIGIN for the native runtime');
const nativeAddress = runtime === 'native' ? nativeListener(origin!) : null;
if (!['docker', 'native'].includes(runtime)) throw new Refusal('manager_runtime_invalid');
// A new install maps one broad folder, so Docker no longer creates Manager's own folder.
if (runtime === 'docker' && broadRoots([process.env.MANAGER_STORAGE_ROOTS ?? ''])) await ensureManagerFolder(directory);
const store = new Store(directory, { releaseFailedControl: runtime === 'docker' });
if (runtime === 'docker' && store.get('native-installation')) throw new Refusal('manager_runtime_changed');
if (runtime === 'native') {
  const bootstrapPipe = fstatSync(0);
  // Node disables isFIFO() on Windows even when libuv reports the pipe mode.
  const privatePipe = process.platform === 'win32'
    ? (bootstrapPipe.mode & 0xf000) === 0x1000
    : bootstrapPipe.isFIFO() || bootstrapPipe.isSocket();
  if (!privatePipe) throw new Refusal('native_bootstrap_unavailable');
}
// Chosen in setup on a new install; the template no longer carries it.
if (runtime === 'docker' && store.get<string>('backup-root')) process.env.MANAGER_BACKUP_ROOT = store.get<string>('backup-root')!;
const backupRoot = process.env.MANAGER_BACKUP_ROOT ?? (runtime === 'native' ? join(directory, 'backups') : undefined);
if (!backupRoot || backupRoot !== resolve(backupRoot))
  throw new Error('MANAGER_BACKUP_ROOT must be an absolute mounted directory');
const native = runtime === 'native'
  ? await createNativeService(store, process.stdin, origin!, join(backupRoot, 'frameleaf-database'))
  : null;
// Proxies named in MANAGER_TRUSTED_PROXIES may forward the client address; a loopback-only publish (launch.sh
// default) means a connection from the bridge gateway can only be this host. Otherwise a gateway-sourced
// claim is refused (review L1): Docker's userland proxy and NAS portal proxies hide the real client.
const bindAddress = process.env.MANAGER_BIND_ADDRESS?.replace(/^::ffff:(?=\d+\.)/, '') ?? '';
const security = new Security(store, origin, process.env.MANAGER_FRAME_ORIGIN, {
  trustedProxies: trustedProxyList(process.env.MANAGER_TRUSTED_PROXIES),
  loopbackPublished: runtime === 'docker' && (bindAddress === '::1' || /^127\./.test(bindAddress)),
});
const nativeClaimProof = native && !security.claimed() ? randomBytes(32) : null;
const seed = store.get<string>('release-seed') ?? randomBytes(32).toString('hex');
store.createOnce('release-seed', seed);
const releases = new Releases(join(directory, 'releases'), seed);
// The containers Manager ran as, each with the Docker that ran it: a state folder copied to another host claims none there.
const engine = runtime === 'docker' ? await docker.engine().catch(() => null) : null;
type ManagerHost = { host: string; engine: string };
if (engine && containerHost(hostname()))
  store.set('manager-hosts', [
    { host: hostname(), engine },
    ...(store.get<ManagerHost[]>('manager-hosts') ?? []).filter((h) => h.host !== hostname()),
  ].slice(0, 20));
const managerEnded = async (host: string) =>
  !!engine &&
  !!store.get<ManagerHost[]>('manager-hosts')?.some((h) => h.host === host && h.engine === engine) &&
  !(await docker.inventory()).some((c) => c.Id.startsWith(host) && c.State.Running);
const backups = native?.backups ?? new Backups(
  join(backupRoot, 'frameleaf-database'), native?.backupPassword ?? join(directory, 'recovery-key'), native?.backupCommand ?? command,
  runtime === 'docker' ? containerLockOwner(managerEnded) : undefined,
);
const unraidConfig = '/run/frameleaf-host/docker.cfg';
async function databaseDefaults() {
  const config = await readFile(unraidConfig, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new Refusal('unraid_configuration_unavailable');
  });
  return appdataDefaults(process.env, config);
}
const defaults = native ? { roots: [], platform: 'native' as const } : await databaseDefaults();
// FL-1318: Unraid found from docker.cfg is Unraid for Check this server and the Compose settings alike.
detectPlatform(defaults.platform === 'unraid' ? 'unraid' : undefined);
// Preserve existing explicit mounts; Unraid otherwise discovers the file through the host engine.
const mountedAutostart = '/run/frameleaf-host/unraid-autostart';
const autostart = process.env.MANAGER_UNRAID_AUTOSTART || mountedAutostart;
const autostartStat = native ? null : await stat(autostart).catch(() => null);
// Docker creates a directory when the host file is missing; that is not Unraid's autostart list.
if (autostartStat?.isDirectory()) console.error(`manager: ${autostart} is a directory, not Unraid's unraid-autostart file`);
if (autostartStat?.isFile()) process.env.MANAGER_UNRAID_AUTOSTART = autostart;
else delete process.env.MANAGER_UNRAID_AUTOSTART;
const databaseStorage = new PostgresStorage(docker, directory, defaults.roots, defaults.platform === 'unraid');
// FL-1672, FL-1895: Server Backup stores through Frameleaf Cloud on every Docker install.
const serverBackupCloud =
  runtime === 'docker'
    ? new CloudBackup(store, new Cloud(process.env.FRAMELEAF_CLOUD_URL ?? 'https://api.frameleaf.cloud'), {
        version: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version,
        platform: `manager/${process.platform}`,
      }, (machineInstanceId) => operations.backupMachineStatement(machineInstanceId))
    : null;
/** Server Backup's link to Cloud, or a refusal where this Manager has none. Cloud's own refusals are passed on in words the screens know. */
const cloudly = async <T>(work: (cloud: CloudBackup) => Promise<T>): Promise<T> => {
  if (!serverBackupCloud) throw new Refusal('server_backup_unavailable');
  try {
    return await work(serverBackupCloud);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal(reasonOf(error), 502);
  }
};
const serverBackup = new ServerBackup(store, {
  target: null,
  cloud: serverBackupCloud,
  inside: insideMappedFolders,
  always: () => [join(currentBackupRoot(), 'frameleaf-database')],
  managerState: () => join(currentBackupRoot(), 'frameleaf-manager'),
  // The photo server keeps its Cloud Backup keys in its library folder, unless told otherwise.
  photoKeys: () => {
    const media = operations.installation()?.mounts?.find((mount) => mount.target === '/data')?.source;
    return media ? join(media, 'frameleaf', 'identity') : null;
  },
});
const operations = new Operations(
  store,
  docker,
  releases,
  backups,
  (process.env.MANAGER_STORAGE_ROOTS ?? '').split(':').filter(Boolean),
  databaseStorage,
  process.env.MANAGER_UNRAID_AUTOSTART ?? (defaults.platform === 'unraid' ? new HostAutostart(docker, directory) : undefined),
);
const lifecycle = native ?? operations;
const managerVersion = await readFile(new URL('../package.json', import.meta.url), 'utf8')
  .then((text) => `v${JSON.parse(text).version}`)
  .catch(() => 'unknown version');
const currentBackupRoot = () => process.env.MANAGER_BACKUP_ROOT ?? backupRoot!;
const storageRoots = () => (process.env.MANAGER_STORAGE_ROOTS ?? '').split(':').filter(Boolean);
const folderSetup = () => runtime === 'docker' && broadRoots(storageRoots());
/** FL-1407: an earlier install that has since mapped the broad folders browses them for External folders only. */
const externalFolderSetup = () => runtime === 'docker' && !folderSetup() && externalRoots().length > 0;
/** A move's folder chosen by browsing is checked and created like a folder chosen in setup. */
async function ensureMoveFolder(path: string): Promise<void> {
  if (!folderSetup() && !(externalFolderSetup() && browsedOnEarlierInstall(path, storageRoots()))) return;
  // Named before anything is created: the mapping added for External folders is read-only, and a move writes.
  if (readOnlyMapping(path, await readFile('/proc/self/mountinfo', 'utf8').catch(() => '')))
    throw new Refusal('folder_mapping_read_only', 409, folderDetail(path));
  await ensureChosenFolder(path);
}
/** With a broad folder mapped, the places worth reporting are the folders in use, not /mnt. */
const mediaPlaces = () =>
  folderSetup() ? (operations.installation()?.mounts ?? []).filter((m) => m.type === 'bind').map((m) => m.source) : storageRoots();
/** What setup pre-fills and External folders must stay clear of: the real folders once installed. */
function folderDefaults() {
  const base = ('detectedPath' in defaults && defaults.detectedPath) || dirname(directory!);
  const installed = operations.installation();
  // FL-1321: new libraries only; an installed library always reports the folders it has.
  const fresh = newLibraryFolders(base, defaults.platform);
  return {
    media: installed?.mounts[0]?.source ?? fresh.media,
    database: installed?.databaseRoot ?? fresh.database,
    /** Thumbnails on a folder of their own (FL-1320), or null when they are with the photos. */
    thumbs: installed ? (thumbnailMount(installed.mounts)?.source ?? null) : null,
    backups: currentBackupRoot(),
    manager: directory!,
    /** Setup moves the database onto the drive Manager suggests, when it finds one. */
    fastDatabase: !installed && fresh.fastDatabase,
  };
}
/**
 * FL-1324: mounted media storage, the thumbnails' own folder, the database and the backup destination, each of
 * which can be on a different drive. A thumbnail or database folder Manager cannot see stays listed, as one it
 * can't measure.
 */
const drives = async () => {
  const measurable = measurableBy(await visibility());
  return storagePlaces(operations.installation(), { media: mediaPlaces(), backups: currentBackupRoot() }).map(
    (place) => ({ ...place, measurable: measurable(place.path, [place.use]) }),
  );
};
/**
 * Everything a troubleshooting run looks at: this library's containers (server, database, machine learning, LAN
 * discovery and any import runner), plus Manager's own container when Docker runs it.
 */
async function troubleshootingScope() {
  const installation = operations.installation();
  const inventory = await docker.inventory().catch(() => []);
  const containers = installation ? inventory.filter((c) => c.Config.Labels?.['app.frameleaf.manager'] === installation.id) : [];
  const self = runtime === 'docker' && /^[a-f0-9]{12}$/.test(process.env.HOSTNAME ?? '')
    ? inventory.find((c) => c.Id.startsWith(process.env.HOSTNAME!))
    : undefined;
  const secrets = [...containers, ...(self ? [self] : [])].flatMap((c) => secretEnvironmentValues(c.Config.Env ?? []));
  secrets.push(store.get<string>('database-password') ?? '');
  const extraFolders = installation
    ? Object.values(operations.containerSettings().services).flatMap((service) => service?.mounts ?? [])
    : [];
  const roots = redactionRoots(
    [
      ...[...(installation?.mounts ?? []), ...extraFolders].flatMap((m) => [m.source, m.target]),
      ...(process.env.MANAGER_STORAGE_ROOTS ?? '').split(':'),
      backupRoot!,
      directory!,
      installation?.databaseRoot ?? '',
      ...[...containers, ...(self ? [self] : [])].flatMap((c) =>
        (c.Mounts ?? []).flatMap((m) => (toHost(m.Source) !== m.Source ? [toHost(m.Source)] : [])),
      ),
    ],
    [...containers, ...(self ? [self] : [])].flatMap((c) => (c.Mounts ?? []).flatMap((m) => [m.Source, m.Destination])),
  );
  const clean = (text: string) => redactPaths(redact(text, secrets), roots);
  return { installation, containers, self, clean };
}
/** The drives under Manager's folders, with the drive suggested for the database and for thumbnails. */
async function driveReport(sizes: Parameters<typeof suggestFolders>[1]) {
  if (runtime !== 'docker') throw new Refusal('drive_detection_unavailable');
  const dockerRoot = await docker.compatibility().then((c) => c.dataRoot, () => undefined);
  const roots = [...new Set([...storageRoots(), ...defaults.roots])];
  // Unraid is recognised from its docker.cfg even when the template doesn't name the platform.
  return suggestFolders(await findDrives({ roots, dockerRoot, platform: process.env.MANAGER_PLATFORM || defaults.platform }), sizes);
}
// FL-1321: Check this server says when the database is on hard drives and a faster drive is there.
operations.driveReport = (sizes) => driveReport(sizes);
/** The port the administrator reached Manager on: never offered to, or accepted for, the Frameleaf stack. */
const managerPort = (request: Request) => originPort(security.requestOrigin(request));
const RequestKey = z.string().uuid();
const Password = z.string().min(14).max(256);

@Catch()
class Errors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status = error instanceof Refusal ? error.status : error instanceof ZodError ? 400 : 500;
    response.status(status).json({
      code:
        error instanceof Refusal
          ? error.code
          : error instanceof ZodError
            ? 'invalid_request'
            : 'manager_operation_failed',
      ...(error instanceof Refusal && error.detail ? { detail: error.detail } : {}),
    });
  }
}

@Controller('manager-api')
class Api {
  @Get('status') status(@Req() request: Request) {
    const claimed = security.claimed();
    return {
      claimed,
      claimProofRequired: !!native && !claimed,
      // FL-2555: DSM's own notification check asks on loopback. Browsers arrive through DSM's proxy, which adds the header.
      ...(process.env.MANAGER_FRAME_ORIGIN && !request.headers['x-forwarded-for']
        ? { alerts: { backup_failed: serverBackup.view()?.last?.state === 'failed', update_available: operations.updateWaiting() } }
        : {}),
    };
  }

  @Post('claim') async claim(@Body() input: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const claim = z.object({ name: z.string().min(1).max(120), password: Password }).strict();
    const value = (native ? claim.extend({ proof: z.string().max(64).optional() }) : claim).parse(input);
    if (native && !security.claimed()) requireNativeClaimProof(nativeClaimProof, 'proof' in value ? value.proof : undefined);
    await security.claim(value.name, value.password, security.clientAddress(request));
    if (native) {
      nativeClaimProof?.fill(0);
      await rm(join(store.directory, 'claim-key'), { force: true });
    }
    const session = await security.login(value.password);
    security.issueSession(response, session.session);
    return { csrf: session.csrf };
  }
  @Post('login') async login(@Body() input: unknown, @Res({ passthrough: true }) response: Response) {
    const { password } = z
      .object({ password: z.string().max(256) })
      .strict()
      .parse(input);
    const session = await security.login(password);
    security.issueSession(response, session.session);
    return { csrf: session.csrf };
  }
  @Post('logout') logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    security.logout(request, response);
    return { signedOut: true };
  }
  @Post('administrator') async administrator(@Body() input: unknown, @Res({ passthrough: true }) response: Response) {
    const value = z
      .object({
        name: z.string().trim().min(1).max(120),
        password: z.string().max(256),
        newPassword: Password.optional(),
      })
      .strict()
      .parse(input);
    const session = await security.updateAdministrator(value.name, value.password, value.newPassword);
    security.issueSession(response, session.session);
    return { csrf: session.csrf };
  }
  @Get('dashboard') async dashboard(@Req() request: Request) {
    const installation = operations.installation();
    const opened = new URL(security.requestOrigin(request)).hostname;
    if (homeIpv4(opened) && store.get('opened-address') !== opened) store.set('opened-address', opened);
    // Without an installation the switcher is optional; with one, an unreachable Docker still fails as before.
    const inventory = await docker.inventory().catch((error) => {
      if (installation) throw error;
      return [];
    });
    const containers = installation
      ? inventory.filter((c) => c.Config.Labels?.['app.frameleaf.manager'] === installation.id)
      : [];
    const host = await docker.compatibility().catch(() => null);
    return {
      csrf: security.session(request).csrf,
      installation,
      operations: operations.history(),
      autoUpdate: store.get<boolean>('auto-update') !== false,
      /** FL-973: the last update can be undone until `until`; `check` is the library check after it (FL-954). */
      rollback: await operations.rollbackStatus(),
      /** Other containers that can write to the library's folders: shown as a warning, never blocks. */
      otherWriters: await operations.otherWriters(),
      /** Why the last automatic update check could not start an update, until a later check does. */
      autoUpdateFailure: store.get<{ code: string; at: string }>('auto-update-failure'),
      profile: store.get('profile'),
      administrator: { name: store.get<{ name: string }>('administrator')?.name },
      managerOrigin: security.requestOrigin(request),
      backupRoot: currentBackupRoot(),
      folderSetup: folderSetup() ? folderDefaults() : null,
      /** FL-1407: the folders External folders must stay clear of, on an earlier install that mapped the broad folders. */
      externalFolders: installation && externalFolderSetup() ? folderDefaults() : null,
      /** FL-1318: whose fix steps and checks Check this server shows, before its first result. */
      checkHost: operations.checkHost(),
      host: {
        name: new URL(security.requestOrigin(request)).hostname,
        available: !!host,
        platform: host?.platform ?? 'Unavailable',
        version: host?.version ?? 'Unavailable',
        memory: host?.memory,
        processors: host?.processors,
        // ponytail: probed once per Manager start; a new GPU or driver shows after Manager restarts.
        acceleration: runtime === 'docker' ? await (acceleration ??= detectAcceleration()) : 'cpu',
      },
      summary: installation ? await operations.dashboardSummary().catch(() => null) : null,
      services: containers.map((c) => ({
        id: c.Id,
        service: c.Config.Labels['com.docker.compose.service'],
        running: c.State.Running,
        health: c.State.Health?.Status ?? 'unknown',
      })),
      storageRoots: (process.env.MANAGER_STORAGE_ROOTS ?? '').split(':').filter(Boolean),
      retainedMedia: store
        .history()
        .filter((o) => o.kind === 'move-library')
        .map((o) => store.get(`retained-media:${o.id}`))
        .filter(Boolean),
      databaseStorage: await databaseDefaults(),
      onboardingFinished: !!store.get('onboarding-finished'),
      /** FL-1742: what a Noodle Gallery import carried and left behind, as the importer reported it. */
      importedGallery: installation ? (store.get(`import-gallery:${installation.id}`) ?? null) : null,
      installations: hostInstallations(inventory, installation?.id, security.requestOrigin(request)),
      suggestedPort: suggestedPort(inventory, [managerPort(request)]),
      appUrl: installation ? new URL(`http://${new URL(security.requestOrigin(request)).hostname}:${installation.port}`).origin : null,
      librarySetup: installation
        ? await operations.libraryStatus().catch(() => ({ phase: 'unavailable', canFinish: false }))
        : null,
    };
  }
  @Get('sources') async sources() {
    const result = await operations.discover();
    return {
      sources: result.sources.map(publicSource),
      existingServers: result.existingServers.map(publicSource),
      refused: result.refused,
    };
  }
  @Post('source-review') sourceReview(@Body() input: unknown) {
    const { sourceId } = z.object({ sourceId: ReviewInput.shape.sourceId.unwrap() }).strict().parse(input);
    return operations.sourceReview(sourceId);
  }
  @Post('source-settings') sourceSettings(@Body() input: unknown) {
    const { sourceId, settings } = z
      .object({
        sourceId: ReviewInput.shape.sourceId.unwrap(),
        settings: z.record(z.string(), z.unknown()).nullable().optional(),
      })
      .strict()
      .parse(input);
    return settings === undefined
      ? operations.sourceSettings(sourceId)
      : operations.saveSourceSettings(sourceId, settings);
  }
  /** FL-1149 (Beta): other photo apps on this host, importable or with a reason code. */
  @Get('photo-app-sources') photoAppSources() {
    return operations.photoAppSources();
  }
  /** Stops the app (its database keeps running), captures it, and leaves the operation awaiting review. */
  @Post('photo-app-capture') async photoAppCapture(@Body() input: unknown) {
    const { container, key } = z.object({ container: containerId, key: RequestKey }).strict().parse(input);
    return { id: (await operations.startCommonCapture(container, key)).id };
  }
  /**
   * An export folder the owner made themselves (Ente Photos): nothing is stopped. The same review, preparation and
   * cancel routes follow; cancelling only discards what Manager read.
   */
  @Post('photo-app-folder') async photoAppFolder(@Body() input: unknown) {
    const { kind, path, key } = z
      .object({ kind: z.enum(folderImportKinds), path: z.string().min(1).max(4096), key: RequestKey })
      .strict()
      .parse(input);
    return { id: (await operations.startFolderImport(kind, path, key)).id };
  }
  @Post('photo-app-inspect') photoAppInspect(@Body() input: unknown) {
    const { operationId, tag } = z.object({ operationId: z.uuid(), tag: releaseTag.optional() }).strict().parse(input);
    return operations.inspectPhotoApp(operationId, tag);
  }
  @Post('photo-app-prepare') photoAppPrepare(@Body() input: unknown, @Req() request: Request) {
    return operations.preparePhotoApp(PhotoAppPrepareInput.parse(input), managerPort(request));
  }
  @Post('photo-app-cancel') async photoAppCancel(@Body() input: unknown) {
    const { operationId } = z.object({ operationId: z.uuid() }).strict().parse(input);
    await operations.cancelPhotoApp(operationId);
    return { cancelled: true };
  }
  /** FL-1324: each folder the library uses (media, thumbnails, database, backups), what it holds, and its drive's room. */
  @Get('storage') async storage() {
    return readStorage(
      storagePlaces(operations.installation(), {
        media: mediaPlaces(),
        backups: currentBackupRoot(),
        databaseRoots: folderSetup() ? [] : defaults.roots,
      }),
      undefined,
      // An imported library's thumbnail or database folder may be one only Docker reaches: listed, not measured.
      measurableBy(await visibility()),
    );
  }
  @Get('drives') driveList() {
    return driveReport({});
  }
  @Post('drives') driveListFor(@Body() input: unknown) {
    const size = z.number().int().positive().max(2 ** 53 - 1);
    return driveReport(
      z
        .object({ databaseBytes: size.optional(), thumbsBytes: size.optional(), databasePath: z.string().min(1).max(4096).optional() })
        .strict()
        .parse(input ?? {}),
    );
  }
  @Get('releases') available() {
    return releases.available();
  }
  @Post('review') review(@Body() input: unknown, @Req() request: Request) {
    return operations.review(ReviewInput.parse(input), managerPort(request));
  }
  @Post('install') install(@Body() input: unknown, @Req() request: Request) {
    const value = z.object({
      reviewId: z.string().uuid(), key: RequestKey, bootstrap: CommonImportBootstrapCredentials.optional(),
      approvalToken: z.uuid().optional(),
    }).strict().parse(input);
    if (value.bootstrap) security.requireImportBootstrapTransport(request);
    const { id } = operations.start(value.reviewId, value.key, value.bootstrap, value.approvalToken);
    return { id };
  }
  @Post('control') control(@Body() input: unknown) {
    const value = z
      .object({ action: z.enum(['start', 'stop', 'restart', 'backup']), key: RequestKey })
      .strict()
      .parse(input);
    return { id: operations.control(value.action, value.key).id };
  }
  @Get('container-settings') async containerSettings() {
    return { ...operations.containerSettings(), stack: await operations.renderedStack(), outside: await operations.changedOutside() };
  }
  @Post('container-settings') saveContainerSettings(@Body() input: unknown) {
    const { services, key } = z.object({ services: ServiceOverrides, key: RequestKey }).strict().parse(input);
    return { id: operations.reconfigure(services, key).id };
  }
  @Post('recover') async recover(@Body() input: unknown) {
    const value = z.object({ id: z.string().uuid() }).strict().parse(input);
    await operations.recover(value.id);
    return { sourceStopped: true };
  }
  @Post('resume') resume(@Body() input: unknown, @Req() request: Request) {
    const { id, bootstrap } = z.object({ id: z.string().uuid(), bootstrap: CommonImportBootstrapCredentials.optional() }).strict().parse(input);
    if (bootstrap) security.requireImportBootstrapTransport(request);
    return { id: operations.resume(id, bootstrap).id };
  }
  @Post('review-update') reviewUpdate(@Body() input: unknown) {
    const { tag } = z.object({ tag: ReviewInput.shape.tag }).strict().parse(input);
    return operations.reviewUpdate(tag);
  }
  @Post('update') update(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.update(id, key).id };
  }
  // FL-973: go back to the release before the last update, with the database as it was just before it.
  @Post('review-rollback') reviewRollback() {
    return operations.reviewRollback();
  }
  @Post('rollback') rollback(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.rollback(id, key).id };
  }
  @Post('auto-update') autoUpdate(@Body() input: unknown) {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(input);
    store.set('auto-update', enabled);
    return { enabled };
  }
  @Post('unlock-backups') async unlockBackups(@Body() input: unknown) {
    if (store.locked()) throw new Refusal('operation_in_progress');
    const { key } = z
      .object({ key: z.string().max(128) })
      .strict()
      .parse(input);
    await backups.unlock(key);
    return { unlocked: true };
  }
  @Get('backups') async snapshots() {
    return (await backups.list()).map(({ id, time }) => ({ id, time }));
  }
  /** FL-1732: delete one recovery point; the password is asked again because this cannot be undone. */
  @Post('backup-delete') async backupDelete(@Body() input: unknown) {
    const { id, password } = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), password: z.string().max(256) }).strict().parse(input);
    await security.confirm(password);
    await operations.deleteRecoveryPoint(id);
    return { ...(await backups.status()), protected: [...operations.protectedRecoveryPoints()] };
  }
  @Get('backup-status') async backupStatus() {
    return { ...(await backups.status()), protected: [...operations.protectedRecoveryPoints()] };
  }
  @Post('backup-key') async backupKey(@Body() input: unknown, @Res() response: Response) {
    const { password } = z
      .object({ password: z.string().max(256) })
      .strict()
      .parse(input);
    await security.confirm(password);
    const key = await backups.recoveryKey().catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Refusal('recovery_key_unavailable');
      throw error;
    });
    response.setHeader('Content-Disposition', 'attachment; filename="frameleaf-manager-recovery-key.txt"');
    response.type('application/octet-stream').send(key);
  }
  @Post('review-restore') reviewRestore(@Body() input: unknown, @Req() request: Request) {
    const { snapshot, databaseRoot, thumbnailFallback } = z
      .object({
        snapshot: z.string().regex(/^[a-f0-9]{64}$/),
        databaseRoot: ReviewInput.shape.databaseRoot,
        /** FL-1320: keep thumbnails in the photos folder because their own folder is gone. */
        thumbnailFallback: z.boolean().optional(),
      })
      .strict()
      .parse(input);
    return operations.reviewRestore(snapshot, databaseRoot, managerPort(request), thumbnailFallback);
  }
  @Post('folders') folders(@Body() input: unknown) {
    if (!folderSetup() && !externalFolderSetup()) throw new Refusal('folder_browsing_unavailable');
    return listFolders(z.object({ path: z.string().min(1).max(4096) }).strict().parse(input).path);
  }
  /** FL-1784: "New folder" in the folder browser. */
  @Post('create-folder') async createFolder(@Body() input: unknown) {
    if (!folderSetup() && !externalFolderSetup()) throw new Refusal('folder_browsing_unavailable');
    const { path, name } = z.object({ path: z.string().min(1).max(4096), name: z.string().min(1).max(255) }).strict().parse(input);
    if (readOnlyMapping(path, await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''))) throw new Refusal('folder_mapping_read_only', 409, folderDetail(path));
    return createFolder(path, name);
  }
  @Post('review-move') async reviewMove(@Body() input: unknown) {
    const { root } = z
      .object({ root: z.string().min(1).max(4096) })
      .strict()
      .parse(input);
    await ensureMoveFolder(root);
    return operations.reviewMove(root);
  }
  @Post('move-library') moveLibrary(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.move(id, key).id };
  }
  /** FL-1323: move thumbnails to a folder of their own, usually on a faster drive. The photos stay where they are. */
  @Post('review-thumbnail-move') async reviewThumbnailMove(@Body() input: unknown) {
    // FL-1784: `exact` puts thumbnails in `root` itself, the folder picked in the browser, not in a folder inside it.
    // FL-2152: `fresh` copies nothing: Frameleaf starts on a new, empty folder and makes every thumbnail again.
    const { root, exact, fresh } = z
      .object({ root: z.string().min(1).max(4096), exact: z.boolean().optional(), fresh: z.boolean().optional() })
      .strict()
      .parse(input);
    await ensureMoveFolder(root);
    return operations.reviewThumbnailMove(root, exact, fresh);
  }
  @Post('move-thumbnails') moveThumbnails(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.moveThumbnails(id, key).id };
  }
  /** FL-1323: thumbnails' own drive is missing; put them back with the photos and make them again. */
  @Post('review-thumbnails-home') reviewThumbnailsHome(@Body() input: unknown) {
    z.object({}).strict().parse(input ?? {});
    return operations.reviewThumbnailsHome();
  }
  @Post('thumbnails-home') thumbnailsHome(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.thumbnailsHome(id, key).id };
  }
  /** FL-1323: photos, database and thumbnails: where each is, how much it holds, and whether a drive is missing. */
  @Get('storage-usage') async storageUsage() {
    const usage = await operations.storageUsage();
    // Drive detection is a hint: without it the page lists each place without its drive or a suggestion.
    const drives = await driveReport({}).then((report) => report.drives, () => null);
    return { ...usage, drives, suggestions: drives ? storageSuggestions(drives, usage) : null };
  }
  @Post('stop-move') async stopMove(@Body() input: unknown) {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(input);
    await operations.stopMove(id);
    return { requested: true };
  }
  /** FL-1322: move the database to another folder or drive; the old folder is retained until removed. */
  @Post('review-database-move') reviewDatabaseMove(@Body() input: unknown) {
    const { databaseRoot } = z.object({ databaseRoot: ReviewInput.shape.databaseRoot }).strict().parse(input);
    return operations.reviewDatabaseMove(databaseRoot);
  }
  @Post('move-database') moveDatabase(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.moveDatabaseTo(id, key).id };
  }
  @Get('retained-databases') retainedDatabases() {
    return operations.retainedDatabases();
  }
  @Post('remove-retained-database') async removeRetainedDatabase(@Body() input: unknown) {
    const { path } = z.object({ path: z.string().min(1).max(4096) }).strict().parse(input);
    await operations.removeRetainedDatabase(path);
    return { removed: true };
  }
  @Post('restore') restore(@Body() input: unknown) {
    const { id, key } = z.object({ id: z.string().uuid(), key: RequestKey }).strict().parse(input);
    return { id: operations.restore(id, key).id };
  }
  @Post('logs') async logs(@Body() input: unknown) {
    const { id } = z
      .object({ id: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(input);
    const container = await docker.inspect(id),
      installation = operations.installation();
    if (!installation || container.Config.Labels?.['app.frameleaf.manager'] !== installation.id)
      throw new Refusal('not_a_managed_container', 403);
    // Exact values of secret-named environment variables are removed in addition to generic token and
    // credential patterns. Other values (NODE_ENV=production, NVIDIA_DRIVER_CAPABILITIES=all) are not secrets.
    return {
      logs: redact(await docker.logs(id), [
        ...secretEnvironmentValues(container.Config.Env),
        store.get<string>('database-password') ?? '',
      ]),
    };
  }
  /** Connection checks across the stack, for the Services screen. Details carry no paths or secrets. */
  @Post('diagnostics') async diagnostics(@Body() input: unknown) {
    z.object({}).strict().parse(input);
    const { installation, containers, clean } = await troubleshootingScope();
    const checks = await connectionChecks(docker, installation, containers, await drives());
    return { checks: checks.map((c) => ({ ...c, detail: clean(c.detail) })) };
  }
  /** One text file to post on the community: checks, problems found, activity and every service's log, redacted. */
  @Post('diagnostics-report') async diagnosticsReport(@Body() input: unknown, @Res() response: Response) {
    z.object({}).strict().parse(input);
    const { installation, containers, self, clean } = await troubleshootingScope();
    const [checks, host, logs] = await Promise.all([
      connectionChecks(docker, installation, containers, await drives()),
      docker.compatibility().catch(() => null),
      Promise.all(
        [...containers, ...(self ? [self] : [])].map(async (c) => ({
          service: c === self ? 'manager' : (c.Config.Labels?.['com.docker.compose.service'] ?? c.Name.replace(/^\//, '')),
          text: clean(await docker.logs(c.Id, { tail: 1000, since: '24h' }).catch((error: Error) => `(logs unavailable: ${error.message})`)),
        })),
      ),
    ]);
    const generated = new Date().toISOString();
    const text = renderReport({
      generated,
      manager: managerVersion,
      runtime: `${runtime} on ${defaults.platform}`,
      installation,
      host,
      checks: checks.map((c) => ({ ...c, detail: clean(c.detail) })),
      operations: operations
        .history()
        .slice(0, 15)
        .map((o) => ({
          kind: o.kind,
          state: o.state,
          step: o.step ?? undefined,
          error: o.error ? clean([o.error, o.detail].filter(Boolean).join(': ')) : undefined,
          created: new Date(o.createdAt).toISOString().slice(0, 19) + 'Z',
        })),
      logs,
    });
    response.setHeader('Content-Disposition', `attachment; filename="frameleaf-troubleshooting-${generated.slice(0, 10)}.txt"`);
    response.type('text/plain').send(text);
  }
  @Post('profile') profile(@Body() input: unknown) {
    const profile = z
      .object({
        firstName: z.string().min(1).max(80),
        lastName: z.string().max(80),
        email: z.email(),
        account: z.enum(['local', 'create', 'existing']),
      })
      .strict()
      .parse(input);
    store.set('profile', profile);
    return { saved: true, accountCreated: false };
  }
  @Post('finish-setup') async finishSetup(@Body() input: unknown) {
    z.object({}).strict().parse(input);
    const setup = (await operations.libraryStatus()) as { canFinish?: boolean };
    if (!setup?.canFinish) throw new Refusal('library_and_phone_setup_incomplete');
    store.set('onboarding-finished', Date.now());
    return { complete: true };
  }
  /** Finish onboarding without waiting for library preparation or a phone: the server just runs. */
  @Post('skip-setup') async skipSetup(@Body() input: unknown) {
    z.object({}).strict().parse(input);
    let dismissed = true;
    try {
      await operations.dismissLibrarySetup();
    } catch (error) {
      // A server from before setup could be dismissed: Manager still stops asking; the server carries on as it was,
      // and the owner is told so.
      if (!(error instanceof Refusal && error.code === 'server_refused_404')) throw error;
      dismissed = false;
    }
    store.set('onboarding-finished', Date.now());
    return { complete: true, dismissed };
  }
  @Post('retry-setup') async retrySetup(@Body() input: unknown) {
    z.object({}).strict().parse(input);
    return operations.libraryStatus(true);
  }
  @Get('server-backup') serverBackupView() {
    return serverBackup.view() ?? { state: 'unavailable' };
  }
  @Post('server-backup-turn-on') async serverBackupTurnOn(@Body() input: unknown) {
    await serverBackup.turnOn(input);
    return serverBackup.view();
  }
  @Post('server-backup-settings') serverBackupSettings(@Body() input: unknown) {
    serverBackup.setSettings(input);
    return serverBackup.view();
  }
  @Post('server-backup-turn-off') serverBackupTurnOff() {
    serverBackup.turnOff();
    return serverBackup.view();
  }
  @Post('server-backup-first-key') async serverBackupFirstKey() {
    return serverBackup.firstKey();
  }
  @Post('server-backup-key') async serverBackupKey(@Body() input: unknown) {
    const { password } = z
      .object({ password: z.string().max(256) })
      .strict()
      .parse(input);
    await security.confirm(password);
    return serverBackup.key();
  }
  @Post('server-backup-key-saved') serverBackupKeySaved() {
    serverBackup.confirmKeySaved();
    return serverBackup.view();
  }
  @Post('server-backup-run') async serverBackupRun() {
    await serverBackup.backUp().catch((error) => {
      throw error instanceof Refusal ? error : new Refusal(reasonOf(error), 502);
    });
    return serverBackup.view();
  }
  @Post('server-backup-check') async serverBackupCheck(@Body() input: unknown) {
    z.object({}).strict().parse(input);
    await serverBackup.check().catch((error) => {
      throw error instanceof Refusal ? error : new Refusal(reasonOf(error), 502);
    });
    return serverBackup.view();
  }
  @Post('server-backup-stop') serverBackupStop() {
    serverBackup.stop();
    return serverBackup.view();
  }
  @Post('server-backup-browse') serverBackupBrowse(@Body() input: unknown) {
    return serverBackup.browse(input);
  }
  @Post('server-backup-contents') serverBackupContents(@Body() input: unknown) {
    return serverBackup.contents(input);
  }
  @Post('server-backup-restore') async serverBackupRestore(@Body() input: unknown) {
    await serverBackup.restore(input);
    return serverBackup.view();
  }
  @Post('server-backup-cloud-link') async serverBackupCloudLink(@Req() request: Request) {
    await cloudly((cloud) => cloud.startLink(new URL(security.requestOrigin(request)).hostname));
    return serverBackup.view();
  }
  @Post('server-backup-cloud-check') async serverBackupCloudCheck() {
    const state = await cloudly((cloud) => cloud.checkLink());
    // With one place on offer there is nothing to ask; with several, the screen asks.
    if (state === 'linked') await cloudly((cloud) => cloud.setLocation()).catch(() => undefined);
    return { ...serverBackup.view(), linking: state };
  }
  @Post('server-backup-cloud-usage') async serverBackupCloudUsage() {
    return cloudly((cloud) => cloud.usage());
  }
  @Post('server-backup-cloud-disconnect') async serverBackupCloudDisconnect() {
    await serverBackup.disconnect().catch((error) => {
      throw error instanceof Refusal ? error : new Refusal(reasonOf(error), 502);
    });
    return serverBackup.view();
  }
  @Post('server-backup-key-copy') async serverBackupKeyCopy(@Body() input: unknown) {
    const { password, passphrase } = z.object({ password: z.string().max(256), passphrase: z.string().max(1024).nullable() }).strict().parse(input);
    await security.confirm(password);
    const work = passphrase === null ? serverBackup.dropKeyCopy() : serverBackup.keepKeyCopy(passphrase);
    await work.catch((error) => {
      throw error instanceof Refusal ? error : new Refusal(reasonOf(error), 502);
    });
    return serverBackup.view();
  }
  @Post('server-backup-adopt-key-copy') async serverBackupAdoptKeyCopy(@Body() input: unknown) {
    const { passphrase } = z.object({ passphrase: z.string().max(1024) }).strict().parse(input);
    await serverBackup.adoptKeyCopy(passphrase).catch((error) => {
      throw error instanceof Refusal ? error : new Refusal(reasonOf(error), 502);
    });
    return serverBackup.view();
  }
  @Post('server-backup-restored-settings') serverBackupRestoredSettings() {
    return { restored: serverBackup.restoredSettings() };
  }
  @Post('server-backup-apply-restored') async serverBackupApplyRestored() {
    const { skipped } = await serverBackup.applyRestoredSettings();
    return { ...serverBackup.view(), skipped };
  }
  @Post('server-backup-cloud-purge') async serverBackupCloudPurge() {
    return { purge: await cloudly((cloud) => cloud.purge()) };
  }
  @Post('server-backup-delete') async serverBackupDelete(@Body() input: unknown) {
    const { password } = z.object({ password: z.string().max(256) }).strict().parse(input);
    await security.confirm(password);
    const purge = await serverBackup.deleteBackups().catch((error) => {
      throw error instanceof Refusal ? error : new Refusal(reasonOf(error), 502);
    });
    return { ...serverBackup.view(), purge };
  }
  @Post('server-backup-keep') async serverBackupKeep() {
    await cloudly(() => serverBackup.keepBackups());
    return { ...serverBackup.view(), purge: null };
  }
  @Post('server-backup-cloud-locations') async serverBackupCloudLocations() {
    return { locations: await cloudly((cloud) => cloud.locations()) };
  }
  @Post('server-backup-cloud-location') async serverBackupCloudLocation(@Body() input: unknown) {
    const { locationId } = z.object({ locationId: z.string().min(1).max(64) }).strict().parse(input);
    await cloudly((cloud) => cloud.setLocation(locationId));
    return serverBackup.view();
  }
  @Post('server-backup-cloud-machines') async serverBackupCloudMachines() {
    return { machines: await cloudly((cloud) => cloud.takeoverCandidates()) };
  }
  @Post('server-backup-cloud-takeover') async serverBackupCloudTakeover(@Body() input: unknown) {
    const { instanceId } = z.object({ instanceId: z.uuid() }).strict().parse(input);
    await cloudly((cloud) => cloud.askTakeover(instanceId));
    return serverBackup.view();
  }
  @Post('server-backup-cloud-takeover-check') async serverBackupCloudTakeoverCheck() {
    const answer = await cloudly((cloud) => cloud.checkTakeover());
    return { ...serverBackup.view(), takeover: answer.status };
  }
  @Post('server-backup-adopt-key') async serverBackupAdoptKey(@Body() input: unknown) {
    const { key } = z.object({ key: z.string().max(200) }).strict().parse(input);
    try {
      await serverBackup.adoptKey(key);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(error instanceof z.ZodError ? 'server_backup_key_wrong' : reasonOf(error), error instanceof z.ZodError ? 409 : 502);
    }
    return serverBackup.view();
  }
  @Post('export') async configuration(@Body() input: unknown, @Res() response: Response) {
    const { password } = z
      .object({ password: z.string().max(256) })
      .strict()
      .parse(input);
    await security.confirm(password); // fresh credential proof, independent of the existing browser session
    response.setHeader('Content-Disposition', 'attachment; filename="frameleaf-manager-recovery.json"');
    response.type('application/octet-stream').send(
      JSON.stringify({
        schemaVersion: 1,
        installation: operations.installation(),
        compose: await readFile(join(operations.directory(), 'compose.json'), 'utf8'),
        // The stack reads the password from a mounted file, so the compose text no longer carries it.
        databasePassword: store.get('database-password'),
        application: store.get('application-config'),
        recoveryKey: await backups.recoveryKey().catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        }),
        mediaIncluded: false,
      }),
    );
  }
}
@Module({ controllers: [Api] })
class ManagerModule {}

/** Prints the banner and startup details, mounts the request log and API, then listens. */
async function main() {
  process.umask(0o077);
  const version = managerVersion;
  print(renderBanner('Frameleaf Manager', version));
  log(`starting ${version} on ${defaults.platform} (${runtime}); state ${directory}, backups ${backupRoot}`);
  await mkdir(directory!, { recursive: true, mode: 0o700 });
  const cert = join(directory!, 'tls.crt'),
    key = join(directory!, 'tls.key');
  const http = !native && security.origin?.startsWith('http://');
  if (!native && !http) {
    try {
      await stat(cert);
      await stat(key);
    } catch {
      await command('openssl', selfSignedCertificateArguments(origin, key, cert));
      await chmod(key, 0o600);
    }
  }
  const httpsOptions = native
    ? native.httpsOptions()
    : http ? undefined : { cert: await readFile(cert), key: await readFile(key) };
  store.interrupt();
  // Dumps, recovery records and restore reviews left by settled operations, and old release bundles.
  if (!native) await operations.prune();
  const app = await NestFactory.create(ManagerModule, {
    logger: false,
    bodyParser: false,
    httpsOptions,
  });
  app.use(requestLog());
  app.use(desktopApi(store, security, new DesktopGrants(store, security, !!native), lifecycle, native ?? undefined));
  app.use(security.guard);
  if (native) {
    // Native management uses the desktop UI; Docker recovery/import routes cannot operate on native state.
    const credentials = new Set(['/manager-api/status', '/manager-api/claim', '/manager-api/login', '/manager-api/logout', '/manager-api/administrator']);
    app.use((request: Request, response: Response, next: express.NextFunction) => {
      if (credentials.has(request.path)) return next();
      response.status(409).json({ code: 'native_action_unavailable' });
    });
  }
  app.use(express.json({ limit: '32kb' }));
  app.useGlobalFilters(new Errors());
  let ui = fileURLToPath(new URL('../ui/dist', import.meta.url));
  if (process.env.MANAGER_UI_DIRECTORY) {
    // The platform package supplies original UI assets through a read-only mount.
    // Restrict the override to this one path; never expose arbitrary host/state folders.
    if (process.env.MANAGER_UI_DIRECTORY !== '/run/frameleaf-ui' ||
        await realpath('/run/frameleaf-ui') !== '/run/frameleaf-ui' ||
        await realpath('/run/frameleaf-ui/index.html') !== '/run/frameleaf-ui/index.html')
      throw new Error('Invalid mounted Manager UI directory');
    ui = '/run/frameleaf-ui';
    app.use(async (request: Request, response: Response, next: express.NextFunction) => {
      if (request.path.startsWith('/manager-api/')) return next();
      try {
        const file = resolve(ui, '.' + decodeURIComponent(request.path === '/' ? '/index.html' : request.path));
        if (!file.startsWith(ui + '/') || await realpath(file) !== file || !(await stat(file)).isFile())
          return response.sendStatus(404);
        next();
      } catch { response.sendStatus(404); }
    });
  }
  app.use(express.static(ui, { index: 'index.html', dotfiles: 'deny' }));
  app.enableShutdownHooks();
  if (native) {
    await app.listen(nativeAddress!.port, nativeAddress!.host);
    try {
      // A process that cannot acquire the listener must not replace the running Manager's proof.
      if (nativeClaimProof) await publishNativeClaimProof(store.directory, nativeClaimProof);
    } catch (error) {
      await app.close();
      throw error;
    }
  } else if (http) await app.listen(9443, '0.0.0.0');
  else {
    // Docker: browsers send a typed "IP:port" as http://, so redirect it instead of an empty reply.
    await app.init();
    await new Promise<void>((done) => sharePortWithRedirect(app.getHttpServer()).listen(9443, '0.0.0.0', done));
  }
  log(`ready, listening on port ${native ? nativeAddress!.port : 9443} (${http ? 'http' : 'https'})`);
  if (native) process.stdout.write(JSON.stringify(native.ready(origin!)) + '\n');
  // ponytail: fixed 6-hour check; add quiet-hours scheduling if owners ask for updates at a set time.
  else {
    setInterval(() => serverBackup.tick().catch((error) => console.error(`manager: scheduled server backup skipped: ${error?.code ?? error}`)), 60_000).unref();
    setInterval(() => operations.autoUpdate().catch((error) => console.error(`manager: automatic update skipped: ${error?.code ?? error}`)), 6 * 3_600_000).unref();
    if (process.env.MANAGER_FRAME_ORIGIN) {
      // DSM tells about a new release, so the list is kept fresh while automatic updates are off.
      const lookForReleases = () => void releases.available().catch((error) => console.error(`manager: releases not read: ${error?.code ?? error}`));
      lookForReleases();
      setInterval(lookForReleases, 6 * 3_600_000).unref();
    }
    // A stopped or missing server is no error: it is told on a later pass.
    const reportHomeAddress = () => void operations.reportHomeAddress().catch((error) => {
      if (!(error instanceof Refusal)) console.error(`manager: home address not reported: ${error?.code ?? error}`);
    });
    let httpsSettled = false;
    const enableHttps = async () => {
      if (httpsSettled) return;
      try {
        httpsSettled = await operations.enableHttps();
      } catch (error: any) {
        if (!(error instanceof Refusal)) console.error(`manager: HTTPS port not published yet: ${error?.code ?? error}`);
      }
    };
    const homeNetwork = () => { reportHomeAddress(); void enableHttps(); };
    homeNetwork();
    setInterval(homeNetwork, HOME_ADDRESS_REPORT_MS).unref();
  }
}
main().catch(() => {
  process.stderr.write('Frameleaf Manager could not start; check its mounted configuration.\n');
  process.exitCode = 1;
});
