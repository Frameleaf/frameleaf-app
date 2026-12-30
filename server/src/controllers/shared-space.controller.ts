import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBody, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AlbumResponseDto } from 'src/dtos/album.dto.js';
import {
  RecipientGroupCreateDto,
  RecipientGroupResponseDto,
  RecipientGroupUpdateDto,
  SharedSpaceActivityResponseDto,
  SharedSpaceActivitySearchDto,
  SharedSpaceAlbumLinkDto,
  SharedSpaceAlbumParamDto,
  SharedSpaceAlbumsResponseDto,
  SharedSpaceAssetParamDto,
  SharedSpaceAssetUpdateDto,
  SharedSpaceChangeParamDto,
  SharedSpaceChangeResponseDto,
  SharedSpaceChangeSearchDto,
  SharedSpaceChangesResponseDto,
  SharedSpaceCommentCreateDto,
  SharedSpaceCommentParamDto,
  SharedSpaceCommentResponseDto,
  SharedSpaceCommentSearchDto,
  SharedSpaceCommentUpdateDto,
  SharedSpaceCommentsResponseDto,
  SharedSpaceCreateDto,
  SharedSpaceInviteParamDto,
  SharedSpaceMembersResponseDto,
  SharedSpaceNewResponseDto,
  SharedSpacePeopleResponseDto,
  SharedSpacePersonLinkDto,
  SharedSpacePersonParamDto,
  SharedSpacePersonRenameDto,
  SharedSpacePreviewAssetParamDto,
  SharedSpacePreviewResponseDto,
  SharedSpaceSettingsDto,
  SharedSpaceSyncResponseDto,
  SharedSpaceSyncUpdateDto,
} from 'src/dtos/shared-space.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SharedSpaceService } from 'src/services/shared-space.service.js';
import { sendFile } from 'src/utils/file.js';
import { acceptsJxl } from 'src/utils/jxl-variant.js';
import { UUIDParamDto } from 'src/validation.js';

/**
 * Shared spaces (FL-55). A shared space is an album with `kind: "space"`, so its
 * photos, members, roles, activity and download all use the album endpoints.
 * What lives here is only what a space adds on top: an invitation a recipient
 * can inspect before joining, and accepting or declining it.
 */
@ApiTags(ApiTag.SharedSpaces)
@Controller('shared-spaces')
export class SharedSpaceController {
  constructor(
    private service: SharedSpaceService,
    private logger: LoggingRepository,
  ) {}

  @Post()
  @Authenticated({ permission: Permission.AlbumCreate })
  @Endpoint({
    summary: 'Share albums as one shared space',
    description:
      'Make a shared space that holds several albums you own, and invite people to it, in one step: if anything is refused, nothing is made. The albums stay where they are in your own library. To share by link, make a link to the new space with `includeSubAlbums` on. Needs permission to share each album.',
    history: new HistoryBuilder().added('v3'),
  })
  createSharedSpace(@Auth() auth: AuthDto, @Body() dto: SharedSpaceCreateDto): Promise<AlbumResponseDto> {
    return this.service.create(auth, dto);
  }

  @Get('recipient-groups')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List recipient groups',
    description:
      "The authenticated user's own named groups of people to invite to a shared space together. A group is a shortcut only: it grants nothing, and its name is never shown to anyone but its owner.",
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  getRecipientGroups(@Auth() auth: AuthDto): Promise<RecipientGroupResponseDto[]> {
    return this.service.getRecipientGroups(auth);
  }

