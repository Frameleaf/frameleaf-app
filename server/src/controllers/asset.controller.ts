import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { ApiExcludeEndpoint, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AssetFontResponseDto } from 'src/dtos/asset-font.dto.js';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import {
  AssetAllMetadataResponseDto,
  AssetBulkDeleteDto,
  AssetBulkDeleteResponseDto,
  AssetBulkUpdateDto,
  AssetCopyDto,
  AssetCopyToLibraryDto,
  AssetCopyToLibraryResponseDto,
  AssetImageEnrichmentActionRequestDto,
  AssetImageEnrichmentResponseDto,
  AssetInfoBatchDto,
  AssetInfoBatchResponseDto,
  AssetJobsDto,
  AssetMetadataBulkDeleteDto,
  AssetMetadataBulkResponseDto,
  AssetMetadataBulkUpsertDto,
  AssetMetadataResponseDto,
  AssetMetadataRouteParams,
  AssetMetadataUpsertDto,
  AssetNoteDto,
  AssetNoteUpdateDto,
  AssetStatsDto,
  AssetStatsResponseDto,
  UpdateAssetDto,
} from 'src/dtos/asset.dto.js';
import { AssetContentCredentialsDetailDto } from 'src/dtos/content-credentials.dto.js';
import {
  AssetEditKeyframesResponseDto,
  AssetEditsCreateDto,
  AssetEditsResponseDto,
  VideoEditExportDto,
  VideoEditVersionParamsDto,
  VideoEditVersionResponseDto,
} from 'src/dtos/editing.dto.js';
import {
  LostOriginalsCheckedDto,
  LostOriginalsQueryDto,
  LostOriginalsResponseDto,
} from 'src/dtos/lost-originals.dto.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import {
  ProcessingFailureActionDto,
  ProcessingFailureQueryDto,
  ProcessingFailureResponseDto,
} from 'src/dtos/processing-failure.dto.js';
import { SharedFavoritesResponseDto } from 'src/dtos/shared-favorite.dto.js';
import { ApiTag, Permission, RouteKey } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { AssetService } from 'src/services/asset.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { MediaHealthService } from 'src/services/media-health.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class AssetController {
  constructor(
    private readonly assetService: AssetService,
    private readonly imageEnrichmentService: ImageEnrichmentService,
    private readonly mediaHealthService: MediaHealthService,
  ) {}

  // =========================================================================
  // Collection Queries, Statistics & Batch Operations
  // =========================================================================

  @Get('statistics')
  @Authenticated({ permission: Permission.AssetStatistics })
  @Endpoint({
    summary: 'Get asset statistics',
    description: 'Retrieve various statistics about the assets owned by the authenticated user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetStatistics(@Auth() auth: AuthDto, @Query() filter: AssetStatsDto): Promise<AssetStatsResponseDto> {
    return this.assetService.getStatistics(auth, filter);
  }

  @Get('lost-originals')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List the photos the server lost',
    description:
      "Lists the caller's own photos and videos whose original file the server cannot find anywhere, so a phone can look for them and send them back. Empty while asking phones is switched off.",
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  getLostOriginals(@Auth() auth: AuthDto, @Query() query: LostOriginalsQueryDto): Promise<LostOriginalsResponseDto> {
    return this.mediaHealthService.listLostOriginals(auth, query);
  }

  @Post('lost-originals/checked')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Report lost photos a phone does not have',
    description:
      "Says which of the caller's lost originals this phone looked for and does not have. Anything that is not one of the caller's open lost originals is ignored.",
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  reportLostOriginalsChecked(@Auth() auth: AuthDto, @Body() payload: LostOriginalsCheckedDto): Promise<void> {
    return this.mediaHealthService.recordPhoneChecked(auth, payload);
  }

  @Get('processing-failures')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({ summary: 'List asset processing failures', history: new HistoryBuilder().added('v3').alpha('v3') })
  getProcessingFailures(
    @Auth() auth: AuthDto,
    @Query() query: ProcessingFailureQueryDto,
  ): Promise<ProcessingFailureResponseDto[]> {
    return this.assetService.getProcessingFailures(auth, query);
  }

  @Post('processing-failures/retry')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({ summary: 'Retry asset processing failures', history: new HistoryBuilder().added('v3').alpha('v3') })
  retryProcessingFailures(@Auth() auth: AuthDto, @Body() payload: ProcessingFailureActionDto): Promise<void> {
    return this.assetService.retryProcessingFailures(auth, payload);
  }

  @Post('processing-failures/dismiss')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({ summary: 'Dismiss asset processing failures', history: new HistoryBuilder().added('v3').alpha('v3') })
  dismissProcessingFailures(@Auth() auth: AuthDto, @Body() payload: ProcessingFailureActionDto): Promise<void> {
    return this.assetService.dismissProcessingFailures(auth, payload);
  }

  @Get('favorites/shared')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Favorites shared with you',
    description:
      'Your own hearts on items someone else owns, grouped by the shared space or album you see them through. Not available through a shared link.',
    history: new HistoryBuilder().added('v3'),
  })
  getSharedFavorites(@Auth() auth: AuthDto): Promise<SharedFavoritesResponseDto> {
    return this.assetService.getSharedFavorites(auth);
  }

  @Post('jobs')
  @Authenticated({ permission: Permission.JobCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Run an asset job',
    description: 'Run a specific job on a set of assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  runAssetJobs(@Auth() auth: AuthDto, @Body() payload: AssetJobsDto): Promise<void> {
    return this.assetService.run(auth, payload);
  }

  @Post('copy-to-library')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Add shared items to your library',
    description:
      'Add items you can see through a shared album, space or link to your own library, as your own copies of the same stored files. A link must allow downloads. Locked items are never added (FL-837).',
    history: new HistoryBuilder().added('v2'),
  })
  copyAssetsToLibrary(
    @Auth() auth: AuthDto,
    @Body() payload: AssetCopyToLibraryDto,
  ): Promise<AssetCopyToLibraryResponseDto> {
    return this.assetService.copyToLibrary(auth, payload);
  }

  @Post('info')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Retrieve several assets',
    description:
      'Retrieve detailed information about up to 200 assets in one request, each exactly as the single-asset read returns it and with the same access check. Assets the caller may not read, or that do not exist, are left out instead of failing the request.',
    history: new HistoryBuilder().added('v3'),
  })
  getAssetsInfo(@Auth() auth: AuthDto, @Body() payload: AssetInfoBatchDto): Promise<AssetInfoBatchResponseDto> {
    return this.assetService.getMany(auth, payload);
  }

  @Post('lock')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Lock assets',
    description:
      'Locks assets: they keep their albums and organization, are hidden from every view except the Locked view of their owner in a PIN-unlocked session, and stacks and live photos lock as a whole.',
    history: new HistoryBuilder().added('v3'),
  })
  lockAssets(@Auth() auth: AuthDto, @Body() payload: BulkIdsDto): Promise<void> {
    return this.assetService.lock(auth, payload);
  }

  @Post('unlock')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Unlock assets',
    description:
      'Unlocks assets the caller owns, whatever locked them, returning each exactly where it was. Requires a PIN-unlocked session.',
    history: new HistoryBuilder().added('v3'),
  })
  unlockAssets(@Auth() auth: AuthDto, @Body() payload: BulkIdsDto): Promise<void> {
    return this.imageEnrichmentService.unlockAssets(auth, payload);
  }

  @Put()
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Update assets',
    description: 'Updates multiple assets at the same time.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateAssets' }),
  })
  updateAssets(@Auth() auth: AuthDto, @Body() payload: AssetBulkUpdateDto): Promise<void> {
    return this.assetService.updateAll(auth, payload);
  }

  @Patch()
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  updateAssetsV3(@Auth() auth: AuthDto, @Body() payload: AssetBulkUpdateDto): Promise<void> {
    return this.assetService.updateAll(auth, payload);
  }

  @Delete()
  @Authenticated({ permission: Permission.AssetDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete assets',
    description: 'Deletes multiple assets at the same time.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  @ApiResponse({
    status: 200,
    type: AssetBulkDeleteResponseDto,
    description: 'Only for `libraryScope: personal` without `force`: what stayed in Boards',
  })
  @ApiResponse({ status: 204, description: 'Every other delete, `force` and `libraryScope: design` included' })
  async deleteAssets(
    @Auth() auth: AuthDto,
    @Body() payload: AssetBulkDeleteDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AssetBulkDeleteResponseDto | void> {
    const outcome = await this.assetService.deleteAll(auth, payload);
    if (outcome) {
      response.status(HttpStatus.OK);
    }
    return outcome;
  }

  @Put('copy')
  @Authenticated({ permission: Permission.AssetCopy })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Copy asset',
    description: 'Copy asset information like albums, tags, etc. from one asset to another.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  copyAsset(@Auth() auth: AuthDto, @Body() payload: AssetCopyDto): Promise<void> {
    return this.assetService.copy(auth, payload);
  }

  @Put('metadata')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Upsert asset metadata',
    description: 'Upsert metadata key-value pairs for multiple assets.',
    history: new HistoryBuilder().added('v1').beta('v2.5.0'),
  })
  updateBulkAssetMetadata(
    @Auth() auth: AuthDto,
    @Body() payload: AssetMetadataBulkUpsertDto,
  ): Promise<AssetMetadataBulkResponseDto[]> {
    return this.assetService.upsertBulkMetadata(auth, payload);
  }

  @Delete('metadata')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete asset metadata',
    description: 'Delete metadata key-value pairs for multiple assets.',
    history: new HistoryBuilder().added('v1').beta('v2.5.0'),
  })
  deleteBulkAssetMetadata(@Auth() auth: AuthDto, @Body() payload: AssetMetadataBulkDeleteDto): Promise<void> {
    return this.assetService.deleteBulkMetadata(auth, payload);
  }

  // =========================================================================
  // Single Asset Read, Update & Enrichment
  // =========================================================================

  @Get(':id')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve an asset',
    description: 'Retrieve detailed information about a specific asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetInfo(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetResponseDto> {
    return this.assetService.get(auth, params.id) as Promise<AssetResponseDto>;
  }

  @Put(':id')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Update an asset',
    description: 'Update information of a specific asset.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateAsset' }),
  })
  updateAsset(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: UpdateAssetDto,
  ): Promise<AssetResponseDto> {
    return this.assetService.update(auth, params.id, payload);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.AssetUpdate })
  updateAssetV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: UpdateAssetDto,
  ): Promise<AssetResponseDto> {
    return this.assetService.update(auth, params.id, payload);
  }

  @Get(':id/image-enrichment')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Get image enrichment metadata',
    description: 'Retrieve private image description, tag, and NSFW detection metadata for a specific asset.',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  getAssetImageEnrichment(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
  ): Promise<AssetImageEnrichmentResponseDto> {
    return this.imageEnrichmentService.getAssetEnrichment(auth, params.id);
  }

  @Put(':id/image-enrichment')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Update image enrichment metadata',
    description: 'Run repair actions for generated image descriptions, tags, and NSFW detection metadata.',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  updateAssetImageEnrichment(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: AssetImageEnrichmentActionRequestDto,
  ): Promise<AssetImageEnrichmentResponseDto> {
    return this.imageEnrichmentService.updateAssetEnrichment(auth, params.id, payload);
  }

  @Get(':id/font')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Read what a font in Boards says about itself',
    description:
      'Family, style, weight, glyph count, variable axes and named styles, features, writing systems and licence of a font item (an asset of type OTHER in the design workspace). 404 for anything that is not a font. The font file is the asset original, which a shared link sends only when it allows downloads.',
    history: new HistoryBuilder().added('v3'),
  })
  getAssetFont(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetFontResponseDto> {
    return this.assetService.getFont(auth, params.id);
  }

  @Post(':id/views')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Record an asset view',
    description: 'Count one opening of the asset in a viewer, for Year in Review. Call once per open, not per render.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  recordAssetView(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.assetService.recordView(auth, params.id);
  }

  @Get(':id/ocr')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve asset OCR data',
    description: 'Retrieve all OCR (Optical Character Recognition) data associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetOcr(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetOcrResponseDto[]> {
    return this.assetService.getOcr(auth, params.id);
  }

  @Get(':id/content-credentials')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Get C2PA content credentials',
    description:
      'Retrieve the validated C2PA Content Credentials manifest, provenance history, and ingredient tree for a specific asset. Hidden on shared links that withhold metadata.',
    history: new HistoryBuilder().added('v3'),
  })
  getAssetContentCredentials(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
  ): Promise<AssetContentCredentialsDetailDto> {
    return this.assetService.getContentCredentials(auth, params.id);
  }

  // =========================================================================
  // Single Asset Metadata
  // =========================================================================

  @Get(':id/metadata/all')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({ summary: 'Get original and sidecar metadata', history: new HistoryBuilder().added('v3') })
  getAssetAllMetadata(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetAllMetadataResponseDto> {
    return this.assetService.getAllMetadata(auth, params.id);
  }

  @Get(':id/note')
  @Header('Cache-Control', 'private, no-store')
  @Authenticated({ permission: Permission.AssetRead, sessionOnly: true })
  @Endpoint({
    summary: 'Read your private note on an asset',
    description:
      'Only the owner of the asset can read its note, signed in: API keys and connected apps cannot, whatever their permissions. It is never part of any other answer, and never written into the file or its sidecar.',
    history: new HistoryBuilder().added('v3'),
  })
  getAssetNote(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetNoteDto> {
    return this.assetService.getNote(auth, params.id);
  }

  @Put(':id/note')
  @Authenticated({ permission: Permission.AssetUpdate, sessionOnly: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Write your private note on an asset',
    description:
      'Only the owner of the asset can write its note, signed in: API keys and connected apps cannot, whatever their permissions. An empty note removes it. With `from`, a note that was changed in the meantime is left as it is and the answer is 409.',
    history: new HistoryBuilder().added('v3'),
  })
  updateAssetNote(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: AssetNoteUpdateDto,
  ): Promise<void> {
    return this.assetService.updateNote(auth, params.id, payload);
  }

  @Get(':id/metadata')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get asset metadata',
    description: 'Retrieve all metadata key-value pairs associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetMetadata(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetMetadataResponseDto[]> {
    return this.assetService.getMetadata(auth, params.id);
  }

  @Put(':id/metadata')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Update asset metadata',
    description: 'Update or add metadata key-value pairs for the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateAssetMetadata(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: AssetMetadataUpsertDto,
  ): Promise<AssetMetadataResponseDto[]> {
    return this.assetService.upsertMetadata(auth, params.id, payload);
  }

  @Get(':id/metadata/:key')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve asset metadata by key',
    description: 'Retrieve the value of a specific metadata key associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetMetadataByKey(
    @Auth() auth: AuthDto,
    @Param() params: AssetMetadataRouteParams,
  ): Promise<AssetMetadataResponseDto> {
    return this.assetService.getMetadataByKey(auth, params.id, params.key);
  }

  @Delete(':id/metadata/:key')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete asset metadata by key',
    description: 'Delete a specific metadata key-value pair associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteAssetMetadata(@Auth() auth: AuthDto, @Param() params: AssetMetadataRouteParams): Promise<void> {
    return this.assetService.deleteMetadataByKey(auth, params.id, params.key);
  }

  // =========================================================================
  // Non-Destructive Edits & Video Edit Versions
  // =========================================================================

  @Get(':id/edits')
  @Authenticated({ permission: Permission.AssetEditGet })
  @Endpoint({
    summary: 'Retrieve edits for an existing asset',
    description: 'Retrieve a series of edit actions (crop, rotate, mirror) associated with the specified asset.',
    history: new HistoryBuilder().added('v2.5.0').beta('v2.5.0'),
  })
  getAssetEdits(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetEditsResponseDto> {
    return this.assetService.getAssetEdits(auth, params.id);
  }

  @Get(':id/edits/keyframes')
  @Authenticated({ permission: Permission.AssetEditGet })
  @Endpoint({
    summary: "List the original video's keyframes",
    description:
      "The keyframe times of the original video, so an editor can show where a fast (keyframe) trim actually cuts. Owner's edit permission only; never the edited version.",
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  getAssetEditKeyframes(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<AssetEditKeyframesResponseDto> {
    return this.assetService.getAssetEditKeyframes(auth, params.id);
  }

  @Put(':id/edits')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Apply edits to an existing asset',
    description: 'Apply a series of edit actions (crop, rotate, mirror) to the specified asset.',
    history: new HistoryBuilder().added('v2.5.0').beta('v2.5.0'),
  })
  editAsset(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: AssetEditsCreateDto,
  ): Promise<AssetEditsResponseDto> {
    return this.assetService.editAsset(auth, params.id, payload);
  }

  @Delete(':id/edits')
  @Authenticated({ permission: Permission.AssetEditDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove edits from an existing asset',
    description: 'Removes all edit actions (crop, rotate, mirror) associated with the specified asset.',
    history: new HistoryBuilder().added('v2.5.0').beta('v2.5.0'),
  })
  removeAssetEdits(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.assetService.removeAssetEdits(auth, params.id);
  }

  @Get(':id/edit-versions')
  @Authenticated({ permission: Permission.AssetEditGet })
  @Endpoint({ summary: 'List saved video versions', history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0') })
  getVideoEditVersions(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<VideoEditVersionResponseDto[]> {
    return this.assetService.getVideoEditVersions(auth, params.id);
  }

  @Post(':id/edit-versions/export')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Export the current video version',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  exportVideoEditVersion(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() _payload: VideoEditExportDto,
  ): Promise<VideoEditVersionResponseDto> {
    return this.assetService.exportVideoEditVersion(auth, params.id);
  }

  @Post(':id/edit-versions/:versionId/restore')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({ summary: 'Restore a saved video version', history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0') })
  restoreVideoEditVersion(@Auth() auth: AuthDto, @Param() params: VideoEditVersionParamsDto): Promise<void> {
    return this.assetService.restoreVideoEditVersion(auth, params.id, params.versionId);
  }

  @Delete(':id/edit-versions/:versionId')
  @Authenticated({ permission: Permission.AssetEditDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Prune an unselected video version',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  pruneVideoEditVersion(@Auth() auth: AuthDto, @Param() params: VideoEditVersionParamsDto): Promise<void> {
    return this.assetService.pruneVideoEditVersion(auth, params.id, params.versionId);
  }
}
