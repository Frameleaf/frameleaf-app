import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Person } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { UserVisibility, effectiveUserVisibility } from 'src/dtos/config.dto.js';
import { PersonLinkedUserDto, PersonShareResponseDto } from 'src/dtos/person.dto.js';
import { mapUser } from 'src/dtos/user.dto.js';
import { emailText } from 'src/emails/components/email-locale.js';
import { AlbumUserRole, Permission } from 'src/enum.js';
import { personAlbumKind } from 'src/repositories/smart-album.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { BaseService } from 'src/services/base.service.js';
import { recordAlbumContents } from 'src/services/partner-copy.service.js';
import { localeOf } from 'src/utils/preferences.js';

type LinkEdit = { linkedUserId?: string | null; keepSharedAlbum?: boolean };

/**
 * FL-856: a person in someone's People linked to an account on this server ("This is Alex"), and sharing that
 * person's photos with them. The share is a person-rule smart album (`person:<id>`) owned by the person's owner and
 * shared with the linked account as a viewer; `SmartAlbumService` keeps it up to date as faces are recognised.
 * Locked items and items matching the owner's Locked rules never enter it (`SmartAlbumRepository.syncPersonAlbum`),
 * and album reads leave them out for anyone but the owner as well.
 */
@Injectable()
export class PersonLinkService extends BaseService {
  /**
   * Check a change of link before the person is saved, and settle the share with the previous account. Only the
   * person's owner links; the account is the owner or someone they can see on this server, and is linked to at
   * most one of their people. While the person's photos are shared, the owner chooses to keep the album as it is
   * (it stops updating) or to stop sharing it.
   */
  async prepareLinkChange(auth: AuthDto, person: Person, edit: LinkEdit): Promise<void> {
    const { linkedUserId } = edit;
    if (linkedUserId === undefined || linkedUserId === (person.linkedUserId ?? null)) {
      return;
    }
    if (person.ownerId !== auth.user.id) {
      throw new ForbiddenException("Only the person's owner can link them to an account");
    }
    if (linkedUserId) {
      await this.requireVisibleUser(auth, linkedUserId);
      const other = await this.personRepository.getLinkedPersonGroupId(person.ownerId, linkedUserId);
      if (other && other !== person.personGroupId) {
        throw new BadRequestException('This account is already linked to someone else in your People');
      }
    }
    const album = await this.smartAlbumRepository.getPersonAlbum(person.ownerId, person.personGroupId);
    if (!album) {
      return;
    }
    if (edit.keepSharedAlbum === undefined) {
      throw new BadRequestException('Choose whether to keep the shared album or stop sharing it');
    }
    await (edit.keepSharedAlbum
      ? this.smartAlbumRepository.freezePersonAlbum(album.id)
      : this.albumRepository.deleteCollection(album.albumId));
  }

  /** The linked account as the person's owner sees it: name and picture, never an email address. */
  async getLinkedUser(person: Person): Promise<PersonLinkedUserDto | null> {
    if (!person.linkedUserId) {
      return null;
    }
    const user = await this.userRepository.get(person.linkedUserId, { withDeleted: false });
    return user ? mapLinkedUser(user) : null;
  }

  async getShare(auth: AuthDto, personGroupId: string): Promise<PersonShareResponseDto> {
    await this.requireAccess({ auth, permission: Permission.PersonRead, ids: [personGroupId] });
    return this.shareState(await this.findOwnPerson(auth, personGroupId));
  }

