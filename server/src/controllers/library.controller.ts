import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  CreateLibraryDto,
  FolderAlbumSuggestionDto,
  LibraryFolderBrowseDto,
  LibraryFolderBrowseResponseDto,
  LibraryFolderEstimateDto,
  LibraryFolderEstimateResponseDto,
  LibraryRemovalDto,
  LibraryRemovalReviewDto,
  LibraryResponseDto,
  LibrarySearchDto,
  LibraryStatsResponseDto,
  ManagedUploadsStatsResponseDto,
  UpdateLibraryDto,
  ValidateLibraryDto,
  ValidateLibraryResponseDto,
} from 'src/dtos/library.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { LibraryScanService } from 'src/services/library-scan.service.js';
import { LibraryService } from 'src/services/library.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Libraries)
@Controller('libraries')
export class LibraryController {
  constructor(
    private readonly libraryService: LibraryService,
    private readonly scanService: LibraryScanService,
  ) {}

  // =========================================================================
  // Library Collection, Suggestions & Managed Storage Overview
  // =========================================================================

  @Get()
  @Authenticated({ permission: Permission.LibraryRead, admin: true })
  @Endpoint({
    summary: 'Retrieve libraries',
    description: 'Retrieve a list of external libraries, each with its latest scan.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .updated('v3', 'Each library carries its latest scan and removal state'),
  })
  async getAllLibraries(@Query() query: LibrarySearchDto): Promise<LibraryResponseDto[]> {
    const libraries = await this.libraryService.getAll(query);
    return this.scanService.withScans(libraries);
  }

  @Get('folder-album-suggestions')
  @Authenticated({ permission: Permission.LibraryRead, admin: true })
  @Endpoint({
    summary: 'Suggest fewer folder albums',
    description:
      "The signed-in user's libraries that made an album for every folder of a folder-by-event layout, with how many albums one album for each event folder would keep instead.",
    history: new HistoryBuilder().added('v3'),
  })
  getFolderAlbumSuggestions(@Auth() auth: AuthDto): Promise<FolderAlbumSuggestionDto[]> {
    return this.libraryService.getFolderAlbumSuggestions(auth);
  }

  @Get('managed-uploads')
  @Authenticated({ permission: Permission.LibraryStatistics, admin: true })
  @Endpoint({
    summary: 'Retrieve managed upload statistics',
    description:
      'Retrieve, for every active account, the photos, videos and original sizes it keeps in managed upload storage rather than in external libraries.',
    history: new HistoryBuilder().added('v3'),
  })
  getManagedUploadStatistics(): Promise<ManagedUploadsStatsResponseDto[]> {
    return this.libraryService.getManagedUploads();
  }

