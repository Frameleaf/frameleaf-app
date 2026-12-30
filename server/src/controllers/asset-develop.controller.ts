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
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AssetDevelopArtifactResponseDto,
  AssetDevelopFileQueryDto,
  AssetDevelopFillGenerateDto,
  AssetDevelopPreviewDto,
  AssetDevelopResponseDto,
  AssetDevelopRevertDto,
  AssetDevelopRevisionParamDto,
  AssetDevelopRevisionResponseDto,
  AssetDevelopSaveDto,
  AssetDevelopSemanticMaskDto,
  AssetGenerativeEditCreateDto,
  AssetGenerativeEditEstimateDto,
  AssetGenerativeEditListResponseDto,
  AssetGenerativeEditParamDto,
  AssetGenerativeEditResponseDto,
  AssetGenerativeSubjectDto,
} from 'src/dtos/asset-develop.dto.js';
import { CloudMlJobEstimateResponseDto } from 'src/dtos/cloud-ml-job.dto.js';
import { ApiTag, Permission, RouteKey } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetDevelopService } from 'src/services/asset-develop.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

const history = () => new HistoryBuilder().added('v3.2.0').alpha('v3.2.0');

/**
 * Still-image develop recipes (FL-113). Every route re-checks asset access through the existing
 * edit permissions; the original file is never modified by any of them.
 */
