import { AssetSharingPlaceKind, type AssetSharingResponseDto } from '@frameleaf/sdk';
import {
  hasNewSharing,
  isNewActivity,
  isPrivateItem,
  markSharingSeen,
  restoreSharingSeen,
  sharingHere,
  sharingSeenAt,
} from '$lib/frameleaf/viewer/viewer-sharing';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const place = {
  albumId: 'album-1',
  kind: AssetSharingPlaceKind.Album,
  name: 'Lake weekend',
  memberCount: 4,
  reactionCount: 2,
  commentCount: 1,
  unseen: true,
  latestActivityAt: '2026-12-10T10:00:00.000Z',
};

const sharing = (overrides: Partial<AssetSharingResponseDto> = {}): AssetSharingResponseDto => ({
  isOwner: true,
  places: [],
  partners: [],
  directShares: [],
  sharedLinkCount: 0,
  own: { reactionCount: 0, unseen: false, latestActivityAt: null },
  ...overrides,
});

describe('viewer sharing', () => {
  beforeEach(() => {
    authManager.setUser(userAdminFactory.build({ id: 'user-a' }));
    authManager.setPreferences(preferencesFactory.build());
  });

  afterEach(() => {
    authManager.reset();
    localStorage.clear();
  });

  it('reads an item shared nowhere as private, with nothing to react to', () => {
    expect(isPrivateItem(sharing())).toBe(true);
    expect(sharingHere(sharing()).social).toBe(false);
    expect(isPrivateItem(sharing({ sharedLinkCount: 1 }))).toBe(false);
    expect(isPrivateItem(sharing({ isOwner: false }))).toBe(false);
  });

  it('counts the place the viewer was opened from, and the item itself anywhere else', () => {
    const answer = sharing({ places: [place], own: { reactionCount: 5, unseen: false, latestActivityAt: null } });
    expect(sharingHere(answer, 'album-1')).toMatchObject({ place, albumId: 'album-1', count: 3, unseen: true });
    expect(sharingHere(answer, 'elsewhere')).toMatchObject({ place: null, albumId: undefined, count: 5, social: true });
    expect(sharingHere(answer)).toMatchObject({ place: null, count: 5 });
  });

  it('is new until this item and place have been seen up to the latest activity', () => {
    const here = sharingHere(sharing({ places: [place] }), 'album-1');
    expect(hasNewSharing('asset-1', here)).toBe(true);
    markSharingSeen('asset-1', 'album-1', '2026-12-09T00:00:00.000Z');
    expect(hasNewSharing('asset-1', here)).toBe(true);
    markSharingSeen('asset-1', 'album-1', place.latestActivityAt);
    expect(sharingSeenAt('asset-1', 'album-1')).toBe(place.latestActivityAt);
    expect(hasNewSharing('asset-1', here)).toBe(false);
    // Seen in one place is not seen in another, nor on another item.
    expect(sharingSeenAt('asset-1')).toBeNull();
    expect(hasNewSharing('asset-2', here)).toBe(true);
    expect(hasNewSharing('asset-1', { ...here, unseen: false })).toBe(false);
  });

  it('puts back what had been seen when the conversation never loaded', () => {
    markSharingSeen('asset-3', undefined, '2026-12-01T00:00:00.000Z');
    markSharingSeen('asset-3', undefined, place.latestActivityAt);
    restoreSharingSeen('asset-3', undefined, '2026-12-01T00:00:00.000Z');
    expect(sharingSeenAt('asset-3')).toBe('2026-12-01T00:00:00.000Z');
    // Nothing had been seen: the mark goes, so the item is new again.
    restoreSharingSeen('asset-3', undefined, null);
    expect(sharingSeenAt('asset-3')).toBeNull();
    // Nothing was marked when the panel opened: nothing to undo.
    markSharingSeen('asset-3', undefined, place.latestActivityAt);
    restoreSharingSeen('asset-3', undefined, undefined);
    expect(sharingSeenAt('asset-3')).toBe(place.latestActivityAt);
  });

  it('reads a stored mark that is not text as unseen', () => {
    localStorage.setItem(
      'frameleaf-viewer-sharing-seen:user-a',
      JSON.stringify({ 'asset-1:album-1': { toString: null } }),
    );
    expect(sharingSeenAt('asset-1', 'album-1')).toBeNull();
    expect(hasNewSharing('asset-1', sharingHere(sharing({ places: [place] }), 'album-1'))).toBe(true);
  });

  it('marks entries by others after what had been seen', () => {
    const at = '2026-12-10T10:00:00.000Z';
    expect(isNewActivity({ createdAt: at, userId: 'them' }, 'me', undefined)).toBe(false);
    expect(isNewActivity({ createdAt: at, userId: 'them' }, 'me', null)).toBe(true);
    expect(isNewActivity({ createdAt: at, userId: 'me' }, 'me', null)).toBe(false);
    expect(isNewActivity({ createdAt: at, userId: 'them' }, 'me', '2026-12-11T00:00:00.000Z')).toBe(false);
    expect(isNewActivity({ createdAt: at, userId: 'them' }, 'me', '2026-12-09T00:00:00.000Z')).toBe(true);
  });

  it('scopes seen marks per signed-in user, ignores unauthenticated calls, and clears on AuthLogout', () => {
    const here = sharingHere(sharing({ places: [place] }), 'album-1');

    markSharingSeen('asset-1', 'album-1', place.latestActivityAt);
    expect(hasNewSharing('asset-1', here)).toBe(false);
    expect(localStorage.getItem('frameleaf-viewer-sharing-seen:user-a')).toContain('asset-1');
    expect(localStorage.getItem('frameleaf-viewer-sharing-seen')).toBeNull();

    // Switching to another account must not suppress their unseen badge.
    authManager.setUser(userAdminFactory.build({ id: 'user-b' }));
    expect(sharingSeenAt('asset-1', 'album-1')).toBeNull();
    expect(hasNewSharing('asset-1', here)).toBe(true);

    // Unauthenticated callers neither read nor write localStorage.
    authManager.reset();
    markSharingSeen('asset-2', 'album-1', place.latestActivityAt);
    expect(sharingSeenAt('asset-2', 'album-1')).toBeNull();

    // Logging out purges stored user-scoped seen keys.
    eventManager.emit('AuthLogout');
    expect(localStorage.getItem('frameleaf-viewer-sharing-seen:user-a')).toBeNull();
  });
});
