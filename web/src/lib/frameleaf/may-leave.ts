import { AssetVisibility } from '@frameleaf/sdk';

/**
 * Whether an item may reach other people: a public link, sharing with people, a copy sent, a cast. A Locked
 * item never may, not even with the PIN entered, and neither may one the owner's Locked rules hide
 * (`hiddenByRules`, FL-2513): a link would announce it and then show nothing.
 * The owner's own tools do not ask here: after the PIN, Studio, printing, editing in another app and the
 * rest take such an item like any other (FL-195, `isRevealedLock`).
 */
export const mayLeave = (asset: { visibility?: AssetVisibility | string; hiddenByRules?: boolean }): boolean =>
  asset.visibility !== AssetVisibility.Locked && !asset.hiddenByRules;

/**
 * A live update, or an edit's answer, doesn't say whether a Locked rule hides the photo. For one that a rule hid,
 * `reload` asks, so Send, Share and Cast come back only once no rule does. When that fails, it stays hidden.
 */
export const askHiddenByRules = <T extends { hiddenByRules?: boolean }>(
  updated: T,
  reload: () => Promise<T>,
): Promise<T> => reload().catch(() => ({ ...updated, hiddenByRules: true }));
