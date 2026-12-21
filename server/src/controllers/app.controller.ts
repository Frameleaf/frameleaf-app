import { Controller, Get, Header } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { SystemConfigService } from 'src/services/system-config.service.js';

@Controller()
export class AppController {
  constructor(private readonly configService: SystemConfigService) {}

  // =========================================================================
  // Well-Known Discovery Endpoints
  // =========================================================================

  @ApiExcludeEndpoint()
  @Get('.well-known/frameleaf')
  @Authenticated({ public: true })
  getFrameleafWellKnown() {
    return this.configService.getWellKnown();
  }

  /** Compatibility discovery path retained for existing installed clients. */
  @ApiExcludeEndpoint()
  @Get('.well-known/immich')
  @Authenticated({ public: true })
  getImmichWellKnown() {
    return this.configService.getWellKnown();
  }

  // =========================================================================
  // Public Custom Stylesheet
  // =========================================================================

  @ApiExcludeEndpoint()
  @Get('custom.css')
  @Authenticated({ public: true })
  @Header('Content-Type', 'text/css')
  getCustomCss() {
    return this.configService.getCustomCss();
  }
}
