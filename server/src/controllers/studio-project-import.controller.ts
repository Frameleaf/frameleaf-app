import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Injectable,
  Next,
  Param,
  Patch,
  PayloadTooLargeException,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiHeader, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { BundleUploadRequest } from 'src/controllers/studio-bundle.controller.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StudioBundleUploadInterceptor } from 'src/controllers/studio-bundle.controller.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { StudioProjectInventoryDto } from 'src/dtos/studio-inventory.dto.js';
import {
  StudioImportImageSequenceCreateDto,
  StudioImportPublicationCancelDto,
  StudioImportPublicationCancelParamDto,
  StudioImportPublicationDto,
  StudioImportPublicationPageDto,
  StudioImportPublicationParamDto,
  StudioImportPublicationQueryDto,
  StudioImportPublicationRegisterDto,
  StudioImportResumableCreateDto,
  StudioImportResumableDto,
  StudioImportResumableParamDto,
  StudioProjectFontCreateDto,
  StudioProjectFontDto,
  StudioProjectImportCreateDto,
  StudioProjectImportDto,
  StudioProjectImportParamDto,
} from 'src/dtos/studio-project-import.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StudioBundleService } from 'src/services/studio-bundle.service.js';
import { StudioProjectImportService } from 'src/services/studio-project-import.service.js';
import { sendFile } from 'src/utils/file.js';
import { STUDIO_IMPORT_CHUNK_MAX_BYTES, STUDIO_IMPORT_MAX_BYTES } from 'src/utils/studio-imports.js';
import { UUIDv7ParamDto } from 'src/validation.js';

/** Direct imports share the owner reservation and body timeout used by bundle uploads. */
@Injectable()
export class StudioProjectImportUploadInterceptor extends StudioBundleUploadInterceptor {
  protected override readonly maxBytes = STUDIO_IMPORT_MAX_BYTES;
  protected override readonly importUpload = true;

  constructor(service: StudioBundleService) {
    super(service);
  }
}

/**
 * Files uploaded into a Studio project (FL-103 recordings, FL-105 media import). Owner-only: a
 * project that is not yours answers `404`, exactly like one that does not exist.
 */
@ApiTags(ApiTag.StudioProjects)
@Controller('studio/projects')
export class StudioProjectImportController {
  constructor(
    private service: StudioProjectImportService,
    private logger: LoggingRepository,
  ) {}

