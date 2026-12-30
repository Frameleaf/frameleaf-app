import { AccountKind } from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';

/**
 * FL-814: a child account can't make public links, link a Frameleaf account, name a legacy contact, or
 * share its library with anyone but its guardians. The server refuses all of it (`utils/account-kind.ts`),
 * so nothing here offers it. This is the one check every screen uses.
 */
export const isChildAccount = (): boolean =>
  authManager.authenticated && authManager.user.accountKind === AccountKind.Child;

/** A child's guardians always receive their photos: that sharing can't be stopped from the child's account. */
export const isMyGuardian = (userId: string): boolean =>
  isChildAccount() && (authManager.user.guardianIds ?? []).includes(userId);
