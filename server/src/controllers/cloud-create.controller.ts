import { Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AssetCreationsDto, CloudCreationJobDto, CloudCreationsDto } from 'src/dtos/cloud-create.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { CloudCreateService } from 'src/services/cloud-create.service.js';
import { CloudMlJobService } from 'src/services/cloud-ml-job.service.js';
import { UUIDParamDto, UUIDv7ParamDto } from 'src/validation.js';

/**
 * FL-1080: Create (Animate and Restyle) on Frameleaf Cloud. A job is estimated and confirmed through
 * `/cloud/ml/jobs` with its `create` settings; these endpoints follow it and list what it made beside each original.
 */
@ApiTags(ApiTag.FrameleafCloudJobs)
@Controller()
export class CloudCreateController {
  constructor(
    private service: CloudCreateService,
    private jobs: CloudMlJobService,
  ) {}

  @Get('cloud/ml/creations')
  @Authenticated({ permission: Permission.CloudMlJobRead })
  @Endpoint({
    operationId: 'getCloudCreations',
    summary: 'Get the Create hub',
    description:
      'Whether Create can go to Frameleaf Cloud now (from the last check), the AI Wallet balance, the fixed prices Frameleaf Cloud quotes, your Create jobs still running and the results you made, newest first.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  async getCloudCreations(@Auth() auth: AuthDto): Promise<CloudCreationsDto> {
    const [availability, prices, mine] = await Promise.all([
      this.jobs.createAvailability(),
      this.jobs.createPrices(),
      this.service.getForOwner(auth),
    ]);
    return { ...availability, prices, ...mine };
  }

  @Get('cloud/ml/creations/:id')
  @Authenticated({ permission: Permission.CloudMlJobRead })
  @Endpoint({
    operationId: 'getCloudCreation',
    summary: 'Get a Create job',
    description:
      'Where one of your Animate or Restyle jobs is, what became of each photo (made, declined with the reason, failed) and what was charged.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getCloudCreation(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<CloudCreationJobDto> {
    return this.service.getJob(auth, id);
  }

  @Get('assets/:id/creations')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    operationId: 'getAssetCreations',
    summary: 'Get what was made from an asset',
    description:
      'The Animate and Restyle results made from this photo that you can see, and, when this item is itself a result, the photo it was made from.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getAssetCreations(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetCreationsDto> {
    return this.service.getForAsset(auth, id);
  }

  @Post('assets/:id/creation/discard')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.AssetDelete })
  @Endpoint({
    operationId: 'discardAssetCreation',
    summary: 'Discard a Create result',
    description:
      'Moves a result you made with Create to the trash for 30 days, where it can be put back. Nothing is deleted for good, and what was paid stays paid.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  discardAssetCreation(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.discard(auth, id);
  }
}
