import { BadRequestException, NotFoundException } from '@nestjs/common';
import { vi } from 'vitest';
import { AlbumUserRole, UserMetadataKey } from 'src/enum.js';
import { AlbumService } from 'src/services/album.service.js';
import { PersonLinkService } from 'src/services/person-link.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { PersonFactory } from 'test/factories/person.factory.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(PersonLinkService.name, () => {
  let sut: PersonLinkService;
  let mocks: ServiceMocks;

  const auth = AuthFactory.create();
  const alexId = newUuid();
  const album = { id: newUuid(), albumId: newUuid() };

  const linked = (linkedUserId: string | null = alexId) => {
    const person = PersonFactory.create({ ownerId: auth.user.id, linkedUserId, name: 'Alex' });
    mocks.person.getByGroupId.mockResolvedValue(person);
    mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
    return person;
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PersonLinkService));
    mocks.smartAlbum.getPersonAlbum.mockResolvedValue(undefined);
    mocks.smartAlbum.countPersonAlbumItems.mockResolvedValue(0);
    mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getShare', () => {
    it('says nothing is shared, and how many photos would be, before the owner shares', async () => {
      const person = linked();
      mocks.smartAlbum.countPersonAlbumItems.mockResolvedValue(1204);

      await expect(sut.getShare(auth, person.personGroupId)).resolves.toEqual({
        active: false,
        albumId: null,
        count: 1204,
      });
      expect(mocks.smartAlbum.countPersonAlbumItems).toHaveBeenCalledWith(
        auth.user.id,
        person.personGroupId,
        undefined,
      );
    });

    it('says the photos are shared while the linked account is in the album', async () => {
      const person = linked();
      mocks.smartAlbum.getPersonAlbum.mockResolvedValue(album);
      mocks.smartAlbum.countPersonAlbumItems.mockResolvedValue(3);
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.albumId]));

      await expect(sut.getShare(auth, person.personGroupId)).resolves.toEqual({
        active: true,
        albumId: album.albumId,
        count: 3,
      });
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        alexId,
        new Set([album.albumId]),
        AlbumUserRole.Viewer,
      );
    });

    it("answers 404 for a person that is not the caller's own", async () => {
      const personGroupId = newUuid();
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([personGroupId]));
      mocks.person.getByGroupId.mockResolvedValue(undefined);

      await expect(sut.getShare(auth, personGroupId)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('createShare', () => {
    it('makes a person-rule album, fills it, and shares it with the linked account as a viewer', async () => {
      const person = linked();
      const addUsers = vi.spyOn(AlbumService.prototype, 'addUsers').mockResolvedValue({} as never);
      mocks.smartAlbum.getPersonAlbum.mockResolvedValueOnce(undefined).mockResolvedValue(album);
      mocks.smartAlbum.ensureForUser.mockResolvedValue();
      mocks.smartAlbum.syncPersonAlbum.mockResolvedValue(undefined);
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.albumId]));

      const result = await sut.createShare(auth, person.personGroupId);

      expect(mocks.smartAlbum.ensureForUser).toHaveBeenCalledWith(auth.user.id, [
        { kind: `person:${person.personGroupId}`, name: 'Photos of Alex' },
      ]);
      expect(mocks.smartAlbum.syncPersonAlbum).toHaveBeenCalledWith(album.id);
      expect(addUsers).toHaveBeenCalledWith(auth, album.albumId, {
        albumUsers: [{ userId: alexId, role: AlbumUserRole.Viewer }],
      });
      expect(result).toMatchObject({ active: true, albumId: album.albumId });
    });

    it("names the album in the owner's saved language (FL-856)", async () => {
      const person = linked();
      vi.spyOn(AlbumService.prototype, 'addUsers').mockResolvedValue({} as never);
      mocks.user.get.mockResolvedValue({
        metadata: [{ key: UserMetadataKey.Preferences, value: { notifications: { locale: 'fr' } } }],
      } as never);
      mocks.smartAlbum.getPersonAlbum.mockResolvedValueOnce(undefined).mockResolvedValue(album);
      mocks.smartAlbum.ensureForUser.mockResolvedValue();
      mocks.smartAlbum.syncPersonAlbum.mockResolvedValue(undefined);
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.albumId]));

      await sut.createShare(auth, person.personGroupId);

      expect(mocks.smartAlbum.ensureForUser).toHaveBeenCalledWith(auth.user.id, [
        { kind: `person:${person.personGroupId}`, name: 'Photos de Alex' },
      ]);
    });

    it('shares the same album again rather than making a second one', async () => {
      const person = linked();
      vi.spyOn(AlbumService.prototype, 'addUsers').mockResolvedValue({} as never);
      mocks.smartAlbum.getPersonAlbum.mockResolvedValue(album);
      mocks.smartAlbum.syncPersonAlbum.mockResolvedValue(undefined);

      await sut.createShare(auth, person.personGroupId);

      expect(mocks.smartAlbum.ensureForUser).not.toHaveBeenCalled();
    });

    it('refuses a person who is not linked to an account', async () => {
      const person = linked(null);

      await expect(sut.createShare(auth, person.personGroupId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.smartAlbum.ensureForUser).not.toHaveBeenCalled();
    });

    it('refuses a person linked to the caller themselves', async () => {
      const person = linked(auth.user.id);

      await expect(sut.createShare(auth, person.personGroupId)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('deleteShare', () => {
    it('removes the shared album; the photos stay in the library', async () => {
      const person = linked();
      mocks.smartAlbum.getPersonAlbum.mockResolvedValue(album);

      await sut.deleteShare(auth, person.personGroupId);

      expect(mocks.album.deleteCollection).toHaveBeenCalledWith(album.albumId);
    });

    it('does nothing when nothing is shared', async () => {
      const person = linked();

      await sut.deleteShare(auth, person.personGroupId);

      expect(mocks.album.deleteCollection).not.toHaveBeenCalled();
    });
  });
});
