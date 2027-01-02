import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { UserPreferencesUpdateDto, mapPreferences } from 'src/dtos/user-preferences.dto.js';
import { UserMetadataKey } from 'src/enum.js';
import { LOOK_FEATURES, LOOK_SPOTS, LookLayout, LookSpot, UserMetadataItem } from 'src/types.js';
import { USUAL_LOOK_LAYOUTS } from 'src/utils/look-layout.js';
import {
  TRASH_REUPLOAD_WINDOW_MS,
  assertPreferencesRevision,
  changesLockedRules,
  getPreferences,
  getPreferencesPartial,
  getPreferencesRevision,
  isTrashReuploadOpen,
  mergePreferences,
  relockMinutesOf,
  restrictPreferencesUpdate,
  uploadSkipSince,
  withoutServerOnlyPreferences,
  withoutStoredLockedRuleIds,
} from 'src/utils/preferences.js';

const stored = (value: Record<string, unknown>) =>
  [{ key: UserMetadataKey.Preferences, value }] as unknown as UserMetadataItem[];

describe('preferences (FL-77 admin casting permission)', () => {
  it('stores false, zero and changed arrays while dropping empty/default/unknown values without mutation', () => {
    const preferences = getPreferences([]);
    preferences.memories.duration = 0;
    preferences.emailNotifications.albumInvite = false;
    preferences.privacy.suppression.personIds = ['fixture-person'];
    Object.assign(preferences.folders, { sidebarWeb: undefined });
    Object.assign(preferences.tags, { enabled: null });
    preferences.notifications = { locale: '' };
    Object.assign(preferences, { unknownPreference: { enabled: true } });
    const before = structuredClone(preferences);

    const partial = getPreferencesPartial(preferences);

    expect(partial).toEqual({
      memories: { duration: 0 },
      emailNotifications: { albumInvite: false },
      privacy: { suppression: { personIds: ['fixture-person'] } },
    });
    expect(partial.privacy?.suppression?.personIds).toBe(preferences.privacy.suppression.personIds);
    expect(preferences).toEqual(before);
  });

  describe('getPreferences', () => {
    it('defaults to casting allowed by the administrator and off for the user', () => {
      expect(getPreferences([]).cast).toEqual({ gCastEnabled: false, adminDisabled: false });
    });

    it('reads the stored administrator decision alongside the user choice', () => {
      expect(getPreferences(stored({ cast: { gCastEnabled: true, adminDisabled: true } })).cast).toEqual({
        gCastEnabled: true,
        adminDisabled: true,
      });
    });

    it('turns star ratings on for an account that never chose (D6), and keeps a stored choice', () => {
      expect(getPreferences([]).ratings.enabled).toBe(true);
      expect(getPreferences(stored({ ratings: { enabled: false } })).ratings.enabled).toBe(false);
      expect(getPreferences(stored({ ratings: { enabled: true } })).ratings.enabled).toBe(true);

      const off = mergePreferences(getPreferences([]), { ratings: { enabled: false } }, 'user');
      expect(getPreferencesPartial(off)).toEqual({ ratings: { enabled: false } });
    });

    it('splits downloads at a decimal 4 GB by default (D5), and keeps a stored size exactly', () => {
      expect(getPreferences([]).download.archiveSize).toBe(4_000_000_000);
      expect(getPreferences(stored({ download: { archiveSize: 4 * 1024 ** 3 } })).download.archiveSize).toBe(
        4_294_967_296,
      );
    });
  });

  describe('mapPreferences', () => {
    it('reports casting off while an administrator has turned it off', () => {
      const preferences = getPreferences(stored({ cast: { gCastEnabled: true, adminDisabled: true } }));
      expect(mapPreferences(preferences).cast).toEqual({ gCastEnabled: false, adminDisabled: true });
    });

    it("reports the user's own choice when the administrator allows casting", () => {
      const preferences = getPreferences(stored({ cast: { gCastEnabled: true } }));
      expect(mapPreferences(preferences).cast).toEqual({ gCastEnabled: true, adminDisabled: false });
    });

    it('does not change unrelated groups', () => {
      const preferences = getPreferences(stored({ memories: { enabled: false } }));
      expect(mapPreferences(preferences).memories).toEqual(preferences.memories);
    });
  });

  describe('Where your photos are processed (FL-1484)', () => {
    it('lets Frameleaf Cloud be used unless the person keeps their photos at home', () => {
      expect(getPreferences([]).cloudProcessing.enabled).toBe(true);
      expect(getPreferences(stored({ cloudProcessing: { enabled: false } })).cloudProcessing.enabled).toBe(false);
    });

    it('is the person’s own choice: an administrator cannot change it', () => {
      const current = getPreferences([]);
      expect(restrictPreferencesUpdate(current, { cloudProcessing: { enabled: false } }, 'admin')).not.toHaveProperty(
        'cloudProcessing',
      );
      expect(
        restrictPreferencesUpdate(current, { cloudProcessing: { enabled: false } }, 'user').cloudProcessing,
      ).toEqual({ enabled: false });
    });
  });

  describe('Lock again after (FL-517)', () => {
    it('lasts an hour unless the account chose 5 or 15 minutes', () => {
      expect(relockMinutesOf(getPreferences([]))).toBe(60);
      expect(relockMinutesOf(getPreferences(stored({ lockedPin: { relockMinutes: 15 } })))).toBe(15);
      expect(relockMinutesOf(getPreferences(stored({ lockedPin: { relockMinutes: 7 } })))).toBe(60);
    });

    it('is the account’s own choice: an administrator cannot change it', () => {
      const current = getPreferences([]);
      expect(restrictPreferencesUpdate(current, { lockedPin: { relockMinutes: 5 } }, 'admin')).not.toHaveProperty(
        'lockedPin',
      );
      expect(restrictPreferencesUpdate(current, { lockedPin: { relockMinutes: 5 } }, 'user').lockedPin).toEqual({
        relockMinutes: 5,
      });
    });
  });

  describe('restrictPreferencesUpdate as the user', () => {
    it('drops an attempt to set the administrator flag', () => {
      const current = getPreferences([]);
      expect(restrictPreferencesUpdate(current, { cast: { adminDisabled: true } }, 'user').cast).toEqual({});
      expect(restrictPreferencesUpdate(current, { cast: { adminDisabled: false } }, 'user').cast).toEqual({});
    });

    it('lets the user turn casting on while it is allowed', () => {
      const current = getPreferences([]);
      expect(restrictPreferencesUpdate(current, { cast: { gCastEnabled: true } }, 'user').cast).toEqual({
        gCastEnabled: true,
      });
    });

    it('refuses to turn casting on while an administrator has turned it off', () => {
      const current = getPreferences(stored({ cast: { adminDisabled: true } }));
      expect(() => restrictPreferencesUpdate(current, { cast: { gCastEnabled: true } }, 'user')).toThrow(
        ForbiddenException,
      );
    });

    it("keeps the user's stored choice when a save sends casting as off while it is turned off", () => {
      const current = getPreferences(stored({ cast: { gCastEnabled: true, adminDisabled: true } }));
      const merged = mergePreferences(current, { cast: { gCastEnabled: false }, ratings: { enabled: false } }, 'user');
      expect(merged.cast).toEqual({ gCastEnabled: true, adminDisabled: true });
      expect(merged.ratings.enabled).toBe(false);
    });

    it('passes updates without a cast group through untouched', () => {
      const current = getPreferences(stored({ cast: { adminDisabled: true } }));
      const dto = { memories: { enabled: false } };
      expect(restrictPreferencesUpdate(current, dto, 'user')).toBe(dto);
    });
  });

  describe('restrictPreferencesUpdate as an administrator', () => {
    it("turns casting off without overwriting the user's own choice", () => {
      const current = getPreferences(stored({ cast: { gCastEnabled: true } }));
      const merged = mergePreferences(current, { cast: { gCastEnabled: false, adminDisabled: true } }, 'admin');
      expect(merged.cast).toEqual({ gCastEnabled: true, adminDisabled: true });
      expect(getPreferencesPartial(merged)).toMatchObject({ cast: { gCastEnabled: true, adminDisabled: true } });
      expect(mapPreferences(merged).cast).toEqual({ gCastEnabled: false, adminDisabled: true });
    });

    it("lets the user's own choice apply again when casting is allowed", () => {
      const current = getPreferences(stored({ cast: { gCastEnabled: true, adminDisabled: true } }));
      const merged = mergePreferences(current, { cast: { adminDisabled: false } }, 'admin');
      expect(merged.cast).toEqual({ gCastEnabled: true, adminDisabled: false });
      expect(getPreferencesPartial(merged)).toEqual({ cast: { gCastEnabled: true } });
      expect(mapPreferences(merged).cast).toEqual({ gCastEnabled: true, adminDisabled: false });
    });

    it('still lets an administrator change the casting preference while casting is allowed', () => {
      const current = getPreferences([]);
      const merged = mergePreferences(current, { cast: { gCastEnabled: true } }, 'admin');
      expect(merged.cast).toEqual({ gCastEnabled: true, adminDisabled: false });
    });
  });

  describe('getPreferencesRevision (FL-77 stale-save rejection)', () => {
    it('is the same for equal stored preferences whatever their key order', () => {
      const first = getPreferences(stored({ memories: { enabled: false, duration: 9 }, ratings: { enabled: false } }));
      const second = getPreferences(stored({ ratings: { enabled: false }, memories: { duration: 9, enabled: false } }));
      expect(getPreferencesRevision(first)).toBe(getPreferencesRevision(second));
    });

    it('leaves "Pause all" on the Downloads page out, and loads preferences stored before it (FL-1745)', () => {
      const older = getPreferences(stored({ boards: { showInPhotos: true } }));
      expect(older.boards).toEqual({ showInPhotos: true, downloadsPaused: false });
      const paused = getPreferences(stored({ boards: { showInPhotos: true, downloadsPaused: true } }));
      expect(paused.boards.downloadsPaused).toBe(true);
      expect(getPreferencesRevision(paused)).toBe(getPreferencesRevision(older));
      expect(getPreferencesRevision(getPreferences(stored({ boards: { downloadsPaused: true } })))).toBe(
        getPreferencesRevision(getPreferences([])),
      );
      // a settings save keeps it, and the settings response does not show it
      expect(getPreferencesPartial(paused)).toEqual({ boards: { showInPhotos: true, downloadsPaused: true } });
      expect(mapPreferences(paused).boards).toEqual({ showInPhotos: true });
    });

    it('leaves "Pause all" out of the stored value the sync stream sends (FL-1745)', () => {
      const value = { boards: { showInPhotos: true, downloadsPaused: true }, memories: { enabled: false } };
      expect(withoutServerOnlyPreferences(value)).toEqual({
        boards: { showInPhotos: true },
        memories: { enabled: false },
      });
      expect(withoutServerOnlyPreferences({ boards: { downloadsPaused: false }, cast: {} })).toEqual({ cast: {} });
      // FL-1979: neither are the dismissed automation suggestions
      expect(withoutServerOnlyPreferences({ automations: { dismissedSuggestions: ['a'] }, ...value })).toEqual({
        boards: { showInPhotos: true },
        memories: { enabled: false },
      });
      // nothing to leave out: the same value, untouched
      const plain = { boards: { showInPhotos: true } };
      expect(withoutServerOnlyPreferences(plain)).toBe(plain);
      expect(value.boards.downloadsPaused).toBe(true);
    });

    it('treats values equal to the defaults as not stored', () => {
      expect(getPreferencesRevision(getPreferences(stored({ memories: { enabled: true } })))).toBe(
        getPreferencesRevision(getPreferences([])),
      );
    });

    it('changes when any stored value changes, including values a response masks', () => {
      const base = getPreferencesRevision(getPreferences(stored({ cast: { adminDisabled: true } })));
      const userChoice = getPreferencesRevision(
        getPreferences(stored({ cast: { adminDisabled: true, gCastEnabled: true } })),
      );
      const archive = getPreferencesRevision(
        getPreferences(stored({ cast: { adminDisabled: true }, download: { archiveSize: 1_234_567 } })),
      );
      const locked = getPreferencesRevision(
        getPreferences(
          stored({
            cast: { adminDisabled: true },
            privacy: { suppression: { personIds: ['c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c'] } },
          }),
        ),
      );
      expect(new Set([base, userChoice, archive, locked]).size).toBe(4);
    });

    it('is what mapPreferences reports and survives a round trip through storage', () => {
      const merged = mergePreferences(getPreferences([]), { download: { archiveSize: 1_234_567 } }, 'user');
      const reloaded = getPreferences(stored(getPreferencesPartial(merged) as Record<string, unknown>));
      expect(mapPreferences(merged).revision).toBe(getPreferencesRevision(reloaded));
      expect(mapPreferences(reloaded, 'admin').revision).toBe(mapPreferences(reloaded).revision);
    });
  });

  describe('mergePreferences with expectedRevision', () => {
    it('applies an update made against the current revision and never stores the revision', () => {
      const current = getPreferences(stored({ ratings: { enabled: false } }));
      const expectedRevision = getPreferencesRevision(current);
      const merged = mergePreferences(current, { expectedRevision, memories: { duration: 7 } }, 'admin');
      expect(merged.memories.duration).toBe(7);
      expect(merged.ratings.enabled).toBe(false);
      expect(merged).not.toHaveProperty('expectedRevision');
      expect(getPreferencesPartial(merged)).toEqual({ memories: { duration: 7 }, ratings: { enabled: false } });
    });

    it('rejects an update made against an older revision without changing anything', () => {
      const loaded = getPreferences([]);
      const expectedRevision = getPreferencesRevision(loaded);
      const changedElsewhere = getPreferences(stored({ people: { minimumFaces: 8 } }));
      expect(() =>
        mergePreferences(changedElsewhere, { expectedRevision, people: { minimumFaces: 2 } }, 'admin'),
      ).toThrow(ConflictException);
      expect(changedElsewhere.people.minimumFaces).toBe(8);
    });

    it('rejects a stale save from the account itself too', () => {
      const current = getPreferences(stored({ emailNotifications: { enabled: false } }));
      expect(() => assertPreferencesRevision(current, getPreferencesRevision(getPreferences([])))).toThrow(
        ConflictException,
      );
    });

    it('keeps accepting updates that do not send a revision', () => {
      const current = getPreferences(stored({ people: { minimumFaces: 8 } }));
      expect(mergePreferences(current, { people: { minimumFaces: 2 } }, 'user').people.minimumFaces).toBe(2);
    });
  });

  describe('Locked choices and administrators', () => {
    const personId = 'c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c';
    const tagId = '0b8f7e6d-5c4b-4a39-8281-7f6e5d4c3b2a';

    it("never shows an administrator the account's Locked people, pets or tags", () => {
      const preferences = getPreferences(
        stored({ privacy: { suppression: { personIds: [personId], tagIds: [tagId], scope: 'visible' } } }),
      );
      expect(mapPreferences(preferences, 'admin').privacy).toEqual({
        suppression: { tagIds: [], personIds: [], petIds: [], scope: 'visible' },
      });
      expect(mapPreferences(preferences).privacy.suppression.personIds).toEqual([personId]);
    });

    it("drops an administrator's attempt to rewrite Locked choices and keeps the rest", () => {
      const current = getPreferences(stored({ privacy: { suppression: { personIds: [personId] } } }));
      const merged = mergePreferences(
        current,
        { privacy: { suppression: { personIds: [], tagIds: [tagId] } }, ratings: { enabled: false } },
        'admin',
      );
      expect(merged.privacy.suppression.personIds).toEqual([personId]);
      expect(merged.privacy.suppression.tagIds).toEqual([]);
      expect(merged.ratings.enabled).toBe(false);
    });

    it('still lets the account change its own Locked choices', () => {
      const merged = mergePreferences(getPreferences([]), { privacy: { suppression: { tagIds: [tagId] } } }, 'user');
      expect(merged.privacy.suppression.tagIds).toEqual([tagId]);
    });
  });

  describe('Locked rules and sessions that are not unlocked (FL-67)', () => {
    const personId = 'c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c';

    it('shows a session that is not unlocked where the rules apply, but not what they name', () => {
      const preferences = getPreferences(
        stored({ privacy: { suppression: { personIds: [personId], petIds: [personId], scope: 'visible' } } }),
      );
      expect(mapPreferences(preferences, 'locked').privacy).toEqual({
        suppression: { tagIds: [], personIds: [], petIds: [], scope: 'visible' },
      });
      expect(mapPreferences(preferences, 'locked').revision).toBe(mapPreferences(preferences, 'self').revision);
    });

    it('treats any named rule field as a Locked rules change', () => {
      expect(changesLockedRules({ privacy: { suppression: { tagIds: [] } } })).toBe(true);
      expect(changesLockedRules({ privacy: { suppression: { scope: 'owned' } } })).toBe(true);
      expect(changesLockedRules({ privacy: { suppression: { petIds: [personId] } } })).toBe(true);
    });

    it('leaves Locked ids out of a stored preferences value and keeps the rest', () => {
      const value = {
        ratings: { enabled: false },
        privacy: { suppression: { personIds: [personId], scope: 'visible' } },
      };
      expect(withoutStoredLockedRuleIds(value)).toEqual({
        ratings: { enabled: false },
        privacy: { suppression: { scope: 'visible' } },
      });
      expect(withoutStoredLockedRuleIds({ ratings: { enabled: false } })).toEqual({ ratings: { enabled: false } });
      expect(withoutStoredLockedRuleIds(null)).toBeNull();
    });

    it('does not treat an empty or absent privacy group as a Locked rules change', () => {
      expect(changesLockedRules({})).toBe(false);
      expect(changesLockedRules({ privacy: {} })).toBe(false);
      expect(changesLockedRules({ privacy: { suppression: {} } })).toBe(false);
      expect(changesLockedRules({ ratings: { enabled: false } })).toBe(false);
    });
  });

  describe('saved searches (FL-49)', () => {
    const lockedPerson = '11111111-1111-4111-8111-111111111111';
    const searches = [
      { name: 'Lisbon', query: { filter: { city: { eq: 'Lisbon' } } } },
      { name: 'With someone', query: { filter: { personIds: { any: [lockedPerson] } } } },
    ];
    const withLockedRules = () =>
      getPreferences(
        stored({ savedSearches: searches, privacy: { suppression: { personIds: [lockedPerson], scope: 'owned' } } }),
      );

    it('defaults to none and stores only a changed list', () => {
      expect(getPreferences([]).savedSearches).toEqual([]);
      expect(getPreferencesPartial(getPreferences([]))).not.toHaveProperty('savedSearches');
      expect(getPreferencesPartial(withLockedRules()).savedSearches).toEqual(searches);
    });

    it('replaces the whole list on update and changes the revision', () => {
      const before = getPreferences([]);
      const revision = getPreferencesRevision(before);
      const updated = mergePreferences(getPreferences([]), { savedSearches: [searches[0]] }, 'user');
      expect(updated.savedSearches).toEqual([searches[0]]);
      expect(getPreferencesRevision(updated)).not.toEqual(revision);
      expect(mergePreferences(updated, { savedSearches: [] }, 'user').savedSearches).toEqual([]);
    });

    it('never lets an administrator read or write them', () => {
      const preferences = withLockedRules();
      expect(mapPreferences(preferences, 'admin').savedSearches).toEqual([]);
      expect(restrictPreferencesUpdate(preferences, { savedSearches: [] }, 'admin')).not.toHaveProperty(
        'savedSearches',
      );
      expect(mergePreferences(preferences, { savedSearches: [] }, 'admin').savedSearches).toEqual(searches);
    });

    it('hides a palette search whose typed chips name a Locked person or tag while the session is locked', () => {
      const lockedTag = '22222222-2222-4222-8222-222222222222';
      // The web palette stores the compiled query with the resolved ids beside the typed text it shows
      const typed = {
        name: 'Jamie at the lake',
        query: {
          version: 1,
          text: 'lake',
          mode: 'smart',
          filter: { personIds: { all: [lockedPerson] } },
          palette: {
            input: 'person:Jamie lake',
            mode: 'smart',
            tokens: [{ raw: 'person:Jamie', ids: [lockedPerson] }],
          },
        },
      };
      const tagged = {
        name: 'Not work',
        query: { version: 1, text: '', mode: 'text', filter: { tagIds: { none: [lockedTag] } } },
      };
      const preferences = getPreferences(
        stored({
          savedSearches: [searches[0], typed, tagged],
          privacy: { suppression: { personIds: [lockedPerson], tagIds: [lockedTag], scope: 'owned' } },
        }),
      );
      expect(mapPreferences(preferences, 'locked').savedSearches).toEqual([searches[0]]);
      expect(mapPreferences(preferences, 'self').savedSearches).toEqual([searches[0], typed, tagged]);
    });

    it('keeps the searches a locked session could not see when it replaces the list', () => {
      const added = { name: 'Snow', query: { filter: { city: { eq: 'Banff' } } } };
      const merged = mergePreferences(withLockedRules(), { savedSearches: [added] }, 'user', { lockedSession: true });
      expect(merged.savedSearches).toEqual([added, searches[1]]);
      const unlocked = mergePreferences(withLockedRules(), { savedSearches: [added] }, 'user');
      expect(unlocked.savedSearches).toEqual([added]);
    });

    it('refuses a locked-session list that clashes with, or with the kept searches exceeds the limits', () => {
      const clash = { name: 'WITH SOMEONE', query: {} };
      expect(() =>
        mergePreferences(withLockedRules(), { savedSearches: [clash] }, 'user', { lockedSession: true }),
      ).toThrow(BadRequestException);
      const full = Array.from({ length: 50 }, (_, index) => ({ name: `search ${index}`, query: {} }));
      expect(() =>
        mergePreferences(withLockedRules(), { savedSearches: full }, 'user', { lockedSession: true }),
      ).toThrow(BadRequestException);
    });

    it('leaves out a search naming a Locked person while the session is locked', () => {
      const preferences = withLockedRules();
      expect(mapPreferences(preferences, 'self').savedSearches).toEqual(searches);
      expect(mapPreferences(preferences, 'locked').savedSearches).toEqual([searches[0]]);
      expect(
        withoutStoredLockedRuleIds({
          savedSearches: searches,
          privacy: { suppression: { personIds: [lockedPerson.toUpperCase()] } },
        }).savedSearches,
      ).toEqual([searches[0]]);
    });
  });
});

