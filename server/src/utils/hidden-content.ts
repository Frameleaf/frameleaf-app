import { BadRequestException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetVisibility } from 'src/enum.js';
import { getLockedOwnerId } from 'src/utils/locked.js';

export type SuppressionScope = 'owned' | 'visible';

export type SuppressionPreferences = {
  tagIds: string[];
  personIds: string[];
  /** FL-58: the owner's own pets; an asset is suppressed when the owner confirmed one of them in it */
  petIds: string[];
  scope: SuppressionScope;
};

export type HiddenContentFilter = SuppressionPreferences & {
  userId: string;
  includeNsfw: boolean;
};

export type HiddenContentQueryOptions = {
  excludeNsfw?: boolean;
  hiddenContent?: HiddenContentFilter;
  onlyHiddenContent?: HiddenContentFilter;
  /**
   * FL-195: the viewer, in an elevated (PIN-unlocked) session, whose own revealed locks (marks and
   * detections, `REVEALED_LOCK_REASONS`) an ordinary read shows like any other item. Server derived;
   * never set for a shared link or an ordinary session, and it never reveals anyone else's media.
   */
  revealLockedOwnerId?: string;
  /**
   * FL-446 (owner decision, October 17, 2026): the viewer. Media someone else owns that matches its
   * owner's Locked rules (people, pets and tags marked Locked) is hidden from them, whatever their own
   * session allows: such items reach partners only, as locked copies (FL-326), never through albums,
   * shared spaces, links, item shares or Studio. The viewer's own media is left to their own filter
   * (`hiddenContent`). Server derived (`getOthersRulesQueryOptions`). `null` exempts nobody, for a read
   * every member sees alike (a shared space's panels, `everyOwnersRules`).
   */
  othersRulesViewerId?: string | null;
  /**
   * When reading a shared space in an elevated (PIN-unlocked) session, allows another member's
   * Locked-rule items if that member opted in to sharing Locked items in one of these spaces.
   */
  sharedSpaceLockedAlbumIds?: string[];
  sharedSpaceLockedViewerId?: string;
};

export const emptySuppressionPreferences = (): SuppressionPreferences => ({
  tagIds: [],
  personIds: [],
  petIds: [],
  scope: 'owned',
});

export const hasHiddenContentFilter = (filter?: HiddenContentFilter): filter is HiddenContentFilter => {
  return (
    !!filter &&
    (filter.includeNsfw || filter.tagIds.length > 0 || filter.personIds.length > 0 || filter.petIds.length > 0)
  );
};

export const hasSuppressionPreferences = (
  preferences?: SuppressionPreferences,
): preferences is SuppressionPreferences => {
  return (
    !!preferences &&
    (preferences.tagIds.length > 0 || preferences.personIds.length > 0 || preferences.petIds.length > 0)
  );
};

/** FL-195: the reveal half of the privacy options, for an elevated session only. */
export const getRevealQueryOptions = (auth: AuthDto): Pick<HiddenContentQueryOptions, 'revealLockedOwnerId'> => {
  const revealLockedOwnerId = getLockedOwnerId(auth);
  return revealLockedOwnerId ? { revealLockedOwnerId } : {};
};

/**
 * FL-446: other owners' Locked-rule matches are hidden from this viewer (`othersRulesViewerId`). Every
 * read that can return media someone else owns — an album, a shared space, an album timeline, search
 * or map within an album, an album download, album activity, the sync streams — adds these options.
 */
export const getOthersRulesQueryOptions = (auth: AuthDto): Pick<HiddenContentQueryOptions, 'othersRulesViewerId'> => ({
  othersRulesViewerId: auth.sharedLink ? null : auth.user.id,
});

/** FL-446: every owner's Locked-rule matches are hidden, the viewer's own included. */
export const everyOwnersRules: Pick<HiddenContentQueryOptions, 'othersRulesViewerId'> = { othersRulesViewerId: null };

/** The `code` of a refusal to share something Locked or hidden by a Locked rule, so an app can say why in its own words. */
export const LOCKED_NOT_SHARED = 'locked_not_shared';

/**
 * FL-2513: an unlocked session shows its owner's rule matches (people, pets and tags marked Locked) like any
 * other photo, although no link, share or cast may carry them. Only such a session is told which they are; never
 * an API key, a shared link or a session that has not entered the PIN.
 */
