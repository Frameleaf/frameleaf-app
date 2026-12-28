import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AddUsersDto,
  AlbumDescendantCountResponseDto,
  AlbumFoldersResponseDto,
  AlbumFoldersUndoDto,
  AlbumFoldersUpdateDto,
  AlbumHierarchyResponseDto,
  AlbumIconCatalogueResponseDto,
  AlbumOrderDto,
  AlbumPersonResponseDto,
  AlbumRailResponseDto,
  AlbumRecentlyAddedResponseDto,
  AlbumResponseDto,
  AlbumStatisticsResponseDto,
  AlbumStatsDto,
  AlbumStatsResponseDto,
  AlbumTreeQueryDto,
  AlbumTreeResponseDto,
  AlbumUserParamDto,
  AlbumVersionsDto,
  AlbumVersionsResponseDto,
  AlbumViewDto,
  AlbumsAddAssetsDto,
  AlbumsAddAssetsResponseDto,
  CreateAlbumDto,
  GetAlbumInfoDto,
  GetAlbumsDto,
  MoveAlbumDto,
  UpdateAlbumDto,
  UpdateAlbumUserDto,
} from 'src/dtos/album.dto.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AlbumMapMarkerDto, MapMarkerResponseDto } from 'src/dtos/map.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { AlbumService } from 'src/services/album.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Albums)
@Controller('albums')
export class AlbumController {
  constructor(private readonly albumService: AlbumService) {}

  // =========================================================================
  // Collection Listing, Directory Projections & Batch Operations
  // =========================================================================

