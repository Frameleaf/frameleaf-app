import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  FoundFileDetailResponseDto,
  FoundFileLeftoverListDto,
  FoundFileLeftoverListResponseDto,
  FoundFileListDto,
  FoundFileListResponseDto,
  FoundFilesArchiveDto,
  FoundFilesDeleteLeftoversDto,
  FoundFilesDeleteLeftoversResponseDto,
  FoundFilesDeleteSpareDto,
  FoundFilesDeleteSpareResponseDto,
  FoundFilesResolveDto,
  FoundFilesResolveResponseDto,
  FoundFilesSummaryResponseDto,
} from 'src/dtos/found-file.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FoundFilesService } from 'src/services/found-files.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDv7ParamDto } from 'src/validation.js';

/** FL-1537: the review of the photos found on the drive that no library listed. */
@ApiTags(ApiTag.Maintenance)
@Controller('admin/found-files')
export class FoundFileAdminController {
  constructor(
    private logger: LoggingRepository,
    private service: FoundFilesService,
  ) {}

  @Get()
  @Endpoint({
    summary: 'Get the found files summary',
    description:
      'How many files found on the drive were put back, added, left as spare copies or wait for a person, what was tidied without asking, and the groups that wait for one decision each.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  getFoundFilesSummary(): Promise<FoundFilesSummaryResponseDto> {
    return this.service.getSummary();
  }

  @Get('files')
  @Endpoint({
    summary: 'List found files',
    description:
      'A page of the found files with one outcome, oldest first. Each says whether the person asking may see its picture: another account’s is never shown.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  getFoundFiles(@Auth() auth: AuthDto, @Query() dto: FoundFileListDto): Promise<FoundFileListResponseDto> {
    return this.service.list(auth, dto);
  }

  @Get('files/:id')
  @Endpoint({
    summary: 'Get one found file',
    description: 'One found file with everything that was done with it, oldest first.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  getFoundFile(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<FoundFileDetailResponseDto> {
    return this.service.get(auth, id);
  }

  @Get('files/:id/file')
  @Endpoint({
    summary: 'Download a found file',
    description:
      'The file itself, to show its picture. Refused for a file that belongs to another account than the person asking.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @FileResponse()
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @OriginalTransfer()
  async downloadFoundFile(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    await sendFile(res, next, () => this.service.getFile(auth, id), this.logger);
  }

  @Post('files/:id/undo')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Undo what was done with a found file',
    description:
      'A file that was put back under a missing photo: the photo points where it did before. A file that was added: the photo leaves the library. The file stays on the drive and is not sorted again.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  undoFoundFile(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<FoundFileDetailResponseDto> {
    return this.service.undo(auth, id);
  }

  @Post('files/:id/sort-again')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Sort a found file that was left alone again',
    description:
      'A file that was left alone after an undo is placed as a file found for the first time would be: back under a photo that is missing, added as a new photo, a spare copy, or waiting for a person. Refused when the file changed since it was read.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  sortFoundFileAgain(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<FoundFileDetailResponseDto> {
    return this.service.sortAgain(auth, id);
  }

  @Post('files/:id/add')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Add a found file that was left alone to the library',
    description:
      'Add one file that was left alone directly to its account’s library as a new photo, skipping matching with missing or damaged photos. Refused when the file changed, is Locked, is already a photo’s file, or has the same contents as a photo in that library.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  addFoundFileToLibrary(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<FoundFileDetailResponseDto> {
    return this.service.addToLibrary(auth, id);
  }

  @Get('wont-open/archive')
  @Header('Cache-Control', 'no-store')
  @Endpoint({
    summary: 'Download the found files that won’t open',
    description:
      'The files that are named like photos but do not open, as they are, in one archive: those of one account, of one folder no account uses, or all of them. Files that belong to another account than the person asking are left out.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @FileResponse('application/zip')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @OriginalTransfer()
  async downloadFoundFilesThatWontOpen(
    @Auth() auth: AuthDto,
    @Query() dto: FoundFilesArchiveDto,
  ): Promise<StreamableFile> {
    return new StreamableFile(await this.service.downloadWontOpen(auth, dto), {
      type: 'application/zip',
      disposition: 'attachment; filename="frameleaf-files-that-wont-open.zip"',
    });
  }

  @Post('resolve')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Decide about a group of found files',
    description:
      'Choose the account the files of a folder no account uses go to, add an account’s files over its storage limit this once, or sort the files held back while putting back was switched off. Works through a batch; call again with `nextCursor` until it is null.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  resolveFoundFiles(@Body() dto: FoundFilesResolveDto): Promise<FoundFilesResolveResponseDto> {
    return this.service.resolve(dto);
  }

  @Post('spare/delete')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Delete spare copies',
    description:
      'Delete second copies of photos that are in a library. Each is deleted only after the photo it copies is read again and opens; a copy that cannot be shown to be spare is kept. Works through a batch; call again with `nextCursor` until it is null.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  deleteSpareFoundFiles(@Body() dto: FoundFilesDeleteSpareDto): Promise<FoundFilesDeleteSpareResponseDto> {
    return this.service.deleteSpares(dto);
  }

  @Get('leftovers')
  @Endpoint({
    summary: 'List leftover XMP files',
    description: 'A page of unmatched XMP files, oldest first. Each says whether the signed-in person may download it.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  getLeftoverFoundFiles(
    @Auth() auth: AuthDto,
    @Query() dto: FoundFileLeftoverListDto,
  ): Promise<FoundFileLeftoverListResponseDto> {
    return this.service.listLeftovers(auth, dto);
  }

  @Get('leftovers/archive')
  @Header('Cache-Control', 'no-store')
  @Endpoint({
    summary: 'Download your leftover XMP files',
    description:
      'The unmatched XMP files from your own folders (and folders no account uses) in one archive. Another account’s files are left out.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @FileResponse('application/zip')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @OriginalTransfer()
  async downloadLeftoverFoundFiles(@Auth() auth: AuthDto): Promise<StreamableFile> {
    return new StreamableFile(await this.service.downloadLeftovers(auth), {
      type: 'application/zip',
      disposition: 'attachment; filename="frameleaf-leftover-xmp-files.zip"',
    });
  }

  @Post('leftovers/delete')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Remove leftover XMP files',
    description:
      'Remove unmatched XMP files from the drive. Each file is rechecked at that moment and kept if a photo of that name has turned up in a library (including Trash and missing) or beside it on the drive. Nothing other than unmatched XMP files is ever removed. Works through a batch; call again with `nextCursor` until it is null.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  deleteLeftoverFoundFiles(@Body() dto: FoundFilesDeleteLeftoversDto): Promise<FoundFilesDeleteLeftoversResponseDto> {
    return this.service.deleteLeftovers(dto);
  }
}
