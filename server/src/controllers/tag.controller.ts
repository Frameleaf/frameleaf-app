import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import {
  TagBulkAssetsDto,
  TagBulkAssetsResponseDto,
  TagCreateDto,
  TagMergeDto,
  TagResponseDto,
  TagSearchDto,
  TagStatisticsResponseDto,
  TagUpdateDto,
  TagUpsertDto,
} from 'src/dtos/tag.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { TagService } from 'src/services/tag.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Tags)
@Controller('tags')
export class TagController {
  constructor(private readonly tagService: TagService) {}

  // ---------------------------------------------------------------------------
  // Collection, Search, Statistics & Bulk Tagging (ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Post()
  @Authenticated({ permission: Permission.TagCreate })
  @Endpoint({
    summary: 'Create a tag',
    description: 'Create a new tag by providing a name and optional color.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createTag(@Auth() auth: AuthDto, @Body() body: TagCreateDto): Promise<TagResponseDto> {
    return this.tagService.create(auth, body);
  }

  @Get()
  @Authenticated({ permission: Permission.TagRead })
  @Endpoint({
    summary: 'Retrieve tags',
    description: 'Retrieve a list of all tags.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAllTags(@Auth() auth: AuthDto): Promise<TagResponseDto[]> {
    return this.tagService.getAll(auth);
  }

  @Get('search')
  @Authenticated({ permission: Permission.TagRead })
  @Endpoint({
    summary: 'Search tags',
    description:
      'Retrieve the tags whose value contains the text, ignoring case, at most `take` of them: a search-as-you-type picker, instead of the whole list.',
    history: new HistoryBuilder().added('v3'),
  })
  searchTags(@Auth() auth: AuthDto, @Query() query: TagSearchDto): Promise<TagResponseDto[]> {
    return this.tagService.getAll(auth, query);
  }

  @Get('statistics')
  @Authenticated({ permission: Permission.TagRead })
  @Endpoint({
    summary: 'Retrieve tag statistics',
    description:
      'Count the Timeline items that carry each tag: exactly that tag, and that tag or any tag nested under it. Archived, Locked and hidden items are never counted, and tags the session may not see are left out.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getTagStatistics(@Auth() auth: AuthDto): Promise<TagStatisticsResponseDto[]> {
    return this.tagService.getStatistics(auth);
  }

  @Put()
  @Authenticated({ permission: Permission.TagCreate })
  @Endpoint({
    summary: 'Upsert tags',
    description: 'Create or update multiple tags in a single request.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  upsertTags(@Auth() auth: AuthDto, @Body() body: TagUpsertDto): Promise<TagResponseDto[]> {
    return this.tagService.upsert(auth, body);
  }

  @Put('assets')
  @Authenticated({ permission: Permission.TagAsset })
  @Endpoint({
    summary: 'Tag assets',
    description: 'Add multiple tags to multiple assets in a single request.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  bulkTagAssets(@Auth() auth: AuthDto, @Body() body: TagBulkAssetsDto): Promise<TagBulkAssetsResponseDto> {
    return this.tagService.bulkTagAssets(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Individual Tag CRUD, Merge & Asset Associations
  // ---------------------------------------------------------------------------

  @Get(':id')
  @Authenticated({ permission: Permission.TagRead })
  @Endpoint({
    summary: 'Retrieve a tag',
    description: 'Retrieve a specific tag by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getTagById(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<TagResponseDto> {
    return this.tagService.get(auth, params.id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.TagUpdate })
  @Endpoint({
    summary: 'Update a tag',
    description: 'Update an existing tag identified by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2').deprecated('v3', { replacementId: 'updateTag' }),
  })
  updateTag(@Auth() auth: AuthDto, @Param() params: UUIDParamDto, @Body() body: TagUpdateDto): Promise<TagResponseDto> {
    return this.tagService.update(auth, params.id, body);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.TagUpdate })
  updateTagV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: TagUpdateDto,
  ): Promise<TagResponseDto> {
    return this.tagService.update(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.TagDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a tag',
    description: 'Delete a specific tag by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteTag(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.tagService.remove(auth, params.id);
  }

  @Post(':id/merge')
  @Authenticated({ permission: Permission.TagDelete })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Merge a tag into another',
    description:
      'Merge the tag in the path into the target tag and answer the target. Every item the merged tag is on carries the target afterwards, including archived, trashed and Locked items; the tags nested under it move under the target, and one that meets a tag of the same name there is merged into it the same way. The merged tag is then deleted. The target keeps its name, colour and place. A tag cannot be merged into itself or a tag nested under it. An API key also needs the permission to update tags.',
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  mergeTag(@Auth() auth: AuthDto, @Param() params: UUIDParamDto, @Body() body: TagMergeDto): Promise<TagResponseDto> {
    return this.tagService.merge(auth, params.id, body);
  }

  @Put(':id/assets')
  @Authenticated({ permission: Permission.TagAsset })
  @Endpoint({
    summary: 'Tag assets',
    description: 'Add a tag to all the specified assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  tagAssets(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: BulkIdsDto,
  ): Promise<BulkIdResponseDto[]> {
    return this.tagService.addAssets(auth, params.id, body);
  }

  @Delete(':id/assets')
  @Authenticated({ permission: Permission.TagAsset })
  @Endpoint({
    summary: 'Untag assets',
    description: 'Remove a tag from all the specified assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  untagAssets(
    @Auth() auth: AuthDto,
    @Body() body: BulkIdsDto,
    @Param() params: UUIDParamDto,
  ): Promise<BulkIdResponseDto[]> {
    return this.tagService.removeAssets(auth, params.id, body);
  }
}
