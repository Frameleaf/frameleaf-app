import { Controller, Header, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { DesktopOfflineGrantResponse, DesktopOfflineGrantService } from 'src/services/desktop-offline-grant.service.js';

@ApiExcludeController()
@Controller('desktop')
export class DesktopOfflineGrantController {
  constructor(private readonly service: DesktopOfflineGrantService) {}

  @Post('offline-grant')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @Authenticated({ permission: false, refreshElevation: false, sessionOnly: true })
  issue(@Auth() auth: AuthDto): Promise<DesktopOfflineGrantResponse> {
    return this.service.issue(auth);
  }
}
