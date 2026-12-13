import {
  Body,
  type CallHandler,
  ConflictException,
  Controller,
  Delete,
  type ExecutionContext,
  ForbiddenException,
  Get,
  Head,
  HttpCode,
  HttpException,
  Injectable,
  type NestInterceptor,
  Options,
  Param,
  ParseFilePipe,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiHeader, ApiResponse, ApiTags } from '@nestjs/swagger';
import { type Observable } from 'rxjs';
import { z } from 'zod';
import type { Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AssetUploadResource } from 'src/repositories/asset-upload-resource.repository.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AssetUploadDirectDescriptionDto,
  AssetUploadPartsDto,
  AssetUploadResultDto,
  LivePhotoUploadCommitDto,
  LivePhotoUploadResultDto,
} from 'src/dtos/asset-upload-resource.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, type AuthRequest, Authenticated } from 'src/middleware/auth.guard.js';
import { AssetUploadDirectService } from 'src/services/asset-upload-direct.service.js';
import { AssetUploadResourceService } from 'src/services/asset-upload-resource.service.js';
import { MAX_UNADJUSTED_ORIGINAL_BYTES, companionUploadStorage } from 'src/utils/asset-companion.js';
import { assetUploadRequestHeaders, writeAssetUploadHeaders } from 'src/utils/asset-upload-response.js';
import { atRequestBase } from 'src/utils/base-path.js';
import { writeInformation } from 'src/utils/response.js';
import { MAX_XMP_BYTES } from 'src/utils/xmp-sidecar.js';
import { UUIDParamDto } from 'src/validation.js';

/** FL-1036: the upload is checked before Multer takes the body, which goes to a scratch file in its folder. */
@Injectable()
export class AssetCompanionUploadInterceptor implements NestInterceptor {
  constructor(private service: AssetUploadResourceService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    if (!request.user) throw new ForbiddenException();
    const { id } = request.params;
    // the parameter pipe, which runs after this, answers a malformed id
    if (!z.uuid().safeParse(id).success) return next.handle();
    const folder = await this.service.companionFolder(
      request.user,
      id as string,
      Number(request.headers['content-length'] ?? 0),
    );
    const interceptor = new (FileFieldsInterceptor(
      [
        { name: 'adjustmentData', maxCount: 1 },
        { name: 'unadjustedOriginal', maxCount: 1 },
      ],
      { storage: companionUploadStorage(folder), limits: { files: 2, fileSize: MAX_UNADJUSTED_ORIGINAL_BYTES } },
    ))();
    try {
      return await interceptor.intercept(context, next);
    } catch (error) {
      if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
        throw new HttpException('Insufficient upload storage', 507);
      }
      throw error;
    }
  }
}

@ApiTags(ApiTag.Assets)
@Controller('assets/uploads')
export class AssetUploadResourceController {
  constructor(
    private service: AssetUploadResourceService,
    private direct: AssetUploadDirectService,
  ) {}

  @Post(':id/direct')
  @HttpCode(200)
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiResponse({ status: 200, type: AssetUploadDirectDescriptionDto })
  @ApiResponse({ status: 429, description: 'Direct peer capacity unavailable' })
  @ApiResponse({ status: 503, description: 'Direct negotiation unavailable; native HTTPS resume is retained' })
  @Endpoint({
    summary: 'Negotiate a resource-scoped direct upload data channel',
    description:
      'Version 1 complete data-only offer/answer; native upload ownership, durable offsets and receipts remain authoritative.',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async negotiateAssetUploadDirect(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetUploadDirectDescriptionDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'private, no-store');
    return this.direct.negotiate(
      auth,
      id,
      dto,
      req.headers,
      Object.fromEntries(
        Object.entries(req.query).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      ),
    );
  }

  @Options()
  @ApiResponse({ status: 204, description: 'Resumable upload limits' })
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Get resumable asset upload limits',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async getAssetUploadResourceLimits(@Res() res: Response) {
    writeAssetUploadHeaders(res, undefined, await this.service.limits());
    res.status(204).end();
  }

