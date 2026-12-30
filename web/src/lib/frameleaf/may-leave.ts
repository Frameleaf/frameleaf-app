import { AssetVisibility } from '@frameleaf/sdk';

/**
 * Whether an item may leave Frameleaf: a public link, sharing with people, a copy sent, a cast, a print,
 * a movie, Studio or another app. A Locked item never may, not even with the PIN entered (it then behaves
 * like any other item in every way but this), and neither may one the owner's Locked rules hide
 * (`hiddenByRules`, FL-2513): a link would announce it and then show nothing. Every way out asks here.
 */
export const mayLeave = (asset: { visibility?: AssetVisibility | string; hiddenByRules?: boolean }): boolean =>
  asset.visibility !== AssetVisibility.Locked && !asset.hiddenByRules;
