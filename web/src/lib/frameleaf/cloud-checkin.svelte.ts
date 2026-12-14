/**
 * FL-2030 (prototype `settings-v2/cloud/checkin.mjs`): what Frameleaf says when Frameleaf Cloud has
 * stopped hearing from this server. One wording for the Overview and the Frameleaf Cloud page.
 */
import { CloudLinkState, type CloudStatusResponseDto } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import { backupWhen } from '$lib/frameleaf/backup-overview';
import { cloudManager } from '$lib/managers/cloud-manager.svelte';

/** Owner, 2026-12-12: so many missed in a row before anything is said; one dropped connection never shows. */
export const CHECKIN_MISSED = 3;

export type CheckinTrouble = 'failing' | 'relink' | 'twice';
export type CheckinState = CheckinTrouble | 'checking' | 'still' | 'worked';

/** What is wrong with the check-ins, the one that only the person can put right first. */
export const checkinTrouble = (
  status: Pick<CloudStatusResponseDto, 'state' | 'relinkRequested' | 'cloneSuspected' | 'heartbeatFailures'> | null,
): CheckinTrouble | null => {
  if (status?.state !== CloudLinkState.Linked) {
    return null;
  }
  if (status.relinkRequested) {
    return 'relink';
  }
  if (status.cloneSuspected) {
    return 'twice';
  }
  return status.heartbeatFailures >= CHECKIN_MISSED ? 'failing' : null;
};

/** One page's view of the check-ins: the server's state, and what "Check in now" on that page came to. */
export class CloudCheckin {
  #busy = $state(false);
  #tried = $state<'still' | 'worked' | null>(null);
  /** The link the last try was made on: what it came to says nothing about another one. */
  #link = $state<string | null>();

  state: CheckinState | null = $derived.by(() => {
    const trouble = checkinTrouble(cloudManager.status);
    if (trouble === 'relink' || trouble === 'twice') {
      return trouble;
    }
    if (this.#busy) {
      return 'checking';
    }
    if (trouble === 'failing') {
      return this.#tried === 'still' ? 'still' : 'failing';
    }
    const status = cloudManager.status;
    return this.#tried === 'worked' && status?.state === CloudLinkState.Linked && status.linkedAt === this.#link
      ? 'worked'
      : null;
  });

  checkIn = async () => {
    this.#busy = true;
    try {
      await cloudManager.checkIn();
      this.#link = cloudManager.status?.linkedAt;
      this.#tried = 'worked';
    } catch {
      this.#tried = 'still';
      // the failed try may have found out that the server has to be linked again
      await cloudManager.refresh({ includeProducts: false, includeBackupCoverage: false });
    } finally {
      this.#busy = false;
    }
  };
}

export const checkinKey = (state: CheckinState, part: 'title' | 'body') =>
  `frameleaf_cloud_silent_${state}_${part}` as Translations;

/** When the cloud last heard from this server, for a sentence; the day it was linked when it never has since. */
export const lastHeard = (
  status: Pick<CloudStatusResponseDto, 'lastContactAt' | 'linkedAt'> | null,
  options: { locale?: string; sentence?: boolean | 'open' },
) => {
  const at = status?.lastContactAt ?? status?.linkedAt;
  return at ? backupWhen(new Date(at), options) : null;
};