  @Post()
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiConsumes('image/*', 'video/*', 'audio/*')
  @ApiHeader({ name: 'Upload-Draft-Interop-Version', required: true, schema: { type: 'string', enum: ['9'] } })
  @ApiHeader({ name: 'Upload-Complete', required: true, schema: { type: 'string', enum: ['?0', '?1'] } })
  @ApiHeader({
    name: 'Upload-Length',
    required: false,
    schema: { type: 'integer', minimum: 1 },
  })
  @ApiHeader({
    name: 'Repr-Digest',
    required: true,
    description: 'RFC 9530 single sha-256=:base64: digest of the entire file, required before any publication',
  })
  @ApiHeader({
    name: 'Asset-Metadata',
    required: true,
    description:
      'Canonical base64url UTF-8 JSON: filename, fileCreatedAt, fileModifiedAt; optional duration (integer milliseconds), isFavorite (JSON boolean; the strings "true" and "false" are also accepted), visibility, metadata array and publication: live-photo to defer publication until atomic pair commit. No sidecar or pre-existing asset references.',
  })
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({
    status: 104,
    description: 'Committed private upload resource exists; Location identifies resumable state',
  })
  @ApiResponse({ status: 201, description: 'Private upload resource created, incomplete bytes are never an asset' })
  @ApiResponse({ status: 202, description: 'Complete bytes verified; ingestion remains pending' })
  @ApiResponse({ status: 200, type: AssetUploadResultDto })
  @Endpoint({
    summary: 'Create resumable asset upload',
    description:
      'IETF resumable upload draft 12 / interop 9 prerequisite. Single resources publish by default; explicitly declared Live Photo resources stay private until pair commit.',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async createAssetUploadResource(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response) {
    writeAssetUploadHeaders(res);
    const outcome = await this.service.create(auth, assetUploadRequestHeaders(req), req, (row) => {
      writeAssetUploadHeaders(res, row);
      // Server-built, never derived from the request URL, so Location cannot point off-origin.
      const location = atRequestBase(req, `/api/assets/uploads/${row.id}`);
      res.setHeader('Location', location);
      writeInformation(res, 104, {
        Location: location,
        'Upload-Draft-Interop-Version': '9',
        'Upload-Complete': '?0',
        'Upload-Limit': String(res.getHeader('Upload-Limit')),
      });
    });
    if (!res.destroyed) {
      this.respond(res, outcome, true);
    }
  }

  @Put(':id/sidecar')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(204)
  @UseInterceptors(FileInterceptor('sidecarData', { limits: { files: 1, fileSize: MAX_XMP_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['sidecarData'],
      properties: { sidecarData: { type: 'string', format: 'binary' } },
    },
  })
  @Endpoint({ summary: 'Attach XMP to a resumable photo upload', history: new HistoryBuilder().added('v3') })
  async attachAssetUploadSidecar(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @UploadedFile(new ParseFilePipe()) file: Express.Multer.File,
  ): Promise<void> {
    await this.service.attachUploadSidecar(auth, id, file.buffer);
  }

  @Put(':id/companions')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(204)
  @UseInterceptors(AssetCompanionUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        adjustmentData: { type: 'string', format: 'binary', description: 'Photos adjustment data (AAE), at most 1 MB' },
        unadjustedOriginal: {
          type: 'string',
          format: 'binary',
          description: 'The unedited original, when the photo uploaded is the rendered edit',
        },
      },
    },
  })
  @Endpoint({
    summary: 'Attach iPhone edit companions to a resumable photo upload',
    description: 'Sent before the photo parts, like the XMP sidecar. Kept for the owner only.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  async attachAssetUploadCompanions(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @UploadedFiles() files: { adjustmentData?: Express.Multer.File[]; unadjustedOriginal?: Express.Multer.File[] } = {},
  ): Promise<void> {
    await this.service.attachUploadCompanions(auth, id, {
      'ios-adjustment': files.adjustmentData?.[0],
      'ios-unadjusted': files.unadjustedOriginal?.[0],
    });
  }

  private respond(
    res: Response,
    outcome: { resource: AssetUploadResource; result?: AssetUploadResultDto },
    created = false,
  ) {
    writeAssetUploadHeaders(res, outcome.resource);
    if (outcome.result) {
      res.status(200).json(outcome.result);
    } else {
      res.status(outcome.resource.state === 'published' ? 202 : created ? 201 : 204).end();
    }
  }

  @Post('live-photo/commit')
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiResponse({ status: 200, type: LivePhotoUploadResultDto })
  @ApiResponse({ status: 202, description: 'Both assets committed atomically; required ingestion remains pending' })
  @ApiResponse({ status: 409, description: 'Incompatible pair, existing unrelated duplicate, or concurrent request' })
  @Endpoint({
    summary: 'Commit two verified Live Photo upload resources atomically',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async commitLivePhotoUpload(@Auth() auth: AuthDto, @Body() dto: LivePhotoUploadCommitDto, @Res() res: Response) {
    writeAssetUploadHeaders(res);
    const result = await this.service.commitLivePhoto(auth, dto);
    if (result) {
      res.status(200).json(result);
    } else {
      res.status(202).end();
    }
  }

  @Head(':id')
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiResponse({
    status: 204,
    description: 'Durable acknowledged offset; completion only after final processing',
    headers: {
      'Upload-Offset': { schema: { type: 'integer', minimum: 0 } },
      'Upload-Complete': { schema: { type: 'string', enum: ['?0', '?1'] } },
    },
  })
  @Endpoint({ summary: 'Get durable upload offset', history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0') })
  async getAssetUploadResourceOffset(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto, @Res() res: Response) {
    writeAssetUploadHeaders(res);
    writeAssetUploadHeaders(res, await this.service.head(auth, id));
    res.status(204).end();
  }

  @Patch(':id')
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiConsumes('application/partial-upload')
  @ApiHeader({ name: 'Upload-Draft-Interop-Version', required: true, schema: { type: 'string', enum: ['9'] } })
  @ApiHeader({ name: 'Upload-Offset', required: true, schema: { type: 'integer', minimum: 0 } })
  @ApiHeader({ name: 'Upload-Complete', required: true, schema: { type: 'string', enum: ['?0', '?1'] } })
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 200, type: AssetUploadResultDto })
  @ApiResponse({
    status: 204,
    description: 'Immutable append durably acknowledged',
    headers: {
      'Upload-Offset': { schema: { type: 'integer', minimum: 0 } },
      'Upload-Complete': { schema: { type: 'string', enum: ['?0', '?1'] } },
    },
  })
  @ApiResponse({
    status: 202,
    description: 'Same upload is pending final ingestion; retry empty completion at the durable offset',
  })
  @ApiResponse({ status: 409, description: 'Offset or state conflict; HEAD returns the durable acknowledged offset' })
  @Endpoint({ summary: 'Append immutable upload bytes', history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0') })
  async appendAssetUploadResource(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    writeAssetUploadHeaders(res);
    try {
      const outcome = await this.service.append(auth, id, assetUploadRequestHeaders(req), req);
      if (!res.destroyed) {
        this.respond(res, outcome);
      }
    } catch (error) {
      if (error instanceof ConflictException) {
        const detail = error.getResponse();
        if (typeof detail === 'object' && 'expectedOffset' in detail && typeof detail.expectedOffset === 'number') {
          res.setHeader('Upload-Offset', detail.expectedOffset);
          res.setHeader('Upload-Complete', '?0');
        }
      }
      throw error;
    }
  }

  @Put(':id/parts')
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiConsumes('application/octet-stream')
  @ApiHeader({ name: 'Upload-Offset', required: true, schema: { type: 'integer', minimum: 0 } })
  @ApiHeader({ name: 'Content-Length', required: true, schema: { type: 'integer', minimum: 1 } })
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 200, type: AssetUploadResultDto })
  @ApiResponse({
    status: 204,
    description: 'Part durably received; Upload-Offset is the contiguous prefix received so far',
    headers: { 'Upload-Offset': { schema: { type: 'integer', minimum: 0 } } },
  })
  @ApiResponse({ status: 202, description: 'File complete; ingestion pending, GET :id/result reports it' })
  @ApiResponse({ status: 409, description: 'Part overlaps a different received part, or the upload is closed' })
  @ApiResponse({ status: 429, description: 'Too many parts of this upload in flight' })
  @Endpoint({
    summary: 'Upload one part of a parallel upload',
    description:
      'Sends Content-Length bytes at Upload-Offset. Parts may arrive in any order and in parallel (Upload-Parts: max-parallel=N on OPTIONS). The upload must declare Upload-Length when created. A part is all or nothing; a repeated identical part is accepted. The part that completes the file returns the result like the final PATCH.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  async putAssetUploadPart(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    writeAssetUploadHeaders(res);
    const outcome = await this.service.putPart(auth, id, assetUploadRequestHeaders(req), req);
    if (!res.destroyed) {
      this.respond(res, outcome);
    }
  }

  @Get(':id/parts')
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiResponse({ status: 200, type: AssetUploadPartsDto })
  @Endpoint({
    summary: 'List the received parts of an upload',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  async getAssetUploadParts(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto, @Res() res: Response) {
    writeAssetUploadHeaders(res);
    const { resource, parts } = await this.service.parts(auth, id);
    writeAssetUploadHeaders(res, resource);
    const body: AssetUploadPartsDto = {
      offset: Number(resource.offset),
      // A pre-FL-1268 PATCH could store Upload-Length 0 on an upload that never completes; report it as undeclared.
      size: Number(resource.expectedSize ?? 0) || null,
      parts,
    };
    res.status(200).json(body);
  }

  @Get(':id/result')
  @Authenticated({ permission: Permission.AssetUpload })
  @ApiResponse({ status: 200, type: AssetUploadResultDto })
  @ApiResponse({ status: 202, description: 'Ingestion pending; retry this same resource' })
  @Endpoint({
    summary: 'Recover a completed upload result',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  async getAssetUploadResourceResult(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto, @Res() res: Response) {
    writeAssetUploadHeaders(res);
    const outcome = await this.service.result(auth, id);
    writeAssetUploadHeaders(res, outcome.resource);
    if (outcome.result) {
      res.status(200).json(outcome.result);
    } else {
      res.status(202).end();
    }
  }

  @Delete(':id')
  @ApiResponse({ status: 204, description: 'Upload cancelled' })
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({ summary: 'Cancel an unpublished upload', history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0') })
  async cancelAssetUploadResource(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto, @Res() res: Response) {
    writeAssetUploadHeaders(res);
    await this.service.cancel(auth, id);
    res.status(204).end();
  }
}