  @Post(':id/imports/publications')
  @HttpCode(HttpStatus.CREATED)
  @Authenticated()
  @Endpoint({
    summary: 'Register a Studio import publication',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  registerStudioImportPublication(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Body() body: StudioImportPublicationRegisterDto,
  ): Promise<StudioImportPublicationDto> {
    return this.service.register(auth, id, body);
  }

  @Get(':id/imports/publications')
  @Authenticated()
  @Endpoint({
    summary: 'Discover Studio import publications',
    description: 'Owner-only receipts, at most100 per page; pass nextCursor explicitly to continue.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getStudioImportPublications(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Query() query: StudioImportPublicationQueryDto,
  ): Promise<StudioImportPublicationPageDto> {
    return this.service.discover(auth, id, query);
  }

  @Get(':id/imports/publications/:publicationId')
  @Authenticated()
  @Endpoint({
    summary: 'Read a Studio import publication',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getStudioImportPublication(
    @Auth() auth: AuthDto,
    @Param() { id, publicationId }: StudioImportPublicationParamDto,
  ): Promise<StudioImportPublicationDto> {
    return this.service.getPublication(auth, id, publicationId);
  }

  @Post(':id/imports/:importId/publications/:publicationId/cancel')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Cancel a Studio import publication',
    description: 'A committed import remains published; cleanupPending reports deferred private cleanup.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  cancelStudioImportPublication(
    @Auth() auth: AuthDto,
    @Param() { id, importId, publicationId }: StudioImportPublicationCancelParamDto,
  ): Promise<StudioImportPublicationCancelDto> {
    return this.service.cancel(auth, id, importId, publicationId);
  }

  @Post(':id/imports')
  @HttpCode(HttpStatus.CREATED)
  @Authenticated()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ description: 'A file to import into the project', type: StudioProjectImportCreateDto })
  @UseInterceptors(StudioProjectImportUploadInterceptor)
  @Endpoint({
    summary: 'Import a file into a Studio project',
    description:
      'Keeps a recording, sound, image, short video, SVG or Lottie graphic, caption file (.srt or .vtt) or .cube LUT with the project rather than the library. The type is read from the bytes; an SVG with scripts is refused, external subresources of a graphic are counted, and a caption file or LUT must be well formed throughout. A font is refused here and kept with POST /studio/projects/{id}/fonts. The same id and file again answers the stored import.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  importStudioProjectFile(
    @Auth() auth: AuthDto,
    // Checked by the service, not a pipe, for the same reason as the body below.
    @Param('id') id: string,
    // Checked by the service, not a pipe: a refused request must still remove the file multer wrote.
    @Body() body: { id?: unknown; publicationId?: unknown; processingProvenance?: unknown },
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() request: BundleUploadRequest,
  ): Promise<StudioProjectImportDto> {
    return this.service.upload(
      auth,
      id,
      typeof body?.id === 'string' ? body.id : undefined,
      file,
      request.studioBundleUploadId,
      { publicationId: body?.publicationId, processingProvenance: body?.processingProvenance },
    );
  }

  @Get(':id/imports')
  @Authenticated()
  @Endpoint({
    summary: 'List the files imported into a Studio project',
    description:
      'Every file kept with one of your projects, with its type, size and checksum. Fonts are listed by GET /studio/projects/{id}/fonts.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getStudioProjectImports(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<StudioProjectImportDto[]> {
    return this.service.list(auth, id);
  }

  @Post(':id/fonts')
  @HttpCode(HttpStatus.CREATED)
  @Authenticated()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ description: 'A font to keep with the project', type: StudioProjectFontCreateDto })
  @UseInterceptors(StudioProjectImportUploadInterceptor)
  @Endpoint({
    summary: 'Keep a font with a Studio project',
    description:
      'Keeps a TrueType (.ttf), OpenType (.otf) or WOFF2 font with the project, for its titles. The file must be one font, at most 32 MB, with a well-formed table directory; collections and WOFF 1 are refused. The answer gives the family, weight and style the file names. A title uses it once the graph lists it in metadata.fonts. The same id and file again answers the stored font.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  importStudioProjectFont(
    @Auth() auth: AuthDto,
    // Checked by the service, not a pipe, for the same reason as the body below.
    @Param('id') id: string,
    // Checked by the service, not a pipe: a refused request must still remove the file multer wrote.
    @Body() body: { id?: unknown; publicationId?: unknown },
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() request: BundleUploadRequest,
  ): Promise<StudioProjectFontDto> {
    return this.service.uploadFont(
      auth,
      id,
      typeof body?.id === 'string' ? body.id : undefined,
      file,
      request.studioBundleUploadId,
      { publicationId: body?.publicationId },
    );
  }

  @Get(':id/fonts')
  @Authenticated()
  @Endpoint({
    summary: 'List the fonts kept with a Studio project',
    description:
      'Every font kept with one of your projects, with the family, weight and style read from the file. Its bytes are read like any kept file, through GET /studio/projects/{id}/imports/{importId}/file.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getStudioProjectFonts(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<StudioProjectFontDto[]> {
    return this.service.listFonts(auth, id);
  }

  @Get(':id/inventory')
  @Authenticated()
  @Endpoint({
    summary: 'List what a Studio project keeps and uses',
    description:
      'The files kept with one of your projects, and the fonts, bundled LUTs and models its current revision names, each with its licence and whether this server may run it (GET /studio/resources lists everything it may).',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getStudioProjectInventory(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
  ): Promise<StudioProjectInventoryDto> {
    return this.service.inventory(auth, id);
  }

  @Get(':id/imports/:importId/file')
  @FileResponse()
  @Authenticated()
  @Endpoint({
    summary: 'Read a file imported into a Studio project',
    description: 'The bytes of a file kept with one of your projects, for the editor to play or show.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  async getStudioProjectImportFile(
    @Auth() auth: AuthDto,
    @Param() { id, importId }: StudioProjectImportParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    // A kept file is a picture or a sound, never a document: opened on its own it runs nothing and
    // is never read as another type (an SVG is scanned, and this is the belt to that brace).
    res.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
    res.header('X-Content-Type-Options', 'nosniff');
    await sendFile(res, next, () => this.service.getFile(auth, id, importId), this.logger);
  }

  /* ------------------------------------------------------------------ */
  /* FL-1624: Resumable project-kept media uploads (> 2 GiB)             */
  /* ------------------------------------------------------------------ */

  @Post(':id/imports/resumable')
  @HttpCode(HttpStatus.CREATED)
  @Authenticated()
  @Endpoint({
    summary: 'Start a resumable Studio project import upload',
    description:
      'Creates a resumable upload session for project-kept media up to 64 GiB (above the 2 GiB single-request cap).',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  createStudioImportResumableUpload(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Body() body: StudioImportResumableCreateDto,
  ): Promise<StudioImportResumableDto> {
    return this.service.createResumableUpload(auth, id, body);
  }

  @Get(':id/imports/resumable/:uploadId')
  @Authenticated()
  @Endpoint({
    summary: 'Inspect a resumable Studio project import upload',
    description: 'Returns the exact byte offset durably received so a disconnected client can resume.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getStudioImportResumableUpload(
    @Auth() auth: AuthDto,
    @Param() { id, uploadId }: StudioImportResumableParamDto,
  ): Promise<StudioImportResumableDto> {
    return this.service.getResumableUpload(auth, id, uploadId);
  }

  @Patch(':id/imports/resumable/:uploadId')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @ApiConsumes('application/octet-stream')
  @ApiHeader({ name: 'Upload-Offset', required: true, schema: { type: 'integer', minimum: 0 } })
  @Endpoint({
    summary: 'Append a binary chunk to a resumable Studio project import upload',
    description:
      'Writes a contiguous binary chunk at Upload-Offset (up to 64 MiB per request) and returns the updated byte offset.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  async appendStudioImportResumableChunk(
    @Auth() auth: AuthDto,
    @Param() { id, uploadId }: StudioImportResumableParamDto,
    @Headers('upload-offset') offsetHeader: string | undefined,
    @Req() request: BundleUploadRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StudioImportResumableDto> {
    if (offsetHeader === undefined || !/^\d+$/.test(offsetHeader)) {
      throw new BadRequestException('Upload-Offset header must be a non-negative integer');
    }
    const offset = Number(offsetHeader);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const piece of request) {
      const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece as Uint8Array);
      total += buf.length;
      if (total > STUDIO_IMPORT_CHUNK_MAX_BYTES) {
        throw new PayloadTooLargeException(
          `A resumable upload chunk may be at most ${STUDIO_IMPORT_CHUNK_MAX_BYTES / 1024 / 1024} MiB`,
        );
      }
      chunks.push(buf);
    }
    try {
      const updated = await this.service.appendResumableChunk(auth, id, uploadId, offset, Buffer.concat(chunks));
      res.setHeader('Upload-Offset', String(updated.receivedBytes));
      return updated;
    } catch (error) {
      if (error instanceof ConflictException) {
        const response = error.getResponse() as { expectedOffset?: number };
        if (typeof response?.expectedOffset === 'number') {
          res.setHeader('Upload-Offset', String(response.expectedOffset));
        }
      }
      throw error;
    }
  }

  @Post(':id/imports/resumable/:uploadId/complete')
  @HttpCode(HttpStatus.CREATED)
  @Authenticated()
  @Endpoint({
    summary: 'Complete a resumable Studio project import upload',
    description:
      'Verifies the assembled bytes, sniffs the media type, computes SHA-256 and durably publishes the import into the project.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  completeStudioImportResumableUpload(
    @Auth() auth: AuthDto,
    @Param() { id, uploadId }: StudioImportResumableParamDto,
  ): Promise<StudioProjectImportDto> {
    return this.service.completeResumableUpload(auth, id, uploadId);
  }

  @Delete(':id/imports/resumable/:uploadId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @Endpoint({
    summary: 'Abort a resumable Studio project import upload',
    description: 'Discards an unfinished resumable upload session and removes its staged bytes.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  abortStudioImportResumableUpload(
    @Auth() auth: AuthDto,
    @Param() { id, uploadId }: StudioImportResumableParamDto,
  ): Promise<void> {
    return this.service.abortResumableUpload(auth, id, uploadId);
  }

  @Post(':id/imports/image-sequence')
  @HttpCode(HttpStatus.CREATED)
  @Authenticated()
  @Endpoint({
    summary: 'Assemble numbered DPX, EXR or TIFF frames into one Studio image-sequence clip',
    description:
      'Validates numbered DPX, OpenEXR or TIFF project imports and decodes them at the exact rational frame rate into one project-kept clip for preview and export.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  assembleStudioImageSequence(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Body() body: StudioImportImageSequenceCreateDto,
  ): Promise<StudioProjectImportDto> {
    return this.service.assembleImageSequence(auth, id, body);
  }
}
