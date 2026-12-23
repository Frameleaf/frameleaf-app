import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  ICloudAuthDto,
  ICloudBridgeStatsResponseDto,
  ICloudConnectionCreateDto,
  ICloudConnectionResponseDto,
  ICloudConnectionUpdateDto,
  ICloudConnectionsResponseDto,
  ICloudControlDto,
  ICloudIdentityReuseAuthorityDto,
  ICloudIdentityReuseAuthorityStatusDto,
  ICloudInventoryResponseDto,
  ICloudQueueItemActionResponseDto,
  ICloudQueueItemParamsDto,
  ICloudQueueItemsQueryDto,
  ICloudQueueItemsResponseDto,
  ICloudReviewAcceptDto,
  ICloudReviewAcceptResponseDto,
  ICloudReviewPageResponseDto,
  ICloudReviewQueryDto,
  ICloudSyncActivityResponseDto,
} from 'src/dtos/icloud-sync.dto.js';
import { Auth, Authenticated, GetLoginDetails } from 'src/middleware/auth.guard.js';
import { ICloudSyncService } from 'src/services/icloud-sync.service.js';
import { passkeyDetails } from 'src/utils/passkey.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags('ICloud Sync')
@Controller('icloud-sync/connections')
export class ICloudSyncController {
  constructor(private service: ICloudSyncService) {}

  @Patch(':id/identity-reuse-authority')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  updateICloudIdentityReuseAuthority(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ICloudIdentityReuseAuthorityDto,
  ): Promise<ICloudIdentityReuseAuthorityStatusDto> {
    return this.service.setIdentityReuseAuthority(auth, id, dto);
  }

  @Get()
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  listICloudConnections(@Auth() auth: AuthDto): Promise<ICloudConnectionsResponseDto> {
    return this.service.list(auth);
  }

  @Get('activity')
  @Authenticated({ admin: true })
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  getICloudSyncActivity(): Promise<ICloudSyncActivityResponseDto> {
    return this.service.activity();
  }

  @Get('stats')
  @Authenticated({ admin: true })
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  getICloudBridgeStats(): Promise<ICloudBridgeStatsResponseDto> {
    return this.service.bridgeStats();
  }

  @Post()
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  createICloudConnection(
    @Auth() auth: AuthDto,
    @Body() dto: ICloudConnectionCreateDto,
  ): Promise<ICloudConnectionResponseDto> {
    return this.service.create(auth, dto);
  }

  @Patch(':id')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  updateICloudConnection(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ICloudConnectionUpdateDto,
  ): Promise<ICloudConnectionResponseDto> {
    return this.service.update(auth, id, dto);
  }

  @Post(':id/auth')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  authenticateICloudConnection(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ICloudAuthDto,
    @GetLoginDetails() details: LoginDetails,
    @Req() request: Request,
  ): Promise<ICloudConnectionResponseDto> {
    // FL-2371: https through the edge worker (the secure home address, remote access) counts, as for passkeys
    return this.service.authenticate(auth, id, dto, passkeyDetails(request, details).isSecure);
  }

  @Post(':id/control')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  controlICloudConnection(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ICloudControlDto,
  ): Promise<ICloudConnectionResponseDto> {
    return this.service.control(auth, id, dto);
  }

  @Get(':id/inventory')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  getICloudInventory(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<ICloudInventoryResponseDto> {
    return this.service.inventory(auth, id);
  }

  @Get(':id/items')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  listICloudQueueItems(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: ICloudQueueItemsQueryDto,
  ): Promise<ICloudQueueItemsResponseDto> {
    return this.service.queueItems(auth, id, dto);
  }

  @Post(':id/items/:itemId/retry')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  retryICloudQueueItem(
    @Auth() auth: AuthDto,
    @Param() { id, itemId }: ICloudQueueItemParamsDto,
  ): Promise<ICloudQueueItemActionResponseDto> {
    return this.service.retryQueueItem(auth, id, itemId);
  }

  @Post(':id/items/:itemId/skip')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  skipICloudQueueItem(
    @Auth() auth: AuthDto,
    @Param() { id, itemId }: ICloudQueueItemParamsDto,
  ): Promise<ICloudQueueItemActionResponseDto> {
    return this.service.skipQueueItem(auth, id, itemId);
  }

  @Get(':id/review')
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  getICloudReview(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: ICloudReviewQueryDto,
  ): Promise<ICloudReviewPageResponseDto> {
    return this.service.reviewPage(auth, id, dto);
  }

  @Post(':id/review/accept')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  acceptICloudReview(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ICloudReviewAcceptDto,
  ): Promise<ICloudReviewAcceptResponseDto> {
    return this.service.acceptReview(auth, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  disconnectICloudConnection(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.disconnect(auth, id);
  }

  // Remove a disconnected connection and what it recorded about the source (FL-68). Photos it
  // imported stay in the library.
  @Post(':id/remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @Endpoint({ history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0') })
  removeICloudConnection(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.remove(auth, id);
  }
}
