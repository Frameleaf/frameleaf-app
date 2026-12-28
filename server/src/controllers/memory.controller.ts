import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import {
  MemoryCreateDto,
  MemoryExportCreateDto,
  MemoryExportResponseDto,
  MemoryExportSearchDto,
  MemoryOccasionsStatusDto,
  MemoryResponseDto,
  MemorySearchDto,
  MemoryShowLessDto,
  MemoryShowLessResponseDto,
  MemoryStatisticsResponseDto,
  MemoryStopResponseDto,
  MemoryUpdateDto,
} from 'src/dtos/memory.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { MemoryService } from 'src/services/memory.service.js';
import { asStreamableFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Memories)
@Controller('memories')
export class MemoryController {
  constructor(private readonly memoryService: MemoryService) {}

  // ---------------------------------------------------------------------------
  // Collection, Statistics & Occasions
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Retrieve memories',
    description:
      'Retrieve a list of memories. Memories are sorted descending by creation date by default, although they can also be sorted in ascending order, or randomly.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchMemories(@Auth() auth: AuthDto, @Query() query: MemorySearchDto): Promise<MemoryResponseDto[]> {
    return this.memoryService.search(auth, query);
  }

  @Post()
  @Authenticated({ permission: Permission.MemoryCreate })
  @Endpoint({
    summary: 'Create a memory',
    description:
      'Create a new memory by providing a name, description, and a list of asset IDs to include in the memory.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createMemory(@Auth() auth: AuthDto, @Body() body: MemoryCreateDto): Promise<MemoryResponseDto> {
    return this.memoryService.create(auth, body);
  }

  @Get('statistics')
  @Authenticated({ permission: Permission.MemoryStatistics })
  @Endpoint({
    summary: 'Retrieve memories statistics',
    description: 'Retrieve statistics about memories, such as total count and other relevant metrics.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  memoriesStatistics(@Auth() auth: AuthDto, @Query() query: MemorySearchDto): Promise<MemoryStatisticsResponseDto> {
    return this.memoryService.statistics(auth, query);
  }

  @Get('occasions')
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: "Check whether Mother's Day and Father's Day memories can be made",
    description: 'Say whether the caller has added anyone as a mother or father, which these memories need.',
    history: new HistoryBuilder().added('v3'),
  })
  getMemoryOccasions(@Auth() auth: AuthDto): Promise<MemoryOccasionsStatusDto> {
    return this.memoryService.getOccasionsStatus(auth);
  }

  // ---------------------------------------------------------------------------
  // Show-Less Rules (declared ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Get('show-less')
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Retrieve memories show-less rules',
    description:
      "Retrieve the caller's own rules: people, pets, dates and kinds of memory they asked to see less of. Memories of them are neither generated nor shown.",
    history: new HistoryBuilder().added('v3'),
  })
  getMemoryShowLess(@Auth() auth: AuthDto): Promise<MemoryShowLessResponseDto[]> {
    return this.memoryService.getShowLess(auth);
  }

  @Post('show-less')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Show less of a person, pet, date or kind of memory',
    description:
      "Add a show-less rule for one of the caller's own people or pets, a date written as 'MM-dd', or a memory type, and return every rule.",
    history: new HistoryBuilder().added('v3'),
  })
  addMemoryShowLess(@Auth() auth: AuthDto, @Body() body: MemoryShowLessDto): Promise<MemoryShowLessResponseDto[]> {
    return this.memoryService.addShowLess(auth, body);
  }

  @Delete('show-less')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Remove a memories show-less rule',
    description:
      "Remove one of the caller's show-less rules, so its memories are generated and shown again, and return every rule.",
    history: new HistoryBuilder().added('v3'),
  })
  removeMemoryShowLess(@Auth() auth: AuthDto, @Body() body: MemoryShowLessDto): Promise<MemoryShowLessResponseDto[]> {
    return this.memoryService.removeShowLess(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Private Highlight Exports (declared ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Get('exports')
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Retrieve memory exports',
    description:
      "Retrieve the caller's own private highlight exports, newest first, optionally limited to a single memory. This is the durable job state the Activity page reads.",
    history: new HistoryBuilder().added('v3'),
  })
  getMemoryExports(@Auth() auth: AuthDto, @Query() query: MemoryExportSearchDto): Promise<MemoryExportResponseDto[]> {
    return this.memoryService.getExports(auth, query.memoryId);
  }

  @Get('exports/:id')
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Retrieve a memory export',
    description: "Retrieve the current state of one of the caller's own private highlight exports.",
    history: new HistoryBuilder().added('v3'),
  })
  getMemoryExport(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<MemoryExportResponseDto> {
    return this.memoryService.getExport(auth, params.id);
  }

  @Post('exports/:id/cancel')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Cancel a memory export',
    description:
      'Ask for a running export to stop. A queued export is cancelled immediately; a running one stops at its next asset. Cancelling a finished export returns its final state unchanged.',
    history: new HistoryBuilder().added('v3'),
  })
  cancelMemoryExport(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<MemoryExportResponseDto> {
    return this.memoryService.cancelExport(auth, params.id);
  }

  @Delete('exports/:id')
  @Authenticated({ permission: Permission.MemoryDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a memory export',
    description: 'Cancel the export if it is still running, then delete the run and its archive.',
    history: new HistoryBuilder().added('v3'),
  })
  deleteMemoryExport(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.memoryService.deleteExport(auth, params.id);
  }

  @Post('exports/:id/library')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Save a memory highlight to the library',
    description:
      "Save a finished highlight video of one of the caller's own memories to their library. Until then it is kept with the memory, out of the library, and removed with it.",
    history: new HistoryBuilder().added('v3'),
  })
  saveMemoryExportToLibrary(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<MemoryExportResponseDto> {
    return this.memoryService.saveExportToLibrary(auth, params.id);
  }

  @Get('exports/:id/download')
  @Authenticated({ permission: Permission.MemoryRead })
  @OriginalTransfer()
  @FileResponse()
  @Endpoint({
    summary: 'Download a memory export',
    description:
      "Download the finished archive for one of the caller's own exports. The archive is not reachable by any other route and is deleted when it expires.",
    history: new HistoryBuilder().added('v3'),
  })
  async downloadMemoryExport(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<StreamableFile> {
    const file = await this.memoryService.downloadExport(auth, params.id);
    return asStreamableFile(file);
  }

  // ---------------------------------------------------------------------------
  // Memory Item & Asset Operations
  // ---------------------------------------------------------------------------

  // Requires MemoryUpdate because launching an export enqueues work and writes an archive.
  @Post(':id/exports')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @HttpCode(HttpStatus.CREATED)
  @Endpoint({
    summary: 'Export a memory',
    description:
      "Start a private highlight export of a memory's assets as a durable, cancellable background job. The asset list is snapshotted when the export starts, and a second request while one is already running returns the export in flight.",
    history: new HistoryBuilder().added('v3'),
  })
  createMemoryExport(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: MemoryExportCreateDto,
  ): Promise<MemoryExportResponseDto> {
    return this.memoryService.createExport(auth, params.id, body);
  }

  @Get(':id/stops')
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Retrieve the stops of a memory',
    description:
      "Retrieve the places a trip or another memory went through, in order, each with its position and a photo. They are made from the memory's own items; items without a location are left out.",
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMemoryStops(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<MemoryStopResponseDto[]> {
    return this.memoryService.getStops(auth, id);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Retrieve a memory',
    description: 'Retrieve a specific memory by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getMemory(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<MemoryResponseDto> {
    return this.memoryService.get(auth, params.id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @Endpoint({
    summary: 'Update a memory',
    description: 'Update an existing memory by its ID.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateMemory' }),
  })
  updateMemory(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: MemoryUpdateDto,
  ): Promise<MemoryResponseDto> {
    return this.memoryService.update(auth, params.id, body);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.MemoryUpdate })
  updateMemoryV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: MemoryUpdateDto,
  ): Promise<MemoryResponseDto> {
    return this.memoryService.update(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.MemoryDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a memory',
    description: 'Delete a specific memory by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteMemory(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.memoryService.remove(auth, params.id);
  }

  @Put(':id/assets')
  @Authenticated({ permission: Permission.MemoryAssetCreate })
  @Endpoint({
    summary: 'Add assets to a memory',
    description: 'Add a list of asset IDs to a specific memory.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  addMemoryAssets(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: BulkIdsDto,
  ): Promise<BulkIdResponseDto[]> {
    return this.memoryService.addAssets(auth, params.id, body);
  }

  @Delete(':id/assets')
  @Authenticated({ permission: Permission.MemoryAssetDelete })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Remove assets from a memory',
    description: 'Remove a list of asset IDs from a specific memory.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removeMemoryAssets(
    @Auth() auth: AuthDto,
    @Body() body: BulkIdsDto,
    @Param() params: UUIDParamDto,
  ): Promise<BulkIdResponseDto[]> {
    return this.memoryService.removeAssets(auth, params.id, body);
  }
}
