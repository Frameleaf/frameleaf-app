import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { StackCreateDto, StackResponseDto, StackSearchDto, StackUpdateDto } from 'src/dtos/stack.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { StackService } from 'src/services/stack.service.js';
import { UUIDAssetIDParamDto, UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Stacks)
@Controller('stacks')
export class StackController {
  constructor(private readonly stackService: StackService) {}

  // ---------------------------------------------------------------------------
  // Collection, Auto-Stacking & Bulk Operations
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.StackRead })
  @Endpoint({
    summary: 'Retrieve stacks',
    description: 'Retrieve a list of stacks.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchStacks(@Auth() auth: AuthDto, @Query() query: StackSearchDto): Promise<StackResponseDto[]> {
    return this.stackService.search(auth, query);
  }

  @Post()
  @Authenticated({ permission: Permission.StackCreate })
  @Endpoint({
    summary: 'Create a stack',
    description:
      'Create a new stack by providing a name and a list of asset IDs to include in the stack. If any of the provided asset IDs are primary assets of an existing stack, the existing stack will be merged into the newly created stack.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createStack(@Auth() auth: AuthDto, @Body() body: StackCreateDto): Promise<StackResponseDto> {
    return this.stackService.create(auth, body);
  }

  @Post('auto-stack/run')
  @Authenticated({ permission: Permission.StackCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Run automatic stacking',
    description:
      'Queue automatic stacking for the signed-in account using its current automatic stacking preferences (bursts, quick retakes, RAW+JPEG pairs, and filename suffixes).',
    history: new HistoryBuilder().added('v3'),
  })
  runAutoStack(@Auth() auth: AuthDto): Promise<void> {
    return this.stackService.runAutoStack(auth);
  }

  @Delete()
  @Authenticated({ permission: Permission.StackDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete stacks',
    description: 'Delete multiple stacks by providing a list of stack IDs.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteStacks(@Auth() auth: AuthDto, @Body() body: BulkIdsDto): Promise<void> {
    return this.stackService.deleteAll(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Individual Stack & Member Operations
  // ---------------------------------------------------------------------------

  @Get(':id')
  @Authenticated({ permission: Permission.StackRead })
  @Endpoint({
    summary: 'Retrieve a stack',
    description: 'Retrieve a specific stack by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getStack(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<StackResponseDto> {
    return this.stackService.get(auth, params.id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.StackUpdate })
  @Endpoint({
    summary: 'Update a stack',
    description: 'Update an existing stack by its ID.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateStack' }),
  })
  updateStack(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: StackUpdateDto,
  ): Promise<StackResponseDto> {
    return this.stackService.update(auth, params.id, body);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.StackUpdate })
  updateStackV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: StackUpdateDto,
  ): Promise<StackResponseDto> {
    return this.stackService.update(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.StackDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a stack',
    description: 'Delete a specific stack by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteStack(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.stackService.delete(auth, params.id);
  }

  @Delete(':id/assets/:assetId')
  @Authenticated({ permission: Permission.StackUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove an asset from a stack',
    description: 'Remove a specific asset from a stack by providing the stack ID and asset ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removeAssetFromStack(@Auth() auth: AuthDto, @Param() params: UUIDAssetIDParamDto): Promise<void> {
    return this.stackService.removeAsset(auth, params);
  }
}
