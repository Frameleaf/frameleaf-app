import { TakeoutState, type ImportConnectionResponseDto, type TakeoutResponseDto } from '@frameleaf/sdk';
import {
  mdiCameraOutline,
  mdiCloudSyncOutline,
  mdiDropbox,
  mdiGoogleDrive,
  mdiImageMultipleOutline,
  mdiMessageImageOutline,
  mdiMicrosoftOnedrive,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';

/**
 * Cloud-drive imports (FL-1016; the approved prototype's `ImportConnectors.jsx`): what each kind of
 * drive is called and offers, where its page is, and how a connection and its run read on that page.
 * The server names a kind of source with a plain string (`GET /import-connections/providers`); a kind
 * this file does not know is not offered, and one the server does not list is hidden.
 */
export const DRIVE_IDS = ['webdav', 'dropbox', 'onedrive', 'google-drive'] as const;
export type DriveId = (typeof DRIVE_IDS)[number];

export type DriveSource = {
  id: DriveId;
  /** The brand's own name, never translated. WebDAV's tile is named by `titleKey` instead. */
  name: string;
  titleKey?: Translations;
  icon: string;
  blurbKey: Translations;
  carries: Translations[];
  /** Whose sign-in window opens (Dropbox, Microsoft, Google); absent for an app password. */
  signIn?: string;
  /** The provider's phone-upload folder, whose photos go to the timeline without an album. */
  timeline?: string;
  /** The folders are picked in the provider's own window (Google Drive, owner 2026-11-22). */
  picks?: boolean;
};

export const DRIVE_SOURCES: Record<DriveId, DriveSource> = {
  webdav: {
    id: 'webdav',
    name: 'Nextcloud',
    titleKey: 'frameleaf_drive_webdav_name',
    icon: mdiCloudSyncOutline,
    blurbKey: 'frameleaf_drive_webdav_blurb',
    carries: [
      'frameleaf_drive_carries_albums',
      'frameleaf_drive_carries_favourites',
      'frameleaf_drive_carries_captions',
    ],
  },
  dropbox: {
    id: 'dropbox',
    name: 'Dropbox',
    icon: mdiDropbox,
    blurbKey: 'frameleaf_drive_dropbox_blurb',
    carries: ['frameleaf_drive_carries_albums', 'frameleaf_drive_carries_captions'],
    signIn: 'Dropbox',
    timeline: 'Camera Uploads',
  },
  onedrive: {
    id: 'onedrive',
    name: 'OneDrive',
    icon: mdiMicrosoftOnedrive,
    blurbKey: 'frameleaf_drive_onedrive_blurb',
    carries: ['frameleaf_drive_carries_albums', 'frameleaf_drive_carries_captions'],
    signIn: 'Microsoft',
    timeline: 'Camera Roll',
  },
  'google-drive': {
    id: 'google-drive',
    name: 'Google Drive',
    icon: mdiGoogleDrive,
    blurbKey: 'frameleaf_drive_google_blurb',
    carries: ['frameleaf_drive_carries_albums', 'frameleaf_drive_carries_captions'],
    signIn: 'Google',
    picks: true,
  },
};

export const isDriveId = (value: string | null | undefined): value is DriveId => DRIVE_IDS.includes(value as DriveId);

/**
 * Sources that are planned and not built (the mock's dashed "Later" tiles). Kept as one list so a
 * later change turns an entry into a live tile by giving it somewhere to go.
 */
export const LATER_SOURCES: { id: string; icon: string; titleKey: Translations; bodyKey: Translations }[] = [
  {
    id: 'flickr',
    icon: mdiImageMultipleOutline,
    titleKey: 'frameleaf_drive_later_flickr',
    bodyKey: 'frameleaf_drive_later_flickr_body',
  },
  {
    id: 'smugmug',
    icon: mdiCameraOutline,
    titleKey: 'frameleaf_drive_later_smugmug',
    bodyKey: 'frameleaf_drive_later_smugmug_body',
  },
  {
    id: 'chats',
    icon: mdiMessageImageOutline,
    titleKey: 'frameleaf_drive_later_chats',
    bodyKey: 'frameleaf_drive_later_chats_body',
  },
];

export type DriveStep = 'connect' | 'folders' | 'connected';

/** One drive's page: `?area=backup&section=cloud-drive&source=…&connection=…&run=…&step=…`. */
export const cloudDriveUrl = (
  params: { source?: string; connection?: string; run?: string; step?: DriveStep; albums?: boolean } = {},
) =>
  commandCenterUrl('backup', 'cloud-drive', {
    source: params.source,
    connection: params.connection,
    run: params.run,
    step: params.step,
    albums: params.albums === undefined ? undefined : params.albums ? 'on' : 'off',
  });

export const SIGN_IN_REQUIRED = 'sign_in_required';
/** `ImportConnectorWorkerService`: the source refused the saved sign-in. */
export const ERROR_SIGN_IN = 'import_connection_sign_in_required';
/** The server ran out of room while staging the import. */
export const ERROR_NO_SPACE = 'takeout_no_space';

const NEXTCLOUD = 'Nextcloud';
const WEBDAV = 'WebDAV';

/**
 * A connection is named "<what> (<who>)", as the server names one made by signing in
 * ("Dropbox (taylor@example.test)"); this page names a WebDAV one the same way.
 */
export const webdavDisplayName = (nextcloud: boolean, username: string, address: string) => {
  let host = address;
  try {
    host = new URL(address).host;
  } catch {
    // An address the server accepted always parses; the typed text stands in for one that did not.
  }
  // Cut inside the brackets, which `driveIdentity` reads the name back by; the username gives way to the host.
  // Whole characters only: half of one is not text the server can store.
  const room = 176 - host.length;
  let who = '';
  for (const character of username) {
    if (who && who.length + character.length > room) {
      break;
    }
    who += character;
  }
  return `${nextcloud ? NEXTCLOUD : WEBDAV} (${`${who} on ${host}`.slice(0, 180)})`;
};

/** Who a connection signs in as, and whether a WebDAV one is a Nextcloud. */
export const driveIdentity = (connection: Pick<ImportConnectionResponseDto, 'displayName'>) => {
  const match = /^(.+?) \((.+)\)$/s.exec(connection.displayName);
  return match
    ? { label: match[1], account: match[2], nextcloud: match[1] === NEXTCLOUD }
    : { label: '', account: connection.displayName, nextcloud: false };
};

/** What a drive is called inside a sentence: a WebDAV server is a Nextcloud only when it was connected as one. */
export const driveName = (source: DriveSource, connection: Pick<ImportConnectionResponseDto, 'displayName'>) =>
  source.id === 'webdav' ? driveIdentity(connection).label || source.name : source.name;

/** What a root is called: the last part of its path. Google Drive's roots are ids, named by `names`. */
export const rootName = (root: string, names?: Map<string, string>) =>
  names?.get(root) ?? root.split('/').findLast((part) => part !== '') ?? root;

/** The root that is the whole drive, and the one that is the photos at its top outside any folder (the server's `LOOSE_ROOT`). */
export const WHOLE_ROOT = '';
export const LOOSE_ROOT = '.';

/**
 * What a connection's roots bring in. No roots at all is the whole drive too: a drive with no folders to choose
 * between is saved that way. Google Drive's roots are what was picked there, so this is not asked of it.
 */
export const driveChoice = (roots: string[]) => {
  const whole = roots.length === 0 || roots.includes(WHOLE_ROOT);
  return {
    whole,
    /** The photos outside any folder come in. */
    loose: whole || roots.includes(LOOSE_ROOT),
    folders: whole ? [] : roots.filter((root) => root !== LOOSE_ROOT),
  };
};

/** What the daily check looks through, in the same words on every page; takes `name`. */
export const nightlyKey = (roots: string[]): Translations => {
  const { whole, loose, folders } = driveChoice(roots);
  if (whole) {
    return 'frameleaf_drive_daily_everything';
  }
  if (loose) {
    return folders.length > 0 ? 'frameleaf_drive_daily_folders_loose' : 'frameleaf_drive_daily_loose';
  }
  return 'frameleaf_drive_daily_help';
};

export type RunScreen = 'checking' | 'review' | 'importing' | 'done' | 'stopped';

/** Which screen a run is on. `stopped` is a run the person cancelled: there is nothing left to show. */
export const runScreen = (run: Pick<TakeoutResponseDto, 'phase' | 'state'>): RunScreen => {
  if (run.state === TakeoutState.Cancelled) {
    return 'stopped';
  }
  // A job that has just finished reads as the next step a moment before the phase says so.
  if (run.phase === 'completed' || run.state === TakeoutState.Completed) {
    return 'done';
  }
  if (run.phase === 'review' || run.state === TakeoutState.Review) {
    return 'review';
  }
  return run.phase === 'importing' ? 'importing' : 'checking';
};

const WORKING = new Set<TakeoutState>([
  TakeoutState.Queued,
  TakeoutState.Scanning,
  TakeoutState.Importing,
  TakeoutState.Paused,
  TakeoutState.Cancelling,
]);
/** A job is at work on the run, so the page keeps asking how far it is. */
export const isRunWorking = (run: Pick<TakeoutResponseDto, 'state'>) => WORKING.has(run.state);

/** A run the person should be taken back to when they open its drive: at work, waiting for them, or stopped part-way. */
export const needsAttention = (run: Pick<TakeoutResponseDto, 'counts' | 'phase' | 'state'>) =>
  isRunWorking(run) ||
  // Nothing left to review when the check found nothing, or a newer one took its photos over.
  (run.state === TakeoutState.Review && run.counts.ready > 0) ||
  (run.state === TakeoutState.Failed && run.phase === 'importing');

export type RunProblem = 'sign-in' | 'space' | 'source';

/** Why a run stopped, as far as the server says: a new sign-in is wanted, the library is full, or the drive could not be read. */
export const runProblem = (
  run: Pick<TakeoutResponseDto, 'state' | 'errorCode'>,
  connection: Pick<ImportConnectionResponseDto, 'status'>,
): RunProblem | undefined => {
  if (run.state !== TakeoutState.Failed) {
    return;
  }
  if (run.errorCode === ERROR_SIGN_IN || connection.status === SIGN_IN_REQUIRED) {
    return 'sign-in';
  }
  return run.errorCode === ERROR_NO_SPACE ? 'space' : 'source';
};

/** Photos and videos a run added or found already here, and how many it set out to bring. */
export const runProgress = (run: Pick<TakeoutResponseDto, 'counts'>) => {
  const { imported, matched, items, skipped } = run.counts;
  return { done: imported + matched, total: Math.max(items - skipped, imported + matched) };
};

/** The server's own words for a WebDAV address or sign-in it refused (`webdav.source.ts`, `webdav.transport.ts`). */
const REFUSED_SIGN_IN = 'The server refused this sign-in. Sign in again.';
const UNREACHABLE = new Set(['The server could not be reached', 'The server did not answer in time']);

const PRIVATE_ADDRESS = 'This is a private address. Allow private addresses to connect to it.';

export type ConnectProblem = 'refused' | 'unreachable' | 'private' | 'other';
/**
 * Which of the mock's connect errors a refused WebDAV connection is; anything else is said in the
 * server's words. `private` is an https address on the home network, which needs the same say-so as
 * an http one.
 */
export const connectProblem = (message: string | undefined): ConnectProblem => {
  if (message === REFUSED_SIGN_IN) {
    return 'refused';
  }
  if (message === PRIVATE_ADDRESS) {
    return 'private';
  }
  return message !== undefined && UNREACHABLE.has(message) ? 'unreachable' : 'other';
};

/** An app password is at least this long (owner decision; the server refuses a shorter one). */
export const APP_PASSWORD_MIN = 8;
/** An http address, read as the server reads it, which it allows only on the home network and only when asked. */
export const isPlainHttp = (address: string) =>
  URL.canParse(address.trim()) && new URL(address.trim()).protocol === 'http:';
