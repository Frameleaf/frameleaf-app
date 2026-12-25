import { AlbumKind, AlbumUserRole } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { albumFactory, railOf } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { load } from './+page';

vi.mock('$lib/utils/auth', () => ({ authenticate: vi.fn() }));

it('reads only the shared albums in full, and counts what is inside them from the slim list', async () => {
  const me = userAdminFactory.build({ id: 'me' });
  const friend = userAdminFactory.build({ id: 'friend' });
  authManager.setUser(me);
  railSession.reset();
  const theirs = albumFactory.build({
    id: 'theirs',
    assetCount: 2,
    albumUsers: [
      { user: friend, role: AlbumUserRole.Owner },
      { user: me, role: AlbumUserRole.Viewer },
    ],
  });
  const mine = { albumUsers: [{ user: me, role: AlbumUserRole.Owner }] };
  const inside = albumFactory.build({ ...mine, id: 'inside', parentId: 'theirs', assetCount: 3 });
  const space = albumFactory.build({ ...mine, id: 'space', kind: AlbumKind.Space });
  sdkMock.getAlbumRail.mockResolvedValue(railOf([theirs, inside, space, albumFactory.build(mine)], 'me'));
  sdkMock.getAlbumTree.mockResolvedValue({ collections: [], albums: [theirs], spaces: [space] });
  sdkMock.getPartners.mockResolvedValue([]);
  sdkMock.getSharedSpaceInvitations.mockResolvedValue([]);

  const data = await load({ url: new URL('http://localhost/sharing'), depends: vi.fn() } as never);

  expect(sdkMock.getAlbumTree).toHaveBeenCalledExactlyOnceWith({ sharedOnly: true });
  expect(data).toMatchObject({ spaces: [space], sharedAlbums: [{ album: theirs, inside: 1, total: 5 }] });
  authManager.reset();
});