@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class AssetDevelopController {
  constructor(
    private service: AssetDevelopService,
    private logger: LoggingRepository,
  ) {}

  @Get(':id/develop')
  @Authenticated({ permission: Permission.AssetEditGet })
  @Endpoint({
    summary: 'List develop versions of an asset',
    description:
      'Every saved still-image edit recipe for the asset, newest first, with its render state and which one is current.',
    history: history(),
  })
  getAssetDevelop(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetDevelopResponseDto> {
    return this.service.get(auth, id);
  }

  @Put(':id/develop')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @ApiResponse({
    status: 409,
    description:
      'expectedCurrentRevisionId no longer matches; nothing was saved. Body: { code: "develop_current_revision_changed", currentRevisionId: string | null, message, error, statusCode }',
  })
  @Endpoint({
    summary: 'Save a develop recipe as a new version',
    description:
      'Stores the recipe as the next revision of the asset and, by default, queues the edited master render. The original file is never changed.',
    history: history(),
  })
  saveAssetDevelop(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetDevelopSaveDto,
  ): Promise<AssetDevelopRevisionResponseDto> {
    return this.service.save(auth, id, dto);
  }

  @Post(':id/develop/preview')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
    headers: {
      'X-Frameleaf-HDR-Histogram': {
        description:
          'Optional version 1 JSON histogram from linear HDR preview pixels, in stops relative to 203-nit reference white; see native API contract.',
        schema: { type: 'string' },
      },
    },
  })
  @Authenticated({ permission: Permission.AssetEditGet })
  @Endpoint({
    summary: 'Render a develop preview',
    description: 'Renders the recipe from the original at preview size and returns the image; nothing is stored.',
    history: history(),
  })
  async previewAssetDevelop(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetDevelopPreviewDto,
    @Res() res: Response,
  ) {
    const controller = new AbortController();
    const abandon = () => controller.abort();
    res.once('close', abandon);
    if (res.destroyed) abandon();
    try {
      const { buffer, contentType, histogram } = await this.service.preview(auth, id, dto, controller.signal);
      if (!res.destroyed) {
        res.set({
          'Content-Type': contentType,
          'Cache-Control': 'private, no-store',
          'Content-Length': String(buffer.length),
          ...(histogram && {
            'X-Frameleaf-HDR-Histogram': JSON.stringify(histogram),
            'Access-Control-Expose-Headers': 'X-Frameleaf-HDR-Histogram',
          }),
        });
        res.end(buffer);
      }
    } finally {
      res.removeListener('close', abandon);
    }
  }

  @Post(':id/develop/masks/propose')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Suggest a subject or sky mask locally',
    description:
      'Runs on the instance-local ML worker and stores the proposal as a mask artifact of this photo. Without `coordinates` (or with `sensor-active`) the original must be a RAW and the mask covers its unrotated sensor canvas, for version 2 recipes. With `coordinates: "original"` any still works and the mask covers the whole original (EXIF orientation applied); reference it as the `artifact` of a version 1 `subject`, `sky` or `background` mask.',
    history: history(),
  })
  async proposeAssetDevelopMask(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetDevelopSemanticMaskDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AssetDevelopArtifactResponseDto> {
    const controller = new AbortController();
    const abandon = () => controller.abort();
    res.once('close', abandon);
    if (res.destroyed) abandon();
    try {
      return await this.service.proposeSemanticMask(auth, id, dto, controller.signal);
    } finally {
      res.removeListener('close', abandon);
    }
  }

  @Post(':id/develop/fills/generate')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Generate a Clean Up Remove fill',
    description:
      "Fills the area (`region` or `strokes`, in original-image fractions, as the Remove operation will carry it) on the instance-local ML worker and stores the result as a fill artifact covering the area's bounding box. Reference its `id` as the Remove operation's `fill`. Answers 503 with code `develop_inpaint_unavailable` while the worker has no inpainting model.",
    history: history(),
  })
  async generateAssetDevelopFill(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetDevelopFillGenerateDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AssetDevelopArtifactResponseDto> {
    const controller = new AbortController();
    const abandon = () => controller.abort();
    res.once('close', abandon);
    if (res.destroyed) abandon();
    try {
      return await this.service.generateFill(auth, id, dto, controller.signal);
    } finally {
      res.removeListener('close', abandon);
    }
  }

  @Post(':id/develop/generative')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Make a generative edit',
    description:
      "Asks for a generative edit of a photo the person owns (instruct, extend, relight, sky or transfer). The result becomes a new develop version beside the original, made on this server's ML worker when its render runs; follow it through `revision` or the version list. The original never changes.",
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  createAssetGenerativeEdit(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetGenerativeEditCreateDto,
  ): Promise<AssetGenerativeEditResponseDto> {
    return this.service.createGenerativeEdit(auth, id, dto);
  }

  @Post(':id/develop/generative/estimate')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Estimate a generative edit on Frameleaf Cloud',
    description:
      'FL-906: what a generative edit would cost on Frameleaf Cloud, when this server cannot make it. The photo, its mask, reference and words are prepared on this server without metadata and Frameleaf Cloud seals an estimate for exactly them; nothing is sent and no version is made. Confirm it with `POST /cloud/ml/jobs` (its `restorationId` is the new version). Refused with 409 `generative-local-available` while this server can make the edit itself.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  estimateAssetGenerativeEdit(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetGenerativeEditEstimateDto,
  ): Promise<CloudMlJobEstimateResponseDto> {
    return this.service.estimateGenerativeEdit(auth, id, dto);
  }

  @Post(':id/develop/generative/subject')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Cut out a subject to bring in',
    description:
      'FL-945: the person or thing tapped on another photo, for a Move in edit of this one. The cut-out is made on this server (or a computer at home), never on Frameleaf Cloud, and stored as a mask artifact of this photo covering the other one; name it as `referenceMaskArtifactId`. The other photo must be one the person can see and not Locked.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  async cutAssetGenerativeSubject(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetGenerativeSubjectDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AssetDevelopArtifactResponseDto> {
    // a request that is gone stops the cut-out, so no mask is stored for it
    const controller = new AbortController();
    const abandon = () => controller.abort();
    res.once('close', abandon);
    if (res.destroyed) abandon();
    try {
      return await this.service.cutGenerativeSubject(auth, id, dto, controller.signal);
    } finally {
      res.removeListener('close', abandon);
    }
  }

  @Get(':id/develop/generative')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'List generative edits',
    description:
      'Where a generative edit of this photo can run now (`generativeDestinations`), and the edits asked for so far, newest first.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAssetGenerativeEdits(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
  ): Promise<AssetGenerativeEditListResponseDto> {
    return this.service.listGenerativeEdits(auth, id);
  }

  @Get(':id/develop/generative/:editId')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Get a generative edit',
    description: 'What was asked, what made it and the state of its version.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAssetGenerativeEdit(
    @Auth() auth: AuthDto,
    @Param() { id, editId }: AssetGenerativeEditParamDto,
  ): Promise<AssetGenerativeEditResponseDto> {
    return this.service.getGenerativeEdit(auth, id, editId);
  }

  @Delete(':id/develop/generative/:editId')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Discard a generative edit',
    description:
      'FL-945: removes a generative try for good, its version and what it asked for, when it is not the working version and nothing is still making it (409 `generative-try-in-use` otherwise). The original is never touched.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  deleteAssetGenerativeEdit(
    @Auth() auth: AuthDto,
    @Param() { id, editId }: AssetGenerativeEditParamDto,
  ): Promise<void> {
    return this.service.deleteGenerativeEdit(auth, id, editId);
  }

  @Post(':id/develop/generative/:editId/cancel')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Cancel a generative edit',
    description: 'Stops a generative edit that has not finished; the photo keeps the version it shows.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  cancelAssetGenerativeEdit(
    @Auth() auth: AuthDto,
    @Param() { id, editId }: AssetGenerativeEditParamDto,
  ): Promise<AssetGenerativeEditResponseDto> {
    return this.service.cancelGenerativeEdit(auth, id, editId);
  }

  @Post(':id/develop/revert')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Revert to the original or an earlier develop version',
    description:
      'Makes the named rendered version current, or the original when no version is named. History and files are kept.',
    history: history(),
  })
  revertAssetDevelop(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetDevelopRevertDto,
  ): Promise<AssetDevelopResponseDto> {
    return this.service.revert(auth, id, dto);
  }

  @Post(':id/develop/revisions/:revisionId/render')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Render a develop version',
    description: 'Queues (or re-queues after a failure or cancellation) the edited master render of a saved version.',
    history: history(),
  })
  renderAssetDevelopRevision(
    @Auth() auth: AuthDto,
    @Param() { id, revisionId }: AssetDevelopRevisionParamDto,
  ): Promise<AssetDevelopRevisionResponseDto> {
    return this.service.render(auth, id, revisionId);
  }

  @Delete(':id/develop/revisions/:revisionId/render')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Cancel a develop render',
    description:
      'Stops a queued or running render of the version. Files already rendered for other versions are untouched.',
    history: history(),
  })
  cancelAssetDevelopRender(
    @Auth() auth: AuthDto,
    @Param() { id, revisionId }: AssetDevelopRevisionParamDto,
  ): Promise<AssetDevelopRevisionResponseDto> {
    return this.service.cancel(auth, id, revisionId);
  }

  @Get(':id/develop/revisions/:revisionId/file')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetEditGet })
  // FL-161: can stream the edited full-resolution master
  @OriginalTransfer()
  @Endpoint({
    summary: 'View a rendered develop file',
    description: 'Streams the edited master or the preview rendered for the version.',
    history: history(),
  })
  async viewAssetDevelopFile(
    @Auth() auth: AuthDto,
    @Param() { id, revisionId }: AssetDevelopRevisionParamDto,
    @Query() { kind, dynamicRange, format, addContentCredentials }: AssetDevelopFileQueryDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    const controller = new AbortController();
    const abandon = () => controller.abort();
    res.once('close', abandon);
    if (res.destroyed) abandon();
    try {
      // Resolve admission/format errors before sendFile's filesystem-only 404 handling.
      const file = await this.service.getFile(
        auth,
        id,
        revisionId,
        kind,
        dynamicRange,
        format,
        controller.signal,
        addContentCredentials,
      );
      await sendFile(res, next, () => file, this.logger);
    } finally {
      res.removeListener('close', abandon);
    }
  }
}