/**
 * FL-30 residue (FL-146, owner decision 2026-09-27): "Whatever the prototype displays, that should be
 * default, they can be hidden by the admin." The prototype rail (LibraryRail.jsx) and phone tab bar
 * (App.jsx `fl-tabbar`) show Recently added, People, Memories, Tags, Folders and Shared links.
 */
describe('navigation defaults (FL-30 / FL-146)', () => {
  const railPreferences = (preferences: ReturnType<typeof getPreferences>) => ({
    folders: preferences.folders,
    memories: { enabled: preferences.memories.enabled, sidebarWeb: preferences.memories.sidebarWeb },
    people: { enabled: preferences.people.enabled, sidebarWeb: preferences.people.sidebarWeb },
    pets: preferences.pets,
    recentlyAdded: preferences.recentlyAdded,
    sharedLinks: preferences.sharedLinks,
    tags: preferences.tags,
  });

  it('shows every destination the prototype rail and tab bar show on a new account', () => {
    expect(railPreferences(getPreferences([]))).toEqual({
      folders: { enabled: true, sidebarWeb: true },
      memories: { enabled: true, sidebarWeb: true },
      people: { enabled: true, sidebarWeb: true },
      pets: { sidebarWeb: true },
      recentlyAdded: { sidebarWeb: true },
      sharedLinks: { enabled: true, sidebarWeb: true, defaultExpiryDays: null },
      tags: { enabled: true, sidebarWeb: true },
    });
  });

  it('gives an existing account that never changed them the new defaults (only changes are stored)', () => {
    expect(railPreferences(getPreferences(stored({ download: { includeEmbeddedVideos: true } })))).toEqual(
      railPreferences(getPreferences([])),
    );
  });

  it('FL-2069: keeps Library care and Automations in Settings unless turned on', () => {
    expect(getPreferences([]).sidebar).toMatchObject({
      libraryCare: false,
      automations: false,
      albumsCount: 10,
      spacesCount: 5,
      sectionOrder: ['shared', 'explore', 'albums'],
    });
    const preferences = getPreferences(
      stored({ sidebar: { libraryCare: true, sectionOrder: ['albums', 'shared', 'explore'] } }),
    );
    expect(preferences.sidebar.libraryCare).toBe(true);
    expect(preferences.sidebar.sectionOrder).toEqual(['albums', 'shared', 'explore']);
  });

  it('FL-2069: an account that had turned All albums off gets no album list until it picks one', () => {
    const preferences = getPreferences(stored({ sidebar: { allAlbums: false } }));
    expect(preferences.sidebar.albumsCount).toBe(0);
    preferences.sidebar.albumsCount = 10;
    const partial = getPreferencesPartial(preferences);
    expect(partial).toEqual({ sidebar: { allAlbums: false, albumsCount: 10, libraryCare: true } });
    expect(getPreferences(stored(partial)).sidebar.albumsCount).toBe(10);
  });

  it('FL-2069: a sidebar saved before the change keeps Library care until it is turned off', () => {
    const preferences = getPreferences(stored({ sidebar: { trash: false } }));
    expect(preferences.sidebar.libraryCare).toBe(true);
    preferences.sidebar.libraryCare = false;
    const partial = getPreferencesPartial(preferences);
    expect(getPreferences(stored(partial)).sidebar.libraryCare).toBe(false);
  });

  it('keeps an entry an account or administrator hid', () => {
    const hidden = getPreferences(stored({ people: { sidebarWeb: false }, tags: { enabled: false } }));
    expect(hidden.people.sidebarWeb).toBe(false);
    expect(hidden.tags.enabled).toBe(false);
    expect(hidden.tags.sidebarWeb).toBe(true);
  });

  it('stores a hidden entry, since it now differs from the default, and drops a shown one', () => {
    const preferences = getPreferences([]);
    preferences.folders.sidebarWeb = false;
    expect(getPreferencesPartial(preferences)).toEqual({ folders: { sidebarWeb: false } });
    preferences.folders.sidebarWeb = true;
    expect(getPreferencesPartial(preferences)).toEqual({});
  });
});

