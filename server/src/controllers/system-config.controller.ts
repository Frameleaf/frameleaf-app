import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Put, Query } from '@nestjs/common';
import { ApiBody, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AdminConfigDto, ConfigTemplateStorageOptionDto } from 'src/dtos/config.dto.js';
import {
  ConfigFileActivationResponseDto,
  ConfigFileReloadDto,
  ImageDescriptionRequeueEstimateDto,
  ImageDescriptionRequeueResponseDto,
  MachineLearningHardwareQueryDto,
  MachineLearningHardwareResponseDto,
  SmartAlbumReevaluateEstimateDto,
  SmartAlbumReevaluateRequestDto,
  SmartAlbumReevaluateResponseDto,
} from 'src/dtos/system-config.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { SystemConfigService } from 'src/services/system-config.service.js';

@ApiTags(ApiTag.SystemConfig)
@Controller('system-config')
export class SystemConfigController {
  constructor(
    private readonly systemConfigService: SystemConfigService,
    private readonly storageTemplateService: StorageTemplateService,
  ) {}

  // ---------------------------------------------------------------------------
  // Core System Configuration & Config File Activation
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true })
  @Endpoint({
    summary: 'Get system configuration',
    description: 'Retrieve the current system configuration.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3.2.0', { replacementId: 'getAdminConfig' }),
  })
  getConfig(): Promise<AdminConfigDto> {
    return this.systemConfigService.getAdminConfig();
  }

  @Get('defaults')
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true })
  @Endpoint({
    summary: 'Get system configuration defaults',
    description: 'Retrieve the default values for the system configuration.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3.2.0', { replacementId: 'getAdminConfigDefaults' }),
  })
  getConfigDefaults(): AdminConfigDto {
    return this.systemConfigService.getAdminConfigDefaults();
  }

  @Put()
  @Authenticated({ permission: Permission.SystemConfigUpdate, admin: true })
  @Endpoint({
    summary: 'Update system configuration',
    description: 'Update the system configuration with a new system configuration.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3.2.0', { replacementId: 'updateAdminConfig' }),
  })
  updateConfig(@Auth() auth: AuthDto, @Body() body: AdminConfigDto): Promise<AdminConfigDto> {
    return this.systemConfigService.updateAdminConfig(body, auth);
  }

  @Get('config-file/activation')
  @Header('Cache-Control', 'private, no-store')
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true, refreshElevation: false })
  @Endpoint({
    summary: 'Get activated file configuration epoch',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getConfigFileActivation(@Auth() auth: AuthDto): Promise<ConfigFileActivationResponseDto> {
    return this.systemConfigService.getConfigFileActivation(auth);
  }

  @Post('config-file/reload')
  @Header('Cache-Control', 'private, no-store')
  @Authenticated({ permission: Permission.SystemConfigUpdate, admin: true })
  @Endpoint({
    summary: 'Activate the configured server file',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  reloadConfigFile(@Auth() auth: AuthDto, @Body() body: ConfigFileReloadDto): Promise<ConfigFileActivationResponseDto> {
    return this.systemConfigService.reloadConfigFile(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Hardware Probing & Storage Templates
  // ---------------------------------------------------------------------------

  @Get('machine-learning/hardware')
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true })
  @Endpoint({
    summary: 'Get machine learning hardware',
    description:
      'Retrieve available hardware acceleration providers from one machine learning destination. Without `destinationId` the first enabled local destination is probed; a cloud destination is never chosen implicitly.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getMachineLearningHardware(
    @Query() query: MachineLearningHardwareQueryDto,
  ): Promise<MachineLearningHardwareResponseDto> {
    return this.systemConfigService.getMachineLearningHardware(query.destinationId);
  }

  @Get('storage-template-options')
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true })
  @Endpoint({
    summary: 'Get storage template options',
    description: 'Retrieve exemplary storage template options.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getStorageTemplateOptions(): ConfigTemplateStorageOptionDto {
    return this.storageTemplateService.getStorageTemplateOptions();
  }

  // ---------------------------------------------------------------------------
  // Image Description & Smart-Album Re-evaluation Pipelines
  // ---------------------------------------------------------------------------

  @Get('image-description/requeue-estimate')
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true })
  @Endpoint({
    summary: 'Estimate image description re-queue cost',
    description:
      'Returns asset counts and a rough time estimate for re-running the image description pipeline over all eligible assets.',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  getImageDescriptionRequeueEstimate(): Promise<ImageDescriptionRequeueEstimateDto> {
    return this.systemConfigService.estimateDescriptionRequeue();
  }

  @Post('image-description/requeue')
  @Authenticated({ permission: Permission.SystemConfigUpdate, admin: true })
  @Endpoint({
    summary: 'Trigger image description re-queue',
    description:
      'Enqueues a bulk re-queue of the image description pipeline for all eligible assets. Idempotent: if image-description work is already active or waiting, the call returns without re-enqueuing.',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  @ApiResponse({ status: 400, description: 'Image description is not enabled.' })
  triggerImageDescriptionRequeue(): Promise<ImageDescriptionRequeueResponseDto> {
    return this.systemConfigService.triggerDescriptionRequeue();
  }

  @Post('image-description/defer-requeue')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.SystemConfigUpdate, admin: true })
  @Endpoint({
    summary: 'Defer image description re-queue',
    description:
      'Marks the image description config as having a pending re-queue. The persistent banner on the admin Image Description settings page will surface a reminder until the actual re-queue is triggered.',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  @ApiResponse({ status: 400, description: 'Image description is not enabled.' })
  async deferImageDescriptionRequeue(): Promise<void> {
    await this.systemConfigService.deferDescriptionRequeue();
  }

  @Get('smart-albums/reevaluate-estimate')
  @Authenticated({ permission: Permission.SystemConfigRead, admin: true })
  @Endpoint({
    summary: 'Estimate smart-album re-evaluate cost',
    description:
      'Returns the number of image assets that have a completed description and will be re-evaluated by the re-evaluate job.',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  getSmartAlbumReevaluateEstimate(): Promise<SmartAlbumReevaluateEstimateDto> {
    return this.systemConfigService.estimateSmartAlbumReevaluate();
  }

  @Post('smart-albums/reevaluate')
  @Authenticated({ permission: Permission.SystemConfigUpdate, admin: true })
  @Endpoint({
    summary: 'Trigger smart-album re-evaluate',
    description:
      'Enqueues a bulk re-evaluation of all described image assets against the smart-album tag rules. Pass an optional `kind` body field to scope the re-evaluation to a single built-in kind. Idempotent via durable job deduplication (kind-scoped dispatches use their own dedup namespace).',
    history: new HistoryBuilder().added('v1').beta('v1'),
  })
  @ApiResponse({ status: 400, description: 'Smart albums are not enabled, or invalid kind.' })
  @ApiBody({ required: false, type: SmartAlbumReevaluateRequestDto })
  triggerSmartAlbumReevaluate(@Body() body?: SmartAlbumReevaluateRequestDto): Promise<SmartAlbumReevaluateResponseDto> {
    return this.systemConfigService.triggerSmartAlbumReevaluate(body ?? ({} as SmartAlbumReevaluateRequestDto));
  }
}