export const showsOwnRuleMatches = (auth: AuthDto): boolean =>
  !auth.sharedLink && !!auth.session?.hasElevatedPermission && hasHiddenContentFilter(auth.suppressedContent);

/** Marks the viewer's own items that their Locked rules hide from everyone else (`hiddenByRules`). */
export const markHiddenByRules = async (
  auth: AuthDto,
  assets: { id: string; ownerId?: string; hiddenByRules?: boolean }[],
  getHiddenContentAssetIds: (ids: string[], options: HiddenContentQueryOptions) => Promise<Set<string>>,
): Promise<void> => {
  const own = showsOwnRuleMatches(auth) ? assets.filter(({ ownerId }) => ownerId === auth.user.id) : [];
  if (own.length === 0) {
    return;
  }
  const hidden = await getHiddenContentAssetIds([...new Set(own.map(({ id }) => id))], everyOwnersRules);
  for (const asset of own) {
    if (hidden.has(asset.id)) {
      asset.hiddenByRules = true;
    }
  }
};

/**
 * FL-2517: marks the viewer's own Locked copies of a partner's items (`partnerLocked`), which may not be
 * printed or added to a book or calendar. Only told to a session that has entered the PIN.
 */
export const markPartnerLocked = async (
  auth: AuthDto,
  assets: { id: string; ownerId?: string; visibility?: AssetVisibility | string; partnerLocked?: boolean }[],
  getPartnerCopyAssetIds: (ids: string[], ownerId: string) => Promise<Set<string>>,
): Promise<void> => {
  if (auth.sharedLink || !auth.session?.hasElevatedPermission) {
    return;
  }
  const locked = assets.filter(
    ({ ownerId, visibility }) => ownerId === auth.user.id && visibility === AssetVisibility.Locked,
  );
  if (locked.length === 0) {
    return;
  }
  const copies = await getPartnerCopyAssetIds([...new Set(locked.map(({ id }) => id))], auth.user.id);
  for (const asset of locked) {
    if (copies.has(asset.id)) {
      asset.partnerLocked = true;
    }
  }
};

export const getHiddenContentQueryOptions = (auth: AuthDto): HiddenContentQueryOptions => {
  if (auth.hiddenContent) {
    return { hiddenContent: auth.hiddenContent };
  }

  return auth.hideNsfwAssets ? { excludeNsfw: true } : getRevealQueryOptions(auth);
};

export type SuppressibleEntity = 'person' | 'pet' | 'tag';

const suppressedIdsFor = (filter: HiddenContentFilter, entity: SuppressibleEntity) =>
  entity === 'person' ? filter.personIds : entity === 'pet' ? filter.petIds : filter.tagIds;

/**
 * Owner decision (September 22, 2026): while the session is not unlocked, a person, pet or tag the
 * owner suppressed answers exactly like one that does not exist. `auth.hiddenContent` is only set
 * for such a session, so an unlocked one always sees its suppressed entities. This checks the id
 * itself; a tag nested under a suppressed tag is caught in SQL (`tagIsSuppressed`).
 */
export const isSuppressedWhileLocked = (auth: AuthDto, entity: SuppressibleEntity, id: string): boolean => {
  return !!auth.hiddenContent && suppressedIdsFor(auth.hiddenContent, entity).includes(id);
};

export const getSuppressedOnlyQueryOptions = (auth: AuthDto): HiddenContentQueryOptions => {
  return {
    onlyHiddenContent: auth.suppressedContent ?? emptyHiddenContentFilter(auth.user.id),
    ...getRevealQueryOptions(auth),
  };
};

export const requireSuppressedOnlyAccess = (auth: AuthDto, suppressedOnly?: boolean) => {
  if (!suppressedOnly) {
    return;
  }

  if (auth.sharedLink) {
    throw new BadRequestException('suppressedOnly is not available for shared links');
  }

  if (!auth.session?.hasElevatedPermission) {
    throw new BadRequestException('suppressedOnly requires an elevated session');
  }
};

export const getPrivacyQueryOptions = (auth: AuthDto, suppressedOnly?: boolean): HiddenContentQueryOptions => {
  requireSuppressedOnlyAccess(auth, suppressedOnly);
  return suppressedOnly ? getSuppressedOnlyQueryOptions(auth) : getHiddenContentQueryOptions(auth);
};

export const emptyHiddenContentFilter = (userId: string): HiddenContentFilter => ({
  userId,
  includeNsfw: false,
  ...emptySuppressionPreferences(),
});
