import { CloudLinkState, getCloudStatus, type CloudStatusResponseDto } from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

/** This server's Frameleaf Cloud link, as everything outside the Cloud settings shows it. */
export type CloudLinkSummary = {
  linked: boolean;
  /** Frameleaf Cloud ended the link (FL-2230): "Link ended", not "Not linked". */
  revoked: boolean;
  /** Why Frameleaf Cloud ended it, when it said. */
  revokedReason: string | null;
  account: string | null;
};

/**
 * FL-2349: the link as an administrator's status reads it. Pages that already hold the status (the
 * cloud manager's) read it through here, so an ended link is told from one never made in one place.
 */
export const cloudLinkFromStatus = (
  status: Pick<CloudStatusResponseDto, 'state'> & Partial<Pick<CloudStatusResponseDto, 'revoked' | 'account'>>,
): CloudLinkSummary => {
  const revoked = status.state === CloudLinkState.Revoked;
  return {
    linked: status.state === CloudLinkState.Linked,
    revoked,
    revokedReason: (revoked && status.revoked?.reason) || null,
    account: status.account?.label ?? null,
  };
};

/**
 * FL-2342: the one read of the link for the account menu and Create, so they cannot disagree. An administrator
 * reads the link itself (`/admin/cloud/status`); a member, who cannot, reads whether Frameleaf Cloud is on.
 */
export const readCloudLink = async (): Promise<CloudLinkSummary> => {
  if (!authManager.user.isAdmin) {
    return { linked: featureFlagsManager.value.frameleafCloud, revoked: false, revokedReason: null, account: null };
  }
  return cloudLinkFromStatus(await getCloudStatus());
};