  @Get()
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List all albums',
    description: 'Retrieve a list of albums available to the authenticated user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAllAlbums(@Auth() auth: AuthDto, @Query() filter: GetAlbumsDto): Promise<AlbumResponseDto[]> {
    return this.albumService.getAll(auth, filter);
  }

  @Post()
  @Authenticated({ permission: Permission.AlbumCreate })
  @Endpoint({
    summary: 'Create an album',
    description: 'Create a new album. The album can also be created with initial users and assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createAlbum(@Auth() auth: AuthDto, @Body() payload: CreateAlbumDto): Promise<AlbumResponseDto> {
    return this.albumService.create(auth, payload);
  }

  @Get('recently-added')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List albums that recently received items',
    description:
      'Returns the albums the user last added items to (usedAlbumIds), or, until there are any, the ones that most recently received an item (albumIds).',
    history: new HistoryBuilder().added('v2').beta('v2'),
  })
  getRecentlyAddedAlbums(@Auth() auth: AuthDto, @Query() view: AlbumViewDto): Promise<AlbumRecentlyAddedResponseDto> {
    return this.albumService.getRecentlyAdded(auth, view);
  }

  @Get('statistics')
  @Authenticated({ permission: Permission.AlbumStatistics })
  @Endpoint({
    summary: 'Retrieve album statistics',
    description: 'Returns statistics about the albums available to the authenticated user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAlbumStatistics(@Auth() auth: AuthDto): Promise<AlbumStatisticsResponseDto> {
    return this.albumService.getStatistics(auth);
  }

  @Get('tree')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Retrieve the album directory',
    description:
      'Collections with their albums, albums that stand on their own, and shared spaces, for everything the authenticated user owns or is shared with. This compatibility projection flattens nested collections and promotes albums whose parent is not a visible collection. Use /albums/hierarchy for the full hierarchy.',
    history: new HistoryBuilder().added('v3'),
  })
  getAlbumTree(@Auth() auth: AuthDto, @Query() query: AlbumTreeQueryDto): Promise<AlbumTreeResponseDto> {
    return this.albumService.getTree(auth, query);
  }

  @Get('hierarchy')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Retrieve the nested album directory',
    description: 'Albums and collections with their visible descendants. Shared spaces remain at the top level.',
    history: new HistoryBuilder().added('v3'),
  })
  getAlbumHierarchy(@Auth() auth: AuthDto, @Query() view: AlbumViewDto): Promise<AlbumHierarchyResponseDto> {
    return this.albumService.getHierarchy(auth, view);
  }

  @Get('rail')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Retrieve the album directory for navigation',
    description:
      'The same albums, parents and order as /albums/hierarchy, as one list with only what a navigation rail draws: name, parent, icon, colour, counts and your own role. No members, shared links, covers or dates.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAlbumRail(@Auth() auth: AuthDto, @Query() view: AlbumViewDto): Promise<AlbumRailResponseDto> {
    return this.albumService.getRail(auth, view);
  }

  @Get('icons')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Retrieve the album icon catalogue',
    description:
      'Every Material Design Icons name an album or collection may use, plus the categorised suggested set shown first in icon choosers. Served as data so clients never bundle the catalogue.',
    history: new HistoryBuilder().added('v3'),
  })
  getAlbumIconCatalogue(): AlbumIconCatalogueResponseDto {
    return this.albumService.getIconCatalogue();
  }

  @Post('stats')
  @Authenticated({ permission: Permission.AlbumRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Retrieve the counts, dates and covers of some albums',
    description:
      'The numbers an album list shows, for the given albums only. Use it to ask again for albums a list reported as statsPending instead of reading the whole list again.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAlbumStats(@Auth() auth: AuthDto, @Body() payload: AlbumStatsDto): Promise<AlbumStatsResponseDto> {
    return this.albumService.getStats(auth, payload);
  }

  @Put('order')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Arrange a group of the album directory',
    description:
      "Save the authenticated user's own custom order for one group of their album directory: the albums inside a collection, or at the top level the collections, the albums on their own, or the shared spaces. The order is personal and changes organization only; access and membership are untouched. The ids must be exactly the group as it is now, otherwise 409.",
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  setAlbumOrder(@Auth() auth: AuthDto, @Body() payload: AlbumOrderDto): Promise<void> {
    return this.albumService.setOrder(auth, payload);
  }

  @Put('assets')
  @Authenticated({ permission: Permission.AlbumAssetCreate })
  @Endpoint({
    summary: 'Add assets to albums',
    description: 'Send a list of asset IDs and album IDs to add each asset to each album.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  addAssetsToAlbums(@Auth() auth: AuthDto, @Body() payload: AlbumsAddAssetsDto): Promise<AlbumsAddAssetsResponseDto> {
    return this.albumService.addAssetsToAlbums(auth, payload);
  }

  // =========================================================================
  // Individual Album Management
  // =========================================================================

  @Get(':id')
  @Authenticated({ permission: Permission.AlbumRead, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve an album',
    description: 'Retrieve information about a specific album by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAlbumInfo(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: GetAlbumInfoDto,
  ): Promise<AlbumResponseDto> {
    return this.albumService.get(auth, params.id, query);
  }

  @Patch(':id')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Update an album',
    description:
      'Update the information of a specific album by its ID. This endpoint can be used to update the album name, description, sort order, etc. However, it is not used to add or remove assets or users from the album.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateAlbumInfo(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: UpdateAlbumDto,
  ): Promise<AlbumResponseDto> {
    return this.albumService.update(auth, params.id, payload);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.AlbumDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete an album',
    description: 'Delete a specific album by its ID. Direct children move to its parent; original media is preserved.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteAlbum(@Auth() auth: AuthDto, @Param() params: UUIDParamDto) {
    return this.albumService.delete(auth, params.id);
  }

  @Put(':id/collection')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Move an album into or out of a collection',
    description:
      'Move an album or collection under an editable album or collection, or send null to move it to the top level. Only the owner can move a node. Shared spaces stay at the top level.',
    history: new HistoryBuilder().added('v3'),
  })
  moveAlbumToCollection(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: MoveAlbumDto,
  ): Promise<AlbumResponseDto> {
    return this.albumService.moveToCollection(auth, params.id, payload);
  }

  @Get(':id/descendant-count')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Count descendant albums',
    description:
      'Return the number of descendant albums (children, grandchildren, etc.) for a specific album. Deleting an album preserves its descendants.',
    history: new HistoryBuilder().added('v3'),
  })
  getAlbumDescendantCount(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
  ): Promise<AlbumDescendantCountResponseDto> {
    return this.albumService.getDescendantCount(auth, params.id);
  }

  // =========================================================================
  // Folder Display, Versions & Album Insights
  // =========================================================================

  @Get(':id/folders')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Retrieve how the folders in an album show',
    description:
      'For an album made from a folder (one of your external libraries keeps it in sync): the folders inside its folder (such as Original, RAW, Edits and Video), how each shows in the album, the photos found in more than one of them and how they matched, and what the album shows with these choices. 400 for any other album.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAlbumFolders(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AlbumFoldersResponseDto> {
    return this.albumService.getFolders(auth, params.id);
  }

  @Put(':id/folders')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @Endpoint({
    summary: 'Choose how the folders in an album show',
    description:
      "Per folder inside an album made from a folder: with the others, in a section of its own, as an album inside, or hidden (hidden photos stay in the library, in search and in the folder); and whether the same photo in more than one folder shows once or every time. With applyToLibrary the choices become the library's, for every album from it without a choice of its own. Only the library's owner may change them.",
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  updateAlbumFolders(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: AlbumFoldersUpdateDto,
  ): Promise<AlbumFoldersResponseDto> {
    return this.albumService.updateFolders(auth, params.id, payload);
  }

  @Post(':id/folders/undo')
  @Authenticated({ permission: Permission.AlbumUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Undo how folders show in an album',
    description:
      "Put back what saving the choices replaced, as the `undo` of that save: the album's own choices or having none, and the library's where they were changed too. The library's owner only.",
    history: new HistoryBuilder().added('v3'),
  })
  undoAlbumFolders(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AlbumFoldersUndoDto,
  ): Promise<AlbumFoldersResponseDto> {
    return this.albumService.undoFolders(auth, id, dto);
  }

  @Get(':id/versions')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Retrieve the versions of a photo in an album',
    description:
      'For an album made from a folder: the files of the same photo found in more than one of its folders (matched by file name, or by capture time for an edit saved under a new name), the one the album shows in front first. Empty when the photo has no others.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAlbumVersions(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: AlbumVersionsDto,
  ): Promise<AlbumVersionsResponseDto> {
    return this.albumService.getVersions(auth, params.id, query);
  }

  @Get(':id/map-markers')
  @Authenticated({ permission: Permission.AlbumRead, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve album map markers',
    description: 'Retrieve map marker information for a specific album by its ID.',
    history: new HistoryBuilder().added('v3'),
  })
  getAlbumMapMarkers(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: AlbumMapMarkerDto,
  ): Promise<MapMarkerResponseDto[]> {
    return this.albumService.getMapMarkers(auth, params.id, query);
  }

  @Get(':id/people')
  @Authenticated({ permission: Permission.AlbumRead, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve the people in an album',
    description:
      'The named people who appear in an album, most often first, with how many of its items show each (at most 50). Hidden people, unnamed faces, and items that are Locked or in the trash are left out. A shared link gets them only when it shows metadata.',
    history: new HistoryBuilder().added('v3'),
  })
  getAlbumPeople(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AlbumPersonResponseDto[]> {
    return this.albumService.getPeople(auth, params.id);
  }

  // =========================================================================
  // Album Asset & User Membership
  // =========================================================================

  @Put(':id/assets')
  @Authenticated({ permission: Permission.AlbumAssetCreate })
  @Endpoint({
    summary: 'Add assets to an album',
    description: 'Add multiple assets to a specific album by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  addAssetsToAlbum(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: BulkIdsDto,
  ): Promise<BulkIdResponseDto[]> {
    return this.albumService.addAssets(auth, params.id, payload);
  }

  @Delete(':id/assets')
  @Authenticated({ permission: Permission.AlbumAssetDelete })
  @Endpoint({
    summary: 'Remove assets from an album',
    description: 'Remove multiple assets from a specific album by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removeAssetFromAlbum(
    @Auth() auth: AuthDto,
    @Body() payload: BulkIdsDto,
    @Param() params: UUIDParamDto,
  ): Promise<BulkIdResponseDto[]> {
    return this.albumService.removeAssets(auth, params.id, payload);
  }

  @Put(':id/users')
  @Authenticated({ permission: Permission.AlbumUserCreate })
  @Endpoint({
    summary: 'Share album with users',
    description: 'Share an album with multiple users. Each user can be given a specific role in the album.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  addUsersToAlbum(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: AddUsersDto,
  ): Promise<AlbumResponseDto> {
    return this.albumService.addUsers(auth, params.id, payload);
  }

  @Put(':id/user/:userId')
  @Authenticated({ permission: Permission.AlbumUserUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Update user role',
    description: 'Change the role for a specific user in a specific album.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateAlbumUser(
    @Auth() auth: AuthDto,
    @Param() params: AlbumUserParamDto,
    @Body() payload: UpdateAlbumUserDto,
  ): Promise<void> {
    return this.albumService.updateUser(auth, params.id, params.userId, payload);
  }

  @Delete(':id/user/:userId')
  @Authenticated({ permission: Permission.AlbumUserDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove user from album',
    description: 'Remove a user from an album. Use an ID of "me" to leave a shared album.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removeUserFromAlbum(@Auth() auth: AuthDto, @Param() params: AlbumUserParamDto): Promise<void> {
    return this.albumService.removeUser(auth, params.id, params.userId);
  }
}