describe('re-uploading from the Trash (FL-556)', () => {
  it('opens for at most a day, whatever the client sent, and closes when the time passes', () => {
    const before = Date.now();
    const merged = mergePreferences(
      getPreferences([]),
      { trash: { reuploadUntil: new Date(before + 7 * TRASH_REUPLOAD_WINDOW_MS).toISOString() } },
      'user',
    );
    const until = Date.parse(merged.trash.reuploadUntil);
    expect(until).toBeGreaterThanOrEqual(before + TRASH_REUPLOAD_WINDOW_MS);
    expect(until).toBeLessThanOrEqual(Date.now() + TRASH_REUPLOAD_WINDOW_MS);
    expect(isTrashReuploadOpen(merged)).toBe(true);
    expect(isTrashReuploadOpen(merged, until + 1)).toBe(false);
    expect(isTrashReuploadOpen(getPreferences([]))).toBe(false);
  });

  it("is the account owner's choice, never an administrator's", () => {
    const reuploadUntil = new Date(Date.now() + 60_000).toISOString();
    const merged = mergePreferences(getPreferences([]), { trash: { reuploadUntil } }, 'admin');
    expect(merged.trash.reuploadUntil).toBe('');
  });
});

describe('not uploading deleted items again (FL-813)', () => {
  const on = { backup: { skipDeleted: { enabled: true } } };

  it('is off by default, with nothing stored and no time to count from', () => {
    const preferences = getPreferences([]);
    expect(preferences.backup.skipDeleted).toEqual({ enabled: false, since: '' });
    expect(uploadSkipSince(preferences)).toBeUndefined();
    expect(mapPreferences(preferences).backup).toEqual({ skipDeleted: { enabled: false, since: null } });
    expect(getPreferencesPartial(preferences)).toEqual({});
  });

  it('counts from the moment it is turned on, never earlier, and keeps that time on later saves', () => {
    const before = Date.now();
    const merged = mergePreferences(getPreferences([]), on, 'user');
    const since = uploadSkipSince(merged)!;
    expect(since.getTime()).toBeGreaterThanOrEqual(before);
    expect(since.getTime()).toBeLessThanOrEqual(Date.now());
    expect(mapPreferences(merged).backup?.skipDeleted).toEqual({ enabled: true, since: since.toISOString() });

    const reloaded = getPreferences(stored(getPreferencesPartial(merged)));
    const savedAgain = mergePreferences(reloaded, { ...on, memories: { enabled: false } }, 'user');
    expect(uploadSkipSince(savedAgain)).toEqual(since);
  });

  it('never takes the time from the client', () => {
    const update = { backup: { skipDeleted: { enabled: true, since: '2001-01-01T00:00:00.000Z' } } };
    const before = Date.now();
    const merged = mergePreferences(getPreferences([]), update as UserPreferencesUpdateDto, 'user');
    expect(uploadSkipSince(merged)!.getTime()).toBeGreaterThanOrEqual(before);

    const kept = merged.backup.skipDeleted.since;
    const again = mergePreferences(merged, update as UserPreferencesUpdateDto, 'user');
    expect(again.backup.skipDeleted.since).toBe(kept);
  });

  it('stops at once when turned off, and starts afresh when turned on again', () => {
    const earlier = '2026-01-01T00:00:00.000Z';
    const wasOn = getPreferences(stored({ backup: { skipDeleted: { enabled: true, since: earlier } } }));
    expect(uploadSkipSince(wasOn)).toEqual(new Date(earlier));

    const off = mergePreferences(wasOn, { backup: { skipDeleted: { enabled: false } } }, 'user');
    expect(off.backup.skipDeleted).toEqual({ enabled: false, since: '' });
    expect(uploadSkipSince(off)).toBeUndefined();
    expect(getPreferencesPartial(off)).toEqual({});

    const before = Date.now();
    const onAgain = mergePreferences(off, on, 'user');
    expect(uploadSkipSince(onAgain)!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("is the account owner's choice, never an administrator's", () => {
    const merged = mergePreferences(getPreferences([]), on, 'admin');
    expect(merged.backup.skipDeleted).toEqual({ enabled: false, since: '' });
  });
});

describe('Library View menu choices (FL-1398)', () => {
  it('starts as the prototype shows: Browse bare, Timeline and Work with the time, stacks together', () => {
    expect(getPreferences([]).libraryView).toEqual({
      scrubber: true,
      crop: true,
      groupBy: 'none',
      stacksTogether: true,
      partnerPhotos: true,
      archived: false,
      ratings: true,
      favorites: true,
      badges: true,
      timelineTime: true,
      timelineNames: false,
      browseTime: false,
      browseNames: false,
      workTime: true,
      workNames: false,
      quickFilters: true,
      quickFilterButtons: ['favorites', 'topRated', 'videos', 'ask'],
      highlights: true,
      cover: 'full',
    });
  });

  it('keeps the size of the photo at the top of Everyday (FL-2558)', () => {
    const updated = mergePreferences(getPreferences([]), { libraryView: { cover: 'compact' } }, 'user');
    expect(getPreferencesPartial(updated)).toEqual({ libraryView: { cover: 'compact' } });
  });

  it('defaults memories.autoMovies to true and persists toggling it off', () => {
    expect(getPreferences([]).memories.autoMovies).toBe(true);
    const updated = mergePreferences(getPreferences([]), { memories: { autoMovies: false } }, 'user');
    expect(updated.memories.autoMovies).toBe(false);
    expect(getPreferencesPartial(updated)).toEqual({ memories: { autoMovies: false } });
  });

  it('persists hiding quickFilters and highlights independently', () => {
    const updated = mergePreferences(
      getPreferences([]),
      { libraryView: { quickFilters: false, highlights: false } },
      'user',
    );
    expect(updated.libraryView.quickFilters).toBe(false);
    expect(updated.libraryView.highlights).toBe(false);
    expect(getPreferencesPartial(updated)).toEqual({ libraryView: { quickFilters: false, highlights: false } });
  });

  it('stores only what the account changed, and a reset stores nothing', () => {
    const changed = mergePreferences(
      getPreferences([]),
      { libraryView: { groupBy: 'month', stacksTogether: false, browseNames: true } },
      'user',
    );
    expect(getPreferencesPartial(changed)).toEqual({
      libraryView: { groupBy: 'month', stacksTogether: false, browseNames: true },
    });
    expect(mapPreferences(changed).libraryView).toMatchObject({ groupBy: 'month', workTime: true });

    const reset = mergePreferences(changed, { libraryView: getPreferences([]).libraryView }, 'user');
    expect(getPreferencesPartial(reset)).toEqual({});
  });

  it('stores the chosen quick filter buttons as one list, and an empty list stays empty', () => {
    const changed = mergePreferences(getPreferences([]), { libraryView: { quickFilterButtons: ['people'] } }, 'user');
    expect(mapPreferences(changed).libraryView?.quickFilterButtons).toEqual(['people']);
    const none = mergePreferences(changed, { libraryView: { quickFilterButtons: [] } }, 'user');
    expect(mapPreferences(none).libraryView?.quickFilterButtons).toEqual([]);
  });

  it('takes only the four groupings', () => {
    const schema = UserPreferencesUpdateDto.schema;
    expect(schema.safeParse({ libraryView: { groupBy: 'year' } }).success).toBe(true);
    expect(schema.safeParse({ libraryView: { groupBy: 'decade' } }).success).toBe(false);
  });
});

describe('Duplicate keep rules (FL-832)', () => {
  it("starts with no rules of the person's own, and stores only what they set", () => {
    expect(getPreferences([]).duplicates).toEqual({ keepRules: [] });
    expect(mapPreferences(getPreferences([])).duplicates).toEqual({ keepRules: [] });

    const changed = mergePreferences(getPreferences([]), { duplicates: { keepRules: ['favorite', 'raw'] } }, 'user');
    expect(getPreferencesPartial(changed)).toEqual({ duplicates: { keepRules: ['favorite', 'raw'] } });

    const reset = mergePreferences(changed, { duplicates: { keepRules: [] } }, 'user');
    expect(getPreferencesPartial(reset)).toEqual({});
  });

  it('takes only known rules and drops repeats', () => {
    const schema = UserPreferencesUpdateDto.schema;
    expect(schema.parse({ duplicates: { keepRules: ['favorite', 'raw', 'favorite'] } }).duplicates).toEqual({
      keepRules: ['favorite', 'raw'],
    });
    expect(schema.safeParse({ duplicates: { keepRules: ['biggest'] } }).success).toBe(false);
  });
});

describe('Download format (FL-826)', () => {
  it('starts as the original, stores only a change, and takes only the three formats', () => {
    expect(getPreferences([]).download.defaultFormat).toBe('original');
    const changed = mergePreferences(getPreferences([]), { download: { defaultFormat: 'web' } }, 'user');
    expect(getPreferencesPartial(changed)).toEqual({ download: { defaultFormat: 'web' } });
    const schema = UserPreferencesUpdateDto.schema;
    expect(schema.safeParse({ download: { defaultFormat: 'jpeg' } }).success).toBe(true);
    expect(schema.safeParse({ download: { defaultFormat: 'tiff' } }).success).toBe(false);
  });
});

describe('shared link default expiry preference (FL-922)', () => {
  it('stores a chosen number of days, and clearing it falls back to the server default again', () => {
    const chosen = mergePreferences(getPreferences([]), { sharedLinks: { defaultExpiryDays: 14 } }, 'user');
    expect(chosen.sharedLinks).toEqual({ enabled: true, sidebarWeb: true, defaultExpiryDays: 14 });
    expect(getPreferencesPartial(chosen)).toEqual({ sharedLinks: { defaultExpiryDays: 14 } });
    expect(mapPreferences(chosen).sharedLinks.defaultExpiryDays).toBe(14);

    const cleared = mergePreferences(chosen, { sharedLinks: { defaultExpiryDays: null } }, 'user');
    expect(cleared.sharedLinks.defaultExpiryDays).toBeNull();
    expect(getPreferencesPartial(cleared)).toEqual({});
  });

  it('takes positive whole days up to ten years, or null', () => {
    const schema = UserPreferencesUpdateDto.schema;
    for (const defaultExpiryDays of [1, 30, 3650, null]) {
      expect(schema.safeParse({ sharedLinks: { defaultExpiryDays } }).success).toBe(true);
    }
    for (const defaultExpiryDays of [0, -3, 2.5, 3651, '7']) {
      expect(schema.safeParse({ sharedLinks: { defaultExpiryDays } }).success).toBe(false);
    }
  });
});

describe('Pinned albums (FL-1836)', () => {
  const a = '00000000-0000-4000-8000-00000000000a';
  const b = '00000000-0000-4000-8000-00000000000b';

  it('starts with nothing pinned, listed A to Z', () => {
    expect(getPreferences([]).albums).toMatchObject({ pinned: [], pinnedCustomOrder: false });
  });

  it('stores the list as sent, so unpinning shortens it, and drops it again once empty', () => {
    const two = mergePreferences(getPreferences([]), { albums: { pinned: [a, b], pinnedCustomOrder: true } }, 'user');
    expect(getPreferencesPartial(two)).toEqual({ albums: { pinned: [a, b], pinnedCustomOrder: true } });
    const one = mergePreferences(two, { albums: { pinned: [b] } }, 'user');
    expect(one.albums.pinned).toEqual([b]);
    const none = mergePreferences(one, { albums: { pinned: [], pinnedCustomOrder: false } }, 'user');
    expect(getPreferencesPartial(none)).toEqual({});
  });

  it('accepts album ids only, and at most 50', () => {
    const parse = (pinned: unknown) => UserPreferencesUpdateDto.schema.safeParse({ albums: { pinned } }).success;
    expect(parse([a])).toBe(true);
    expect(parse(['not-an-id'])).toBe(false);
    expect(parse(Array.from({ length: 51 }, () => a))).toBe(false);
  });
});

describe('top navigation visibility preferences', () => {
  it('shows Boards and Studio by default and hides Clients by default', () => {
    const defaults = getPreferences([]);
    expect(defaults.topNav).toEqual({ boards: true, clients: false, studio: true });
    expect(mapPreferences(defaults).topNav).toEqual({ boards: true, clients: false, studio: true });
  });

  it('stores only non-default topNav values and restores cleanly', () => {
    const updated = mergePreferences(
      getPreferences([]),
      { topNav: { boards: false, clients: true, studio: false } },
      'user',
    );
    expect(updated.topNav).toEqual({ boards: false, clients: true, studio: false });
    expect(getPreferencesPartial(updated)).toEqual({
      topNav: { boards: false, clients: true, studio: false },
    });

    const reset = mergePreferences(updated, { topNav: { boards: true, clients: false, studio: true } }, 'user');
    expect(getPreferencesPartial(reset)).toEqual({});
  });

  it('keeps Clients visible for accounts that enabled Clients before topNav existed, while allowing them to hide it', () => {
    const legacy = getPreferences([{ key: UserMetadataKey.Preferences, value: { clients: { enabled: true } } }]);
    expect(legacy.topNav).toEqual({ boards: true, clients: true, studio: true });

    const hidden = mergePreferences(legacy, { topNav: { clients: false } }, 'user');
    const stored = getPreferencesPartial(hidden);
    expect(stored).toEqual({ clients: { enabled: true }, topNav: { clients: false } });
    expect(getPreferences([{ key: UserMetadataKey.Preferences, value: stored }]).topNav).toEqual({
      boards: true,
      clients: false,
      studio: true,
    });
  });
});

describe('look preferences (Frameleaf 2.0)', () => {
  it('starts in Frameleaf 2.0 with the Everyday view, nothing opened, and the note still to come', () => {
    expect(mapPreferences(getPreferences([])).look).toEqual({
      design: 'v2',
      view: 'everyday',
      used: [],
      layouts: USUAL_LOOK_LAYOUTS,
      noteSeen: false,
    });
  });

  it('keeps the view, layouts and other choices of an account that never chose a look', () => {
    const value = { look: { view: 'advanced', used: ['studio'] }, sidebar: { tidy: false } };
    const preferences = getPreferences(stored(value));
    expect(preferences.look).toMatchObject({ design: 'v2', view: 'advanced', used: ['studio'], noteSeen: false });
    expect(preferences.sidebar.tidy).toBe(false);
  });

  it('stores the classic look once it is chosen, so it stays after other changes', () => {
    const chosen = mergePreferences(getPreferences([]), { look: { design: 'classic' } }, 'user');
    const saved = getPreferencesPartial(chosen);
    expect(saved).toEqual({ look: { design: 'classic', noteSeen: true } });

    const later = mergePreferences(getPreferences(stored(saved)), { people: { minimumFaces: 5 } }, 'user');
    expect(getPreferences(stored(getPreferencesPartial(later))).look.design).toBe('classic');
  });

  it('is done with the note once the account chooses a look, and not when an administrator does', () => {
    const noteSeen = (look: UserPreferencesUpdateDto['look'], editor: 'user' | 'admin' = 'user') =>
      getPreferences(stored(getPreferencesPartial(mergePreferences(getPreferences([]), { look }, editor)))).look
        .noteSeen;
    expect(noteSeen({ design: 'v2' })).toBe(true);
    expect(noteSeen({ view: 'advanced', used: ['studio'] })).toBe(false);
    expect(noteSeen({ design: 'v2' }, 'admin')).toBe(false);
    // kept as unanswered next to the look the administrator chose, with the revision the save answered
    const byAdmin = mergePreferences(getPreferences([]), { look: { design: 'classic' } }, 'admin');
    const reloaded = getPreferences(stored(getPreferencesPartial(byAdmin)));
    expect(reloaded.look).toMatchObject({ design: 'classic', noteSeen: false });
    expect(getPreferencesRevision(reloaded)).toBe(getPreferencesRevision(byAdmin));
    // 2.0 chosen while the classic look was still the default
    expect(getPreferences(stored({ look: { design: 'v2' } })).look.noteSeen).toBe(true);
  });

  it('stores only what differs from the defaults, and an update leaves the other choices alone', () => {
    const chosen = mergePreferences(getPreferences([]), { look: { design: 'classic', used: ['studio'] } }, 'user');
    expect(getPreferencesPartial(chosen)).toEqual({ look: { design: 'classic', used: ['studio'], noteSeen: true } });

    const advanced = mergePreferences(chosen, { look: { view: 'advanced' } }, 'user');
    expect(advanced.look).toMatchObject({ design: 'classic', view: 'advanced', used: ['studio'] });
  });

  it('does not change which workspaces the top bar shows', () => {
    const chosen = mergePreferences(
      getPreferences([]),
      { topNav: { studio: false }, look: { used: ['studio'] } },
      'user',
    );
    expect(chosen.topNav.studio).toBe(false);
  });

  it('refuses an unknown design and a repeated workspace', () => {
    expect(UserPreferencesUpdateDto.schema.safeParse({ look: { design: 'v3' } }).success).toBe(false);
    expect(UserPreferencesUpdateDto.schema.safeParse({ look: { used: ['studio', 'studio'] } }).success).toBe(false);
    expect(UserPreferencesUpdateDto.schema.safeParse({ look: { view: 'advanced', used: ['boards'] } }).success).toBe(
      true,
    );
  });
});

describe('look layouts (Frameleaf 2.0)', () => {
  const everyFeature = (layout: LookLayout) => LOOK_SPOTS.flatMap((spot) => layout.lists[spot]).toSorted();
  const all = LOOK_FEATURES.toSorted();
  const layoutsOf = (value: Record<string, unknown>) => mapPreferences(getPreferences(stored(value))).look!.layouts;
  const listsOf = (part: Partial<Record<LookSpot, string[]>>) => ({
    main: [],
    shared: [],
    explore: [],
    foot: [],
    bar: [],
    used: [],
    hidden: [],
    ...part,
  });

  it('gives every feature one place in both views', () => {
    expect(everyFeature(USUAL_LOOK_LAYOUTS.everyday)).toEqual(all);
    expect(everyFeature(USUAL_LOOK_LAYOUTS.advanced)).toEqual(all);
  });

  it('keeps each feature once, drops unknown names, and sends a missing one to its usual place', () => {
    const saved = {
      lists: listsOf({ main: ['tags', 'tags', 'gone'], bar: ['tags'] }),
      sectionOrder: ['explore', 'nonsense'],
      albumsCount: 25,
    };
    const { everyday, advanced } = layoutsOf({ look: { layouts: { everyday: saved } } });
    expect(everyFeature(everyday)).toEqual(all);
    expect(everyday.lists.main[0]).toBe('tags');
    expect(everyday.lists.bar).toEqual([]);
    expect(everyday.sectionOrder).toEqual(['explore', 'albums', 'shared']);
    expect(everyday).toMatchObject({ albumsCount: 25, spacesCount: 5, allAlbums: true });
    expect(advanced).toEqual(USUAL_LOOK_LAYOUTS.advanced);
  });

  it('stops the top bar at five, and lets only workspaces wait to be used', () => {
    const saved = {
      lists: listsOf({ bar: ['trash', 'tags', 'tidy', 'people', 'places', 'memories'], used: ['explore', 'studio'] }),
    };
    const { advanced } = layoutsOf({ look: { layouts: { advanced: saved } } });
    expect(advanced.lists.bar).toEqual(['trash', 'tags', 'tidy', 'people', 'places']);
    expect(advanced.lists.used).toEqual(['studio']);
    expect(advanced.lists.main).toContain('memories');
    expect(advanced.lists.explore[0]).toBe('explore');
    // their usual place, the top bar, is full
    expect(advanced.lists.hidden).toEqual(['boards', 'clients']);
  });

  it('moves what the classic look hides to Search Only in both views, until a view is arranged', () => {
    const classic = {
      memories: { sidebarWeb: false },
      people: { sidebarWeb: false },
      sidebar: { trash: false, sharedSpaces: false, recentAlbums: false, allAlbums: false },
      topNav: { studio: false },
    };
    const { everyday, advanced } = layoutsOf(classic);
    for (const layout of [everyday, advanced]) {
      expect(layout.lists.hidden).toEqual(['memories', 'studio', 'trash']);
      expect(everyFeature(layout)).toEqual(all);
      expect(layout).toMatchObject({ allAlbums: false, spacesCount: 0, recentAlbumsCount: 0 });
    }
    // Pets is still shown there, and it is the same page in 2.0.
    expect(everyday.lists.main).toContain('people');

    const usual = { ...classic, look: { layouts: { everyday: USUAL_LOOK_LAYOUTS.everyday } } };
    expect(layoutsOf(usual).everyday).toEqual(USUAL_LOOK_LAYOUTS.everyday);
    expect(layoutsOf(usual).advanced).toEqual(advanced);
  });

  it('counts Clients as hidden only once it has been started', () => {
    expect(layoutsOf({}).advanced.lists.bar).toContain('clients');
    expect(layoutsOf({ clients: { enabled: true }, topNav: { clients: false } }).advanced.lists.hidden).toEqual([
      'clients',
    ]);
  });

  it('saves one view tidied, leaves the other view and the classic choices alone, and keeps a count on its own', () => {
    const before = getPreferences(stored({ sidebar: { trash: false } }));
    const dto = UserPreferencesUpdateDto.schema.parse({
      look: { layouts: { everyday: { lists: listsOf({ main: ['trash', 'trash', 'later'] }) } } },
    });
    const saved = getPreferencesPartial(mergePreferences(before, dto, 'user'));
    expect(saved.sidebar?.trash).toBe(false);
    expect(saved.look?.layouts?.advanced).toBeUndefined();
    expect(everyFeature(saved.look!.layouts!.everyday as LookLayout)).toEqual(all);
    expect(layoutsOf(saved).everyday.lists.main[0]).toBe('trash');

    const counted = mergePreferences(
      getPreferences(stored(saved)),
      { look: { layouts: { everyday: { albumsCount: -1 } } } },
      'user',
    );
    expect(mapPreferences(counted).look!.layouts.everyday).toEqual({ ...layoutsOf(saved).everyday, albumsCount: -1 });
  });
});