  @Post('recipient-groups')
  @Authenticated({ permission: Permission.AlbumShare })
  @Endpoint({
    summary: 'Create a recipient group',
    description:
      'Save a named group of people to invite together. Nobody is invited or given access until the group is applied to a shared space and its invitations are sent.',
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  createRecipientGroup(
    @Auth() auth: AuthDto,
    @Body() dto: RecipientGroupCreateDto,
  ): Promise<RecipientGroupResponseDto> {
    return this.service.createRecipientGroup(auth, dto);
  }

  @Put('recipient-groups/:id')
  @Authenticated({ permission: Permission.AlbumShare })
  @Endpoint({
    summary: 'Update a recipient group',
    description:
      "Rename a group or change who is in it. Existing invitations and memberships are never changed; only the owner's own groups can be updated (anyone else's reads as not found).",
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  updateRecipientGroup(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: RecipientGroupUpdateDto,
  ): Promise<RecipientGroupResponseDto> {
    return this.service.updateRecipientGroup(auth, id, dto);
  }

  @Delete('recipient-groups/:id')
  @Authenticated({ permission: Permission.AlbumShare })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a recipient group',
    description: 'Delete one of your recipient groups. Nobody loses access to anything.',
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  deleteRecipientGroup(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.deleteRecipientGroup(auth, id);
  }

  @Get('invitations')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List shared space invitations',
    description:
      'Shared spaces the authenticated user has been invited to and has not answered. Each entry is the same safe preview as GET /shared-spaces/{id}/preview: up to 12 preview item ids, and counts that exclude media marked sensitive and Locked media.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceInvitations(@Auth() auth: AuthDto): Promise<SharedSpacePreviewResponseDto[]> {
    return this.service.getInvitations(auth);
  }

  @Get(':id/preview')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Preview a shared space',
    description:
      'What the shared space exposes, for someone holding an invitation to it or already in it. previewAssetIds lists up to 12 of the newest items, never media marked sensitive, hidden media or Locked media; their small thumbnails come from GET /shared-spaces/{id}/preview/assets/{assetId}/thumbnail. No file names, people or places. Counts and dates exclude media marked sensitive and Locked media. Anyone without an invitation or membership gets 404.',
    history: new HistoryBuilder().added('v3').updated('v3.2.1', 'Added previewAssetIds'),
  })
  getSharedSpacePreview(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpacePreviewResponseDto> {
    return this.service.getPreview(auth, id);
  }

  @Get(':id/preview/assets/:assetId/thumbnail')
  // FL-436 / FL-1031: the asset thumbnail, in the configured thumbnail format or JPEG XL when negotiated
  @FileResponse('image/jpeg', 'image/webp', 'image/jxl')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'View a shared space preview thumbnail',
    description:
      'The small thumbnail of one item listed in previewAssetIds, for someone holding an invitation to the shared space or already in it. Only the ids the preview lists right now are served, and only at thumbnail size; any other item, size or caller gets 404.',
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  async viewSharedSpacePreviewThumbnail(
    @Auth() auth: AuthDto,
    @Param() { id, assetId }: SharedSpacePreviewAssetParamDto,
    @Req() req: Request,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(
      res,
      next,
      () => this.service.getPreviewThumbnail(auth, id, assetId, { acceptsJxl: acceptsJxl(req.headers.accept) }),
      this.logger,
    );
  }

  @Get(':id/members')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List shared space members',
    description:
      'Everyone in the shared space and everyone invited to it who has not answered. Any member may read the roster; only the owner may change it.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceMembers(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpaceMembersResponseDto> {
    return this.service.getMembers(auth, id);
  }

  @Post(':id/accept')
  @Authenticated({ permission: Permission.AlbumUserUpdate })
  @Endpoint({
    summary: 'Accept a shared space invitation',
    description:
      'Join the shared space with the role its owner offered. The role comes from the stored invitation, never from the request. This is the only way to become a member of a space.',
    history: new HistoryBuilder().added('v3'),
  })
  acceptSharedSpaceInvitation(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AlbumResponseDto> {
    return this.service.accept(auth, id);
  }

  @Delete(':id/invitation')
  @Authenticated({ permission: Permission.AlbumUserDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Decline a shared space invitation',
    description:
      'Decline the invitation. Nothing else changes: the shared space and its photos are untouched, and the owner may invite again later.',
    history: new HistoryBuilder().added('v3'),
  })
  declineSharedSpaceInvitation(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.decline(auth, id);
  }

  @Delete(':id/invitations/:userId')
  @Authenticated({ permission: Permission.AlbumUserDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Withdraw a shared space invitation',
    description:
      'Withdraw a pending invitation. Only the shared space owner can do this, and it only reaches people who have not joined; removing a member is DELETE /albums/{id}/user/{userId}.',
    history: new HistoryBuilder().added('v3'),
  })
  removeSharedSpaceInvitation(
    @Auth() auth: AuthDto,
    @Param() { id, userId }: SharedSpaceInviteParamDto,
  ): Promise<void> {
    return this.service.removeInvitation(auth, id, userId);
  }

  @Get(':id/albums')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List the albums in a shared space',
    description:
      'The albums their owners have added to the shared space. Everyone in the space can view them, including items added later, except an album whose `includeSubAlbums` is null: it was added by an app that shares nothing, and is only listed until its owner shares it. The album keeps its owner, its own members and its place in its owner’s tree. Locked albums are never listed. Media marked sensitive and Locked media are not counted and never used as the picture.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceAlbums(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpaceAlbumsResponseDto> {
    return this.service.getLinkedAlbums(auth, id);
  }

  @Put(':id/albums/:albumId')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Add an album to a shared space',
    description:
      'Add an album or collection you own to the shared space, or change whether its sub-albums are included. With `includeSubAlbums` set, everyone in the space can view it from then on, including people who join later; left out, the album is only listed. Only people the album itself is shared with can change it. No item moves or is copied. An owner or editor of the space may add albums; a viewer may not. A Locked album cannot be added.',
    history: new HistoryBuilder().added('v3'),
  })
  @ApiBody({ required: false, type: SharedSpaceAlbumLinkDto })
  linkSharedSpaceAlbum(
    @Auth() auth: AuthDto,
    @Param() { id, albumId }: SharedSpaceAlbumParamDto,
    @Body() dto?: SharedSpaceAlbumLinkDto,
  ): Promise<SharedSpaceAlbumsResponseDto> {
    return this.service.linkAlbum(auth, id, albumId, dto);
  }

  @Delete(':id/albums/:albumId')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove an album from a shared space',
    description:
      'The people in the space lose the access the space gave them to the album; anyone the album is shared with directly keeps theirs. The album, its items and the shared space’s own items are untouched. The person who added it, and the shared space owner, may remove it.',
    history: new HistoryBuilder().added('v3'),
  })
  unlinkSharedSpaceAlbum(@Auth() auth: AuthDto, @Param() { id, albumId }: SharedSpaceAlbumParamDto): Promise<void> {
    return this.service.unlinkAlbum(auth, id, albumId);
  }

  @Get(':id/new')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'What is new in a shared space since your last visit',
    description:
      'Items other members added since the caller last marked this shared space seen. The marker is per member. If the caller has never marked it seen, everything in the space counts as new to them. The caller’s own additions are left out, and media marked sensitive and Locked media are excluded.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceNew(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpaceNewResponseDto> {
    return this.service.getNew(auth, id);
  }

  @Get(':id/people')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'People in a shared space',
    description:
      'Two lists. `linked` is who members have published into the space, carrying the space’s own name for each one and a picture that is already in the space — never the owner’s private name, thumbnail, birth date or person ID. `candidates` is the caller’s own people seen on the space’s items, so they can publish one; no other member’s people are ever listed. Counts exclude media marked sensitive and Locked media.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpacePeople(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpacePeopleResponseDto> {
    return this.service.getPeople(auth, id);
  }

  @Post(':id/people')
  @Authenticated({ permission: Permission.PersonUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Link a person into a shared space',
    description:
      'Publish one of the caller’s own people into the shared space under a name the space uses. The name is independent: it never renames the caller’s own person, and renaming that person does not rename it here. The caller’s person record is not disclosed to anybody. Linking the same person again rewrites the link rather than adding a second one.',
    history: new HistoryBuilder().added('v3'),
  })
  linkSharedSpacePerson(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: SharedSpacePersonLinkDto,
  ): Promise<SharedSpacePeopleResponseDto> {
    return this.service.linkPerson(auth, id, dto);
  }

  @Delete(':id/people/:linkId')
  @Authenticated({ permission: Permission.PersonUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Unlink a person from a shared space',
    description:
      'Remove the link and only the link. The person, their name, their faces and every item that shows them are untouched, and so are the shared space’s items. The member who made the link, and the shared space owner, may remove it.',
    history: new HistoryBuilder().added('v3'),
  })
  unlinkSharedSpacePerson(@Auth() auth: AuthDto, @Param() { id, linkId }: SharedSpacePersonParamDto): Promise<void> {
    return this.service.unlinkPerson(auth, id, linkId);
  }

  @Put(':id/people/:linkId')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Name a person in a shared space',
    description:
      'Give a linked person the name the shared space uses for them, or correct it, for every member. The owner may, and so may an editor while the owner lets editors change details; a viewer may not. The name belongs to the space: no member’s own person or own name for them changes. The change is listed with GET /shared-spaces/{id}/changes and can be undone.',
    history: new HistoryBuilder().added('v3'),
  })
  renameSharedSpacePerson(
    @Auth() auth: AuthDto,
    @Param() { id, linkId }: SharedSpacePersonParamDto,
    @Body() dto: SharedSpacePersonRenameDto,
  ): Promise<SharedSpacePeopleResponseDto> {
    return this.service.renamePerson(auth, id, linkId, dto);
  }

  @Put(':id/settings')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Change a shared space’s settings',
    description:
      'The owner’s switch that lets editors name people and change the date, place and description of items in the space; only the owner may change it. And the caller’s own switch for whether items from the space may appear in their memories; any member may change it. Returns the members, with the switches.',
    history: new HistoryBuilder().added('v3'),
  })
  updateSharedSpaceSettings(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: SharedSpaceSettingsDto,
  ): Promise<SharedSpaceMembersResponseDto> {
    return this.service.updateSettings(auth, id, dto);
  }

  @Get(':id/sync')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Get shared space library sync status',
    description:
      'Whether this shared space is syncing its photos and linked albums into your own library, backfill progress, and how many copies currently live in your library from this space.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceSync(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpaceSyncResponseDto> {
    return this.service.getSync(auth, id);
  }

  @Put(':id/sync')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Enable, update or disable shared space library sync',
    description:
      'Any member of a shared space can turn library sync on or off for their own account. When on, eligible photos (never Locked or sensitive) and linked albums copy into your own timeline and albums linked to the same physical files on disk, following source edits until you edit a field yourself.',
    history: new HistoryBuilder().added('v3'),
  })
  updateSharedSpaceSync(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: SharedSpaceSyncUpdateDto,
  ): Promise<SharedSpaceSyncResponseDto> {
    return this.service.updateSync(auth, id, dto);
  }

  @Post(':id/sync/remove-copies')
  @Authenticated({ permission: Permission.AssetDelete })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Stop syncing and remove copies from a shared space',
    description:
      'Turns off library sync for this shared space and removes all of your copied photos, videos, and copied albums synced from it in the background. Original files belonging to other members are never deleted, and cleared copies can be synced again later.',
    history: new HistoryBuilder().added('v3'),
  })
  removeSharedSpaceSyncedCopies(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
  ): Promise<SharedSpaceSyncResponseDto> {
    return this.service.removeSyncedCopies(auth, id);
  }

  @Put(':id/assets/:assetId')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Change an item’s details in a shared space',
    description:
      'Change the date, place or description of an item in the shared space, for everyone who sees it. The owner may, and so may an editor while the owner lets editors change details; a viewer may not. The item must be in this space and visible to the caller: Locked, sensitive and hidden items are not found. Being an editor of another space the item is in grants nothing here. Returns the change, which is listed and can be undone.',
    history: new HistoryBuilder().added('v3'),
  })
  updateSharedSpaceAsset(
    @Auth() auth: AuthDto,
    @Param() { id, assetId }: SharedSpaceAssetParamDto,
    @Body() dto: SharedSpaceAssetUpdateDto,
  ): Promise<SharedSpaceChangeResponseDto> {
    return this.service.updateAsset(auth, id, assetId, dto);
  }

  @Get(':id/changes')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Detail changes in a shared space',
    description:
      'The date, place, description and name changes members made in the shared space, newest first, each with the value it replaced, or only those to one item. A change to an item the caller cannot see in the space is left out. `canUndo` says whether the caller may undo it.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceChanges(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: SharedSpaceChangeSearchDto,
  ): Promise<SharedSpaceChangesResponseDto> {
    return this.service.getChanges(auth, id, dto);
  }

  @Post(':id/changes/:changeId/undo')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Undo a detail change in a shared space',
    description:
      'Put back the value a change replaced. This is a change of its own, listed like any other. Only somebody who may change details in the space now may undo, and only while the value is still the one the change set (409 otherwise); a change undone already is 409 too.',
    history: new HistoryBuilder().added('v3'),
  })
  undoSharedSpaceChange(
    @Auth() auth: AuthDto,
    @Param() { id, changeId }: SharedSpaceChangeParamDto,
  ): Promise<SharedSpaceChangeResponseDto> {
    return this.service.undoChange(auth, id, changeId);
  }

  @Post(':id/visit')
  @Authenticated({ permission: Permission.AlbumRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Mark a shared space seen',
    description:
      'Move the caller’s own last-seen marker to now and return what is new after doing so. This is deliberately explicit rather than something opening the page does, so glancing at a space on a phone does not silently clear the list of what has not been looked at.',
    history: new HistoryBuilder().added('v3'),
  })
  markSharedSpaceVisited(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SharedSpaceNewResponseDto> {
    return this.service.markVisited(auth, id);
  }

  @Get(':id/activity')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'What happened in a shared space',
    description:
      'The shared space’s activity feed, newest first: items added and removed, albums and people linked and unlinked, members joining, leaving, being removed or changing role, comments and likes — by every member. Only current members may read it. Every event is narrowed to the caller before it is sent: an item the caller cannot see (Locked, marked sensitive, hidden by their own settings, or no longer in the space) is never named, and an event with nothing visible left is not sent at all, so nothing can be inferred from a count. `unreadCount` is the events by other members since the caller last marked the space seen, computed the same way. Page with `before` and `take`.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceActivity(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: SharedSpaceActivitySearchDto,
  ): Promise<SharedSpaceActivityResponseDto> {
    return this.service.getActivity(auth, id, dto);
  }

  @Get(':id/comments')
  @Authenticated({ permission: Permission.ActivityRead })
  @Endpoint({
    summary: 'List comments in a shared space',
    description:
      'The comments on one item in the shared space (`assetId`), or on the space itself when `assetId` is left out. Oldest first. Only current members may read them, and an item the caller cannot see is not in the space as far as they are concerned (404). Mentions stay as `@{userId}` tokens in the text and are resolved in `mentions`. Threads are one level deep: a reply names its top-level comment in `parentId`, and a top-level comment carries its `replyCount`.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedSpaceComments(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: SharedSpaceCommentSearchDto,
  ): Promise<SharedSpaceCommentsResponseDto> {
    return this.service.getComments(auth, id, dto);
  }

  @Post(':id/comments')
  @Authenticated({ permission: Permission.ActivityCreate })
  @Endpoint({
    summary: 'Comment in a shared space',
    description:
      'Write a comment on one item in the shared space, or on the space itself when `assetId` is left out. Commenting must be enabled on the space, and the item must be one the caller can see. Mention a member with `@{userId}`: mentions are by id, never by name, every mention must name a current member (400 otherwise), and each mentioned member other than the author is notified. Reply with `parentId`: a reply to a reply joins the same thread under its top-level comment, is on the same item, and notifies the top-level comment’s author in the app.',
    history: new HistoryBuilder().added('v3'),
  })
  createSharedSpaceComment(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: SharedSpaceCommentCreateDto,
  ): Promise<SharedSpaceCommentResponseDto> {
    return this.service.createComment(auth, id, dto);
  }

  @Put(':id/comments/:commentId')
  @Authenticated({ permission: Permission.ActivityUpdate })
  @Endpoint({
    summary: 'Edit a shared space comment',
    description:
      'Change what a comment says. Only its author may. Mentions are re-read from the new text under the same rules, and members newly mentioned are notified.',
    history: new HistoryBuilder().added('v3'),
  })
  updateSharedSpaceComment(
    @Auth() auth: AuthDto,
    @Param() { id, commentId }: SharedSpaceCommentParamDto,
    @Body() dto: SharedSpaceCommentUpdateDto,
  ): Promise<SharedSpaceCommentResponseDto> {
    return this.service.updateComment(auth, id, commentId, dto);
  }

  @Delete(':id/comments/:commentId')
  @Authenticated({ permission: Permission.ActivityDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove a shared space comment',
    description:
      'Remove a comment. Its author may, and so may a shared space owner or editor — that is how a space is moderated. A viewer removes only their own. The comment’s mentions and its entry in the activity feed go with it, and removing a top-level comment removes its replies.',
    history: new HistoryBuilder().added('v3'),
  })
  deleteSharedSpaceComment(
    @Auth() auth: AuthDto,
    @Param() { id, commentId }: SharedSpaceCommentParamDto,
  ): Promise<void> {
    return this.service.deleteComment(auth, id, commentId);
  }
}
