import { Body, Controller, Delete, Get, Param, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  WildlifeAssetDto,
  WildlifeAssetUpdateDto,
  WildlifeAssetsPageDto,
  WildlifeAssetsQueryDto,
  WildlifeNameDto,
  WildlifeStatusDto,
  WildlifeSummaryDto,
} from 'src/dtos/wildlife.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { WildlifeService } from 'src/services/wildlife.service.js';
import { UUIDParamDto } from 'src/validation.js';

const history = () => new HistoryBuilder().added('v3.4.0').alpha('v3.4.0');

/** FL-1002: birds and wildlife named in photos, when an administrator has turned it on. */
@ApiTags(ApiTag.Search)
@Controller('wildlife')
export class WildlifeController {
  constructor(private service: WildlifeService) {}

  @Get('status')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get wildlife naming',
    description:
      'Whether birds and wildlife are named, how far the look through the library has got, and how many of your photos have a name.',
    history: history(),
  })
  getWildlifeStatus(@Auth() auth: AuthDto): Promise<WildlifeStatusDto> {
    return this.service.getStatus(auth);
  }

  @Get('summary')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Count wildlife in your photos',
    description: 'Each group (Birds, Mammals…) and each name found among your own photos, with how many photos.',
    history: history(),
  })
  getWildlifeSummary(@Auth() auth: AuthDto): Promise<WildlifeSummaryDto> {
    return this.service.getSummary(auth);
  }

  @Get('names')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List wildlife names',
    description: 'Every bird and animal Frameleaf can name, with its group.',
    history: history(),
  })
  getWildlifeNames(): WildlifeNameDto[] {
    return this.service.getNames();
  }

  @Get('assets')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Find photos by wildlife name',
    description: 'Your own photos with this name or in this group, newest first. Never Locked photos.',
    history: history(),
  })
  getWildlifeAssets(@Auth() auth: AuthDto, @Query() dto: WildlifeAssetsQueryDto): Promise<WildlifeAssetsPageDto> {
    return this.service.getAssets(auth, dto);
  }

  @Get('assets/:id')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get the wildlife name of a photo',
    description: 'The name, where it came from, and whether you can change it.',
    history: history(),
  })
  getAssetWildlife(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WildlifeAssetDto> {
    return this.service.getAsset(auth, id);
  }

  @Get('assets/:id/choices')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Suggest wildlife names for a photo',
    description: 'The closest names for this photo, best first.',
    history: history(),
  })
  getAssetWildlifeChoices(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WildlifeNameDto[]> {
    return this.service.getChoices(auth, id);
  }

  @Put('assets/:id')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Correct the wildlife name of a photo',
    description: 'Choose the right name, or null when it isn’t wildlife; Frameleaf never changes it back.',
    history: history(),
  })
  updateAssetWildlife(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: WildlifeAssetUpdateDto,
  ): Promise<WildlifeAssetDto> {
    return this.service.setAsset(auth, id, dto);
  }

  @Delete('assets/:id')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Undo a wildlife correction',
    description: 'Back to the name Frameleaf found, or none.',
    history: history(),
  })
  resetAssetWildlife(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WildlifeAssetDto> {
    return this.service.resetAsset(auth, id);
  }
}