  @Post()
  @Authenticated({ permission: Permission.LibraryCreate, admin: true })
  @Endpoint({
    summary: 'Create a library',
    description: 'Create a new external library.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createLibrary(@Auth() auth: AuthDto, @Body() payload: CreateLibraryDto): Promise<LibraryResponseDto> {
    return this.libraryService.create(payload, auth);
  }

  // =========================================================================
  // Single Library Management & Validation
  // =========================================================================

  @Get(':id')
  @Authenticated({ permission: Permission.LibraryRead, admin: true })
  @Endpoint({
    summary: 'Retrieve a library',
    description: 'Retrieve an external library by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async getLibrary(@Param() params: UUIDParamDto): Promise<LibraryResponseDto> {
    const [enriched] = await this.scanService.withScans([await this.libraryService.get(params.id)]);
    return enriched;
  }

  @Put(':id')
  @Authenticated({ permission: Permission.LibraryUpdate, admin: true })
  @Endpoint({
    summary: 'Update a library',
    description: 'Update an existing external library.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateLibrary' }),
  })
  updateLibrary(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: UpdateLibraryDto,
  ): Promise<LibraryResponseDto> {
    return this.libraryService.update(params.id, payload, auth);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.LibraryUpdate, admin: true })
  updateLibraryV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: UpdateLibraryDto,
  ): Promise<LibraryResponseDto> {
    return this.libraryService.update(params.id, payload, auth);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.LibraryDelete, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a library',
    description: 'Delete an external library by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteLibrary(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.libraryService.delete(params.id, auth);
  }

  @Post(':id/validate')
  @Authenticated({ admin: true })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Validate library settings',
    description: 'Validate the settings of an external library.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  validate(@Param() params: UUIDParamDto, @Body() payload: ValidateLibraryDto): Promise<ValidateLibraryResponseDto> {
    return this.libraryService.validate(params.id, payload);
  }

  @Get(':id/statistics')
  @Authenticated({ permission: Permission.LibraryStatistics, admin: true })
  @Endpoint({
    summary: 'Retrieve library statistics',
    description:
      'Retrieve statistics for a specific external library, including number of videos, images, and storage usage.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getLibraryStatistics(@Param() params: UUIDParamDto): Promise<LibraryStatsResponseDto> {
    return this.libraryService.getStatistics(params.id);
  }

  // =========================================================================
  // Scanning & Two-Stage Removal
  // =========================================================================

  @Post(':id/scan')
  @Authenticated({ permission: Permission.LibraryUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Scan a library',
    description: 'Queue a scan for the external library to find and import new assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  scanLibrary(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.scanService.queueManual(auth, params.id);
  }

  @Post(':id/scan/every-file')
  @Authenticated({ permission: Permission.LibraryUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Check every file of a library again',
    description:
      'Queue a scan that reads every file in the folder again (its date, place and details), not only the new and changed ones.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  scanLibraryEveryFile(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.scanService.queueManual(auth, params.id, true);
  }

  @Delete(':id/scan')
  @Authenticated({ permission: Permission.LibraryUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Cancel a library scan',
    description:
      "Stop the external library's waiting, running or paused scan. Items it already handled stay as they are.",
    history: new HistoryBuilder().added('v3'),
  })
  cancelLibraryScan(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.scanService.cancel(auth, params.id);
  }

  @Get(':id/removal')
  @Authenticated({ permission: Permission.LibraryDelete, admin: true })
  @Endpoint({
    summary: 'Review a library removal',
    description:
      'The first stage of removing an external library: the indexed items, albums, shared links and faces the removal takes with it, and a token to confirm it with. Source files are never deleted.',
    history: new HistoryBuilder().added('v3'),
  })
  async getLibraryRemovalReview(@Param() params: UUIDParamDto): Promise<LibraryRemovalReviewDto> {
    const review = await this.libraryService.getRemovalReview(params.id);
    const scanActive = await this.scanService.isActive(params.id);
    return { ...review, scanActive };
  }

  @Post(':id/removal')
  @Authenticated({ permission: Permission.LibraryDelete, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove a library',
    description:
      'The second stage of removing an external library: confirm with the typed name and the review token. Refused when the library changed after the review.',
    history: new HistoryBuilder().added('v3'),
  })
  removeLibrary(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: LibraryRemovalDto,
  ): Promise<void> {
    return this.libraryService.remove(auth, params.id, payload);
  }
}

/** Administrative folder browser and media estimator for adding external libraries. */
@ApiTags(ApiTag.Libraries)
@Controller('admin/libraries')
export class LibraryAdminController {
  constructor(private readonly libraryService: LibraryService) {}

  @Get('folders')
  @Authenticated({ permission: Permission.LibraryCreate, admin: true })
  @Endpoint({
    summary: 'Browse folders on the server',
    description:
      'For an administrator choosing a folder of photos to add: the folders under a path the server can see (names only; hidden, system and NAS folders are left out), and what a new folder skips by default.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  browseLibraryFolders(@Query() query: LibraryFolderBrowseDto): Promise<LibraryFolderBrowseResponseDto> {
    return this.libraryService.browseFolders(query);
  }

  @Get('folders/estimate')
  @Authenticated({ permission: Permission.LibraryCreate, admin: true })
  @Endpoint({
    summary: 'Count the photos in a folder',
    description:
      'For an administrator adding a folder of photos: about how many photos and videos it holds and their size, skipping what the folder would skip. Stops early on a very large or slow folder and says so.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  estimateLibraryFolder(@Query() query: LibraryFolderEstimateDto): Promise<LibraryFolderEstimateResponseDto> {
    return this.libraryService.estimateFolder(query);
  }
}
