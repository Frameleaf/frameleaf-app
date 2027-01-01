/**
 * The Overview picture's own readings (FL-2540): what arrives from iCloud Photos and added folders, and how the
 * drive is shared out. A source that could not be read says so; it never looks fine.
 */
import type { ICloudConnectionsResponseDto, LibraryResponseDto } from '@frameleaf/sdk';
import type { Words } from '$lib/frameleaf/backup-overview';
import { icloudStatus, icloudStatusKey, icloudStatusTone } from '$lib/frameleaf/icloud-sync';
import { isScanActive, scanNeedsAttention } from '$lib/frameleaf/libraries';

type Tone = 'good' | 'warn' | 'bad' | 'off';
/** `at`: when it last finished. `name`: the one to look at. */
export type Arrival = { tone: Tone; status: Words; at?: string; name?: string };

export const UNREAD: Arrival = { tone: 'off', status: { key: 'frameleaf_backup_state_unread' } };

const TONES = { neutral: 'off', info: 'good', success: 'good', warning: 'warn', danger: 'bad' } as const;
const WORST: readonly Tone[] = ['bad', 'warn', 'good', 'off'];
const latest = (times: (string | null | undefined)[]) =>
  times.filter((time): time is string => !!time).sort((a, b) => Date.parse(b) - Date.parse(a))[0];

/** The signed-in person's own iCloud connections; the server never tells an administrator about anybody else's. */
export const icloudArrival = (answer: ICloudConnectionsResponseDto | null): Arrival => {
  if (!answer) {
    return UNREAD;
  }
  const all = answer.connections
    .map((connection) => {
      const status = icloudStatus(connection);
      return { connection, status, tone: TONES[icloudStatusTone(status)] as Tone };
    })
    .sort((a, b) => WORST.indexOf(a.tone) - WORST.indexOf(b.tone));
  const first = all[0];
  if (!first) {
    return { tone: 'off', status: { key: 'frameleaf_overview_ai_none' } };
  }
  return {
    tone: first.tone,
    status: {
      key: first.status === 'completed' ? 'frameleaf_overview_up_to_date' : icloudStatusKey(first.status),
    },
    at: latest(all.map(({ connection, status }) => (status === 'completed' ? connection.run?.finishedAt : null))),
  };
};

export const foldersArrival = (libraries: readonly LibraryResponseDto[] | null): Arrival => {
  if (!libraries) {
    return UNREAD;
  }
  const folders = libraries.filter((library) => !library.deletedAt && library.importPaths.length > 0);
  if (folders.length === 0) {
    return { tone: 'off', status: { key: 'frameleaf_folders_empty_title' } };
  }
  const failed = folders.filter(({ scan }) => scan && scanNeedsAttention(scan));
  if (failed.length > 0) {
    return {
      tone: 'warn',
      status: { key: 'frameleaf_overview_home_folders_failed', values: { count: failed.length } },
      name: failed[0].name,
    };
  }
  const at = latest(folders.map(({ scan, refreshedAt }) => scan?.finishedAt ?? refreshedAt));
  if (folders.some(({ scan }) => isScanActive(scan))) {
    return { tone: 'good', status: { key: 'frameleaf_libraries_status_running' }, at };
  }
  if (folders.some(({ scan, refreshedAt }) => !scan?.finishedAt && !refreshedAt)) {
    return { tone: 'off', status: { key: 'frameleaf_libraries_not_checked' }, at };
  }
  return { tone: 'good', status: { key: 'frameleaf_overview_up_to_date' }, at };
};

export type DrivePart = { id: 'photos' | 'previews' | 'other' | 'free'; bytes: number };

/**
 * The drive's bar. The parts are drawn only when they fit in what is used: originals can be on other drives, and
 * previews are not measured until the first night. Otherwise it is what is used and what is free.
 */
export const driveParts = (
  disk: { used: number; free: number },
  known: { photos?: number; previews?: number | null },
): DrivePart[] => {
  const { photos, previews } = known;
  const free: DrivePart = { id: 'free', bytes: disk.free };
  const parts: DrivePart[] =
    photos === undefined || previews === undefined || previews === null || photos + previews > disk.used
      ? [{ id: 'other', bytes: disk.used }, free]
      : [
          { id: 'photos', bytes: photos },
          { id: 'previews', bytes: previews },
          { id: 'other', bytes: disk.used - photos - previews },
          free,
        ];
  return parts.filter(({ bytes }) => bytes > 0);
};
