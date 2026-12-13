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
import { type NextFunction, type Request, type Response } from 'express';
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
import { type AuthDto } from 'src/dtos/auth.dto.js';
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
import { downloadVisitorOf } from 'src/utils/shared-link-activity.js';
import { MAX_XMP_BYTES } from 'src/utils/xmp-sidecar.js';
import { FileNotEmptyValidator, UUIDParamDto } from 'src/validation.js';

/** FL-980: grey, 3×7 pixels so a client can tell it from a picture (the web's `isPendingPlaceholder`). */
const THUMBNAIL_PLACEHOLDER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAHCAAAAADo0qh1AAAADklEQVR42mNoaGhgwIEBkxwKgXsS6tAAAAAASUVORK5CYII=',
  'base64',
);

@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class AssetMediaController {
  constructor(
    private logger: LoggingRepository,
    private service: AssetMediaService,
    private restorationService: AssetRestorationService,
  ) {}

  /**
   * FL-115: the owner's chosen restored version replaces what their own sessions play or view;
   * otherwise the ordinary file, revalidated while a switch is possible.
   */
  private async withPlaybackChoice(
    auth: AuthDto,
    id: string,
    view: 'video' | 'preview' | 'fullsize',
    ordinary: () => Promise<FileDownloadResponse | AssetMediaRedirectResponse | ThumbnailPendingResponse>,
    via: FrameleafVia | null = null,
    dynamicRange?: AssetMediaOptionsDto['dynamicRange'],
  ): Promise<FileDownloadResponse | AssetMediaRedirectResponse | ThumbnailPendingResponse> {
    // FL-161: through the relay a full-size restored result is refused like an original
    const fullSizeAllowed = view === 'fullsize' ? await this.service.fullSizeAllowed(via) : true;
    const choice = await this.restorationService.getPlaybackChoice(auth, id, view, fullSizeAllowed);
    if (choice.file) {
      // Restoration stills currently have SDR output only; never substitute one for an explicit HDR request.
      if (dynamicRange === 'hdr') throw new NotFoundException('The selected restored photo has no HDR rendition');
      return choice.file;
    }
    const response = await ordinary();
    return choice.revalidate && response instanceof FileDownloadResponse
      ? new FileDownloadResponse({ ...response, cacheControl: CacheControl.PrivateWithoutCache })
      : response;
  }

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
    @Body() dto: AssetMediaCreateDto,
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AssetMediaResponseDto> {
    const { file, sidecarFile } = getFiles(files);
    // FL-1852: named a duplicate by its checksum header, but received to see its whole form
    const named = (request as DuplicateUploadRequest).duplicateUpload;
    const duplicate =
      named && (await this.service.answerReceivedDuplicate(auth, dto, file, named.checksum, sidecarFile));
    if (duplicate) {
      res.status(HttpStatus.OK);
      return duplicate;
    }
    // FL-813: what the account deleted and asked not to have uploaded again is refused (409 deleted_by_owner)
    await this.service.refuseDeletedUpload(auth, file, sidecarFile);
    const responseDto = await this.service.uploadAsset(auth, dto, file, sidecarFile);

    if (responseDto.status === AssetMediaStatus.DUPLICATE) {
      res.status(HttpStatus.OK);
    }

    return responseDto;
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
    @Param() { id }: UUIDParamDto,
    @UploadedFile(new ParseFilePipe()) file: Express.Multer.File,
    @Body('useFileValues') useFileValues?: string,
  ): Promise<void> {
    await this.service.replaceSidecar(auth, id, file.buffer, useFileValues === 'true');
  }

  @Get(':id/edit-versions/:versionId/download')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetDownload })
  // FL-161: a full-resolution master, as large as an original
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download a video version master',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async downloadVideoEditVersion(
    @Auth() auth: AuthDto,
    @Param() { id, versionId }: VideoEditVersionParamsDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(res, next, () => this.service.downloadVideoEditVersion(auth, id, versionId), this.logger);
  }

  private async sendOriginal(
    res: Response,
    next: NextFunction,
    handler: (signal: AbortSignal) => Promise<FileDownloadResponse>,
  ) {
    const controller = new AbortController();
    const abandon = () => controller.abort();
    res.once('close', abandon);
    if (res.destroyed) abandon();
    try {
      await sendFile(res, next, () => handler(controller.signal), this.logger);
    } finally {
      res.removeListener('close', abandon);
    }
  }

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
    @Param() { id }: UUIDParamDto,
    @Query() dto: AssetDownloadOriginalDto,
    @Req() req: Request,
    @Res() res: Response,
    @Next() next: NextFunction,
    @GetLoginDetails() details: LoginDetails,
  ) {
    await this.sendOriginal(res, next, (signal) =>
      this.service.downloadOriginal(
        auth,
        id,
        dto,
        signal,
        downloadVisitorOf(req, details.securityClientIp || details.clientIp),
      ),
    );
  }

  @Get(':id/thumbnail')
  // FL-436: generated sizes are JPEG or WebP; a selected restoration or kept older file can be any image type
  @FileResponse('image/jpeg', 'image/webp', 'image/*')
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  // FL-161: a timeline asks for these by the hundred; they count against the higher media ceiling
  @RemoteMediaCeiling()
  @Endpoint({
    summary: 'View asset thumbnail',
    description:
      'Retrieve the thumbnail image for the specified asset. Viewing the fullsize thumbnail might redirect to downloadAsset, which requires a different permission.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async viewAsset(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: AssetMediaOptionsDto,
    @Req() req: Request,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    if (dto.size === AssetMediaSize.Original) {
      this.logger.deprecate(
        'Calling the thumbnail endpoint with size=original is deprecated. Use the :id/original endpoint instead',
      );
      const [_, reqSearch] = req.url.split('?', 2);
      const redirSearchParams = new URLSearchParams(reqSearch);
      redirSearchParams.delete('size');
      return res.redirect('original?' + redirSearchParams.toString());
    }

    const view =
      dto.size === AssetMediaSize.FULLSIZE ? 'fullsize' : dto.size === AssetMediaSize.PREVIEW ? 'preview' : null;
    // FL-161: through the relay a full-size view falls back to the preview rather than the original
    const via = requestVia(req);
    // Face boxes and their source revision are defined against the ordinary edited preview.
    // A selected restoration can have different pixels and dimensions, so never substitute it.
    const faceSource = view === 'preview' && dto.faceSource === true;
    if (faceSource) {
      dto.edited = true;
    }
    const viewThumbnailRes =
      view && !faceSource
        ? await this.withPlaybackChoice(
            auth,
            id,
            view,
            () => this.service.viewThumbnail(auth, id, dto, via),
            via,
            dto.dynamicRange,
          )
        : await this.service.viewThumbnail(auth, id, dto, via);

    const hasAuthorizationHeader =
      typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
    // FL-980: being made for its first view; never kept, so the next request asks again. A browser gets a placeholder.
    // A native app would keep and show that as the photo, so it gets "not found", as for any thumbnail not made yet.
    const sendPending = ({ retryAfterSeconds }: ThumbnailPendingResponse) => {
      res.header('Cache-Control', 'no-store').header('Retry-After', String(retryAfterSeconds));
      if (hasAuthorizationHeader) {
        throw new NotFoundException('Asset media not found');
      }
      res.status(202).type('image/png').send(THUMBNAIL_PLACEHOLDER);
    };

    if (viewThumbnailRes instanceof FileDownloadResponse) {
      await sendFile(res, next, () => Promise.resolve(viewThumbnailRes), this.logger);
    } else if (viewThumbnailRes instanceof ThumbnailPendingResponse) {
      sendPending(viewThumbnailRes);
    } else {
      // viewThumbnailRes is a AssetMediaRedirectResponse
      // which redirects to the original asset or a specific size to make better use of caching.
      // Clients authenticating via Authorization header (such as native apps without cookies) lose
      // the header when HTTP stacks like URLSession follow a 302 redirect, so serve inline for them.
      const { targetSize } = viewThumbnailRes;
      if (hasAuthorizationHeader) {
        if (targetSize === 'original') {
          if (auth?.apiKey && !isGranted({ requested: [Permission.AssetDownload], current: auth.apiKey.permissions })) {
            throw new ForbiddenException(`Missing required permission: ${Permission.AssetDownload}`);
          }
          await this.sendOriginal(res, next, (signal) =>
            this.service.downloadOriginal(auth, id, { edited: dto.edited ?? false }, signal),
          );
          return;
        }
        if (Object.values(AssetMediaSize).includes(targetSize)) {
          const nextDto = { ...dto, size: targetSize };
          const fallbackView = targetSize === AssetMediaSize.PREVIEW ? 'preview' : null;
          const resolved =
            fallbackView && !faceSource
              ? await this.withPlaybackChoice(
                  auth,
                  id,
                  fallbackView,
                  () => this.service.viewThumbnail(auth, id, nextDto, via),
                  via,
                  dto.dynamicRange,
                )
              : await this.service.viewThumbnail(auth, id, nextDto, via);
          if (resolved instanceof FileDownloadResponse) {
            await sendFile(res, next, () => Promise.resolve(resolved), this.logger);
            return;
          }
          if (resolved instanceof ThumbnailPendingResponse) {
            sendPending(resolved);
            return;
          }
        }
      }
      const reqSearch = req.url.split('?', 2)[1];
      let redirPath: string;
      const redirSearchParams = new URLSearchParams(reqSearch);
      if (targetSize === 'original') {
        // relative path to this.downloadAsset
        redirPath = 'original';
        redirSearchParams.delete('size');
      } else if (Object.values(AssetMediaSize).includes(targetSize)) {
        // relative path back to this endpoint: the request's own path never becomes the redirect target
        redirPath = 'thumbnail';
        redirSearchParams.set('size', targetSize);
      } else {
        throw new Error('Invalid targetSize: ' + targetSize);
      }
      const finalRedirPath = redirPath + '?' + redirSearchParams.toString();
      return res.redirect(finalRedirPath);
    }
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
    @Param() { id }: UUIDParamDto,
    @Query() { edited }: AssetPlaybackOptionsDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    // `edited=false` is the quick editor's unedited source for the owner (FL-113), so a chosen
    // restoration does not stand in for it; every other request honours the playback choice.
    await sendFile(
      res,
      next,
      async () =>
        edited === false
          ? this.service.playbackVideo(auth, id, false)
          : ((await this.withPlaybackChoice(auth, id, 'video', () =>
              this.service.playbackVideo(auth, id, edited ?? true),
            )) as FileDownloadResponse),
      this.logger,
    );
  }

  // FL-97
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
    @Param() { id }: UUIDParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(res, next, () => this.service.playbackStudioHdrVideo(auth, id), this.logger);
  }

  @Post('bulk-upload-check')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Check bulk upload',
    description: 'Determine which assets have already been uploaded to the server based on their SHA1 checksums.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  @HttpCode(HttpStatus.OK)
  checkBulkUpload(
    @Auth() auth: AuthDto,
    @Body() dto: AssetBulkUploadCheckDto,
  ): Promise<AssetBulkUploadCheckResponseDto> {
    return this.service.bulkUploadCheck(auth, dto);
  }
}