  /**
   * "Share photos of Alex with Alex": the person's photos and videos, and new ones as they are recognised, in an
   * album the owner keeps, shared with the linked account as a viewer. Asking again shares the same album.
   */
  async createShare(auth: AuthDto, personGroupId: string): Promise<PersonShareResponseDto> {
    await this.requireAccess({ auth, permission: Permission.PersonUpdate, ids: [personGroupId] });
    const person = await this.findOwnPerson(auth, personGroupId);
    const linkedUserId = person.linkedUserId;
    if (!linkedUserId) {
      throw new BadRequestException('Link this person to an account first');
    }
    if (linkedUserId === auth.user.id) {
      throw new BadRequestException('This person is you: there is no one to share with');
    }
    let album = await this.smartAlbumRepository.getPersonAlbum(person.ownerId, personGroupId);
    if (!album) {
      // Named in the owner's language, as their emails and notifications are; English when it has no catalogue.
      const owner = await this.userRepository.get(person.ownerId, {});
      const locale = localeOf(owner?.metadata);
      const name = person.name
        ? emailText(locale, 'person_share_album_name', { name: person.name })
        : emailText(locale, 'person_share_album_name_unnamed');
      await this.smartAlbumRepository.ensureForUser(person.ownerId, [{ kind: personAlbumKind(personGroupId), name }]);
      album = await this.smartAlbumRepository.getPersonAlbum(person.ownerId, personGroupId);
      if (!album) {
        throw new Error('The shared album was not created');
      }
    }
    const changed = await this.smartAlbumRepository.syncPersonAlbum(album.id);
    if (changed) {
      await recordAlbumContents(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        changed.albumId,
        changed.placed,
        changed.removed,
      );
    }
    await BaseService.create(AlbumService, this).addUsers(auth, album.albumId, {
      albumUsers: [{ userId: linkedUserId, role: AlbumUserRole.Viewer }],
    });
    return this.shareState(person);
  }

  /** Stop sharing: the album goes, and with it the linked account's access. Nothing in the library changes. */
  async deleteShare(auth: AuthDto, personGroupId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.PersonUpdate, ids: [personGroupId] });
    const person = await this.findOwnPerson(auth, personGroupId);
    const album = await this.smartAlbumRepository.getPersonAlbum(person.ownerId, personGroupId);
    if (album) {
      await this.albumRepository.deleteCollection(album.albumId);
    }
  }

  private async shareState(person: Person): Promise<PersonShareResponseDto> {
    const album = await this.smartAlbumRepository.getPersonAlbum(person.ownerId, person.personGroupId);
    const [count, members] = await Promise.all([
      this.smartAlbumRepository.countPersonAlbumItems(person.ownerId, person.personGroupId, album?.id),
      album && person.linkedUserId
        ? this.accessRepository.album.checkSharedAlbumAccess(
            person.linkedUserId,
            new Set([album.albumId]),
            AlbumUserRole.Viewer,
          )
        : new Set<string>(),
    ]);
    return { active: !!album && members.has(album.albumId), albumId: album?.albumId ?? null, count };
  }

  private async findOwnPerson(auth: AuthDto, personGroupId: string): Promise<Person> {
    const person = await this.personRepository.getByGroupId({ ownerId: auth.user.id, personGroupId });
    if (!person) {
      throw new NotFoundException('Person not found');
    }
    return person;
  }

  /** The caller, or someone the caller can see in the list of people on this server (as GET /users answers). */
  private async requireVisibleUser(auth: AuthDto, userId: string): Promise<void> {
    const user = await this.userRepository.get(userId, { withDeleted: false });
    if (!user) {
      throw new BadRequestException('Invalid user');
    }
    if (userId === auth.user.id || auth.user.isAdmin) {
      return;
    }
    const { server } = await this.getConfig({ withCache: true });
    const visibility = effectiveUserVisibility(server);
    if (visibility === UserVisibility.Everyone) {
      return;
    }
    if (visibility === UserVisibility.SharedWith) {
      const visible = await this.userRepository.getVisibleUsers(auth.user.id);
      if (visible.some(({ id }) => id === userId)) {
        return;
      }
    }
    throw new BadRequestException('Invalid user');
  }
}

export const mapLinkedUser = (user: Parameters<typeof mapUser>[0]): PersonLinkedUserDto => {
  const { id, name, profileImagePath, avatarColor, profileChangedAt } = mapUser(user);
  return { id, name, profileImagePath, avatarColor, profileChangedAt };
};
