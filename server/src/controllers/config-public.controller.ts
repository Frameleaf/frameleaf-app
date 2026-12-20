import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { PublicConfigDto } from 'src/dtos/config.dto.js';
import { ApiTag } from 'src/enum.js';
import { Authenticated, GetLoginDetails } from 'src/middleware/auth.guard.js';
import { SystemConfigService } from 'src/services/system-config.service.js';

@ApiTags(ApiTag.ConfigPublic)
@Controller('public/config')
export class ConfigPublicController {
  constructor(private readonly configService: SystemConfigService) {}

  // =========================================================================
  // Public Configuration Reads
  // =========================================================================

  @Get()
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'Get the public configuration',
    description: 'Retrieve the system configuration properties that are visible to everyone.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getPublicConfig(@GetLoginDetails() details: LoginDetails): Promise<PublicConfigDto> {
    return this.configService.getPublicConfig({ via: details.via ?? null, clientIp: details.clientIp });
  }

  @Get('defaults')
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'Get the public configuration defaults',
    description: 'Retrieve the default value of the configuration properties that are visible to everyone.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getPublicConfigDefaults(): PublicConfigDto {
    return this.configService.getPublicConfigDefaults();
  }
}
