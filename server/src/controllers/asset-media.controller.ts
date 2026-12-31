import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Next,
  NotFoundException,
  Param,
  ParseFilePipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiHeader, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import type { UploadFiles } from 'src/types.js';
import type { FrameleafVia } from 'src/utils/frameleaf-sign-in.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AssetBulkUploadCheckResponseDto,
  AssetMediaResponseDto,
  AssetMediaStatus,
} from 'src/dtos/asset-media-response.dto.js';
import {
  AssetBulkUploadCheckDto,
  AssetMediaCreateDto,
  AssetMediaOptionsDto,
  AssetMediaSize,
  AssetPlaybackOptionsDto,
} from 'src/dtos/asset-media.dto.js';
import { AssetDownloadOriginalDto } from 'src/dtos/asset.dto.js';
import { VideoEditVersionParamsDto } from 'src/dtos/editing.dto.js';
import { ApiTag, CacheControl, Permission, RequestHeader, RouteKey } from 'src/enum.js';
import { AssetUploadInterceptor } from 'src/middleware/asset-upload.interceptor.js';
import { Auth, Authenticated, FileResponse, GetLoginDetails, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { DuplicateUploadRequest, FileUploadInterceptor, getFiles } from 'src/middleware/file-upload.interceptor.js';
import { requestVia } from 'src/middleware/frameleaf-via.middleware.js';
import { RemoteMediaCeiling } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  type AssetMediaRedirectResponse,
  AssetMediaService,
  ThumbnailPendingResponse,
} from 'src/services/asset-media.service.js';
import { AssetRestorationService } from 'src/services/asset-restoration.service.js';
import { isGranted } from 'src/utils/access.js';
import { FileDownloadResponse, sendFile } from 'src/utils/file.js';
import { acceptsJxl } from 'src/utils/jxl-variant.js';
import { downloadVisitorOf } from 'src/utils/shared-link-activity.js';
import { MAX_XMP_BYTES } from 'src/utils/xmp-sidecar.js';
import { FileNotEmptyValidator, UUIDParamDto } from 'src/validation.js';

/** 3x7 grey PNG sentinel returned to browser clients while a first-view thumbnail is generated. */
const PENDING_THUMBNAIL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAHCAAAAADo0qh1AAAADklEQVR42mNoaGhgwIEBkxwKgXsS6tAAAAAASUVORK5CYII=',
  'base64',
);

type MediaDeliveryResult = FileDownloadResponse | AssetMediaRedirectResponse | ThumbnailPendingResponse;
type PlaybackViewKind = 'video' | 'preview' | 'fullsize';

const isKnownMediaSize = (value: string): value is AssetMediaSize =>
  Object.values(AssetMediaSize).includes(value as AssetMediaSize);

const hasExplicitAuthorization = (req: Request): boolean =>
  typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;

const buildRelativeMediaRedirect = (requestUrl: string, targetSize: string): string => {
  const queryString = requestUrl.split('?', 2)[1];
  const params = new URLSearchParams(queryString);

  if (targetSize === 'original') {
    params.delete('size');
    return `original?${params.toString()}`;
  }

  if (isKnownMediaSize(targetSize)) {
    params.set('size', targetSize);
    return `thumbnail?${params.toString()}`;
  }

  throw new Error(`Invalid targetSize: ${targetSize}`);
};

@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class AssetMediaController {
  constructor(
    private readonly logger: LoggingRepository,
    private readonly mediaService: AssetMediaService,
    private readonly restorationService: AssetRestorationService,
  ) {}

  // =========================================================================
  // Upload & Sidecar Ingestion
  // =========================================================================

  @Post()
  @Authenticated({ permission: Permission.AssetUpload, sharedLink: true, uploadOnlyLink: true })
  @UseInterceptors(AssetUploadInterceptor, FileUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiHeader({
    name: RequestHeader.Checksum,
    description:
      'SHA-256 checksum (preferred) or SHA-1 checksum (legacy) for duplicate detection before upload; hex or base64-encoded',
    required: false,
  })
  @ApiBody({ description: 'Asset Upload Information', type: AssetMediaCreateDto })
  @ApiResponse({
    status: 200,
    description: 'Asset is a duplicate',
    type: AssetMediaResponseDto,
  })
  @ApiResponse({
    status: 201,
    description: 'Asset uploaded successfully',
    type: AssetMediaResponseDto,
  })
  @Endpoint({
    summary: 'Upload asset',
    description: 'Uploads a new asset to the server.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async uploadAsset(
    @Auth() auth: AuthDto,
    @UploadedFiles(new ParseFilePipe({ validators: [new FileNotEmptyValidator(['assetData'])] })) files: UploadFiles,
    @Body() payload: AssetMediaCreateDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AssetMediaResponseDto> {
    const { file, sidecarFile } = getFiles(files);

    const preDetectedDuplicate = (request as DuplicateUploadRequest).duplicateUpload;
    if (preDetectedDuplicate) {
      const resolvedDuplicate = await this.mediaService.answerReceivedDuplicate(
        auth,
        payload,
        file,
        preDetectedDuplicate.checksum,
        sidecarFile,
      );
      if (resolvedDuplicate) {
        response.status(HttpStatus.OK);
        return resolvedDuplicate;
      }
    }

    await this.mediaService.refuseDeletedUpload(auth, file, sidecarFile);
    const result = await this.mediaService.uploadAsset(auth, payload, file, sidecarFile);
    if (result.status === AssetMediaStatus.DUPLICATE) {
      response.status(HttpStatus.OK);
    }

    return result;
  }

  @Post('bulk-upload-check')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Check bulk upload',
    description: 'Determine which assets have already been uploaded to the server based on their SHA1 checksums.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  checkBulkUpload(
    @Auth() auth: AuthDto,
    @Body() payload: AssetBulkUploadCheckDto,
  ): Promise<AssetBulkUploadCheckResponseDto> {
    return this.mediaService.bulkUploadCheck(auth, payload);
  }

  @Put(':id/sidecar')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseInterceptors(FileInterceptor('sidecarData', { limits: { files: 1, fileSize: MAX_XMP_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['sidecarData'],
      properties: { sidecarData: { type: 'string', format: 'binary' }, useFileValues: { type: 'boolean' } },
    },
  })
  @Endpoint({ summary: 'Replace the photo XMP sidecar', history: new HistoryBuilder().added('v3') })
  async replaceAssetSidecar(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @UploadedFile(new ParseFilePipe()) file: Express.Multer.File,
    @Body('useFileValues') useFileValues?: string,
  ): Promise<void> {
    await this.mediaService.replaceSidecar(auth, params.id, file.buffer, useFileValues === 'true');
  }

  // =========================================================================
  // Original & Master File Downloads
  // =========================================================================

  @Get(':id/original')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetDownload, sharedLink: true })
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download original asset',
    description:
      'Downloads the original file, selected edit, or an explicitly requested still-image or document PDF export.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async downloadAsset(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() options: AssetDownloadOriginalDto,
    @Req() request: Request,
    @Res() response: Response,
    @Next() next: NextFunction,
    @GetLoginDetails() loginDetails: LoginDetails,
  ) {
    const visitor = downloadVisitorOf(request, loginDetails.securityClientIp || loginDetails.clientIp);
    await this.streamAbortableFile(response, next, (signal) =>
      this.mediaService.downloadOriginal(auth, params.id, options, signal, visitor),
    );
  }

  @Get(':id/edit-versions/:versionId/download')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetDownload })
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download a video version master',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async downloadVideoEditVersion(
    @Auth() auth: AuthDto,
    @Param() params: VideoEditVersionParamsDto,
    @Res() response: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(
      response,
      next,
      () => this.mediaService.downloadVideoEditVersion(auth, params.id, params.versionId),
      this.logger,
    );
  }

  // =========================================================================
  // Thumbnail & Video Playback Delivery
  // =========================================================================

  @Get(':id/thumbnail')
  @FileResponse('image/jpeg', 'image/webp', 'image/jxl', 'image/*')
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  @RemoteMediaCeiling()
  @Endpoint({
    summary: 'View asset thumbnail',
    description:
      'Retrieve the thumbnail image for the specified asset. Viewing the fullsize thumbnail might redirect to downloadAsset, which requires a different permission.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async viewAsset(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() options: AssetMediaOptionsDto,
    @Req() request: Request,
    @Res() response: Response,
    @Next() next: NextFunction,
  ) {
    if (options.size === AssetMediaSize.Original) {
      this.logger.deprecate(
        'Calling the thumbnail endpoint with size=original is deprecated. Use the :id/original endpoint instead',
      );
      return response.redirect(buildRelativeMediaRedirect(request.url, 'original'));
    }

    const via = requestVia(request);
    const playbackView = this.resolveThumbnailView(options.size);
    const isFaceSource = playbackView === 'preview' && options.faceSource === true;
    if (isFaceSource) {
      options.edited = true;
    }

    const jxlAccepted = acceptsJxl(request.headers.accept);
    const delivery = await this.loadThumbnailDelivery(
      auth,
      params.id,
      options,
      playbackView,
      isFaceSource,
      via,
      jxlAccepted,
    );
    const bearerClient = hasExplicitAuthorization(request);

    if (delivery instanceof FileDownloadResponse) {
      await sendFile(response, next, () => Promise.resolve(delivery), this.logger);
      return;
    }

    if (delivery instanceof ThumbnailPendingResponse) {
      this.respondThumbnailPending(response, delivery, bearerClient);
      return;
    }

    if (bearerClient) {
      const handledInline = await this.serveRedirectTargetInline(
        auth,
        params.id,
        options,
        delivery.targetSize,
        isFaceSource,
        via,
        jxlAccepted,
        response,
        next,
      );
      if (handledInline) {
        return;
      }
    }

    return response.redirect(buildRelativeMediaRedirect(request.url, delivery.targetSize));
  }

  @Get(':id/video/playback')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  @Endpoint({
    summary: 'Play asset video',
    description: 'Streams the video file for the specified asset. This endpoint also supports byte range requests.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async playAssetVideo(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: AssetPlaybackOptionsDto,
    @Res() response: Response,
    @Next() next: NextFunction,
  ) {
    const loader = async (): Promise<FileDownloadResponse> => {
      if (query.edited === false) {
        return this.mediaService.playbackVideo(auth, params.id, false);
      }
      const chosen = await this.resolveWithPlaybackChoice(auth, params.id, 'video', () =>
        this.mediaService.playbackVideo(auth, params.id, query.edited ?? true),
      );
      return chosen as FileDownloadResponse;
    };

    await sendFile(response, next, loader, this.logger);
  }

  @Get(':id/video/studio-hdr')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetView })
  @Endpoint({
    summary: 'Play the Studio HDR intermediate',
    description:
      'Streams the 10-bit AV1 intermediate that keeps an HDR video’s BT.2020 PQ or HLG signal, for the Studio editor. Not found until it has been made (placing the video in a Studio project queues it). Supports byte range requests.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  async playStudioHdrVideo(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Res() response: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(response, next, () => this.mediaService.playbackStudioHdrVideo(auth, params.id), this.logger);
  }

  // =========================================================================
  // Internal Media Resolution Helpers
  // =========================================================================

  private resolveThumbnailView(size?: AssetMediaSize): 'preview' | 'fullsize' | null {
    if (size === AssetMediaSize.FULLSIZE) {
      return 'fullsize';
    }
    if (size === AssetMediaSize.PREVIEW) {
      return 'preview';
    }
    return null;
  }

  private loadThumbnailDelivery(
    auth: AuthDto,
    assetId: string,
    options: AssetMediaOptionsDto,
    playbackView: 'preview' | 'fullsize' | null,
    isFaceSource: boolean,
    via: FrameleafVia | null,
    jxlAccepted = false,
  ): Promise<MediaDeliveryResult> {
    if (playbackView && !isFaceSource) {
      return this.resolveWithPlaybackChoice(
        auth,
        assetId,
        playbackView,
        () => this.mediaService.viewThumbnail(auth, assetId, options, via, { acceptsJxl: jxlAccepted }),
        via,
        options.dynamicRange,
      );
    }
    return this.mediaService.viewThumbnail(auth, assetId, options, via, { acceptsJxl: jxlAccepted });
  }

  private async resolveWithPlaybackChoice(
    auth: AuthDto,
    assetId: string,
    view: PlaybackViewKind,
    fallback: () => Promise<MediaDeliveryResult>,
    via: FrameleafVia | null = null,
    dynamicRange?: AssetMediaOptionsDto['dynamicRange'],
  ): Promise<MediaDeliveryResult> {
    const allowFullSize = view === 'fullsize' ? await this.mediaService.fullSizeAllowed(via) : true;
    const choice = await this.restorationService.getPlaybackChoice(auth, assetId, view, allowFullSize);

    if (choice.file) {
      if (dynamicRange === 'hdr') {
        throw new NotFoundException('The selected restored photo has no HDR rendition');
      }
      return choice.file;
    }

    const ordinary = await fallback();
    if (choice.revalidate && ordinary instanceof FileDownloadResponse) {
      return new FileDownloadResponse({ ...ordinary, cacheControl: CacheControl.PrivateWithoutCache });
    }
    return ordinary;
  }

  private respondThumbnailPending(response: Response, pending: ThumbnailPendingResponse, bearerClient: boolean): void {
    response.header('Cache-Control', 'no-store').header('Retry-After', String(pending.retryAfterSeconds));
    if (bearerClient) {
      throw new NotFoundException('Asset media not found');
    }
    response.status(HttpStatus.ACCEPTED).type('image/png').send(PENDING_THUMBNAIL_PNG);
  }

  private async serveRedirectTargetInline(
    auth: AuthDto,
    assetId: string,
    options: AssetMediaOptionsDto,
    targetSize: string,
    isFaceSource: boolean,
    via: FrameleafVia | null,
    jxlAccepted: boolean,
    response: Response,
    next: NextFunction,
  ): Promise<boolean> {
    if (targetSize === 'original') {
      if (auth?.apiKey && !isGranted({ requested: [Permission.AssetDownload], current: auth.apiKey.permissions })) {
        throw new ForbiddenException(`Missing required permission: ${Permission.AssetDownload}`);
      }
      await this.streamAbortableFile(response, next, (signal) =>
        this.mediaService.downloadOriginal(auth, assetId, { edited: options.edited ?? false }, signal),
      );
      return true;
    }

    if (!isKnownMediaSize(targetSize)) {
      return false;
    }

    const downgradedOptions: AssetMediaOptionsDto = { ...options, size: targetSize };
    const fallbackView = targetSize === AssetMediaSize.PREVIEW ? 'preview' : null;
    const resolved = await this.loadThumbnailDelivery(
      auth,
      assetId,
      downgradedOptions,
      fallbackView,
      isFaceSource,
      via,
      jxlAccepted,
    );

    if (resolved instanceof FileDownloadResponse) {
      await sendFile(response, next, () => Promise.resolve(resolved), this.logger);
      return true;
    }

    if (resolved instanceof ThumbnailPendingResponse) {
      this.respondThumbnailPending(response, resolved, true);
      return true;
    }

    return false;
  }

  private async streamAbortableFile(
    response: Response,
    next: NextFunction,
    loader: (signal: AbortSignal) => Promise<FileDownloadResponse>,
  ): Promise<void> {
    const abortController = new AbortController();
    const onClose = () => abortController.abort();

    response.once('close', onClose);
    if (response.destroyed) {
      onClose();
    }

    try {
      await sendFile(response, next, () => loader(abortController.signal), this.logger);
    } finally {
      response.removeListener('close', onClose);
    }
  }
}
