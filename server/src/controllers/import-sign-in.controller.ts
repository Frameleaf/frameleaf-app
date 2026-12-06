import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  ImportPickCompleteDto,
  ImportPickCompleteResponseDto,
  ImportPickStartDto,
  ImportPickStartResponseDto,
  ImportSignInAvailabilityResponseDto,
  ImportSignInCompleteDto,
  ImportSignInCompleteResponseDto,
  ImportSignInParamsDto,
  ImportSignInStartDto,
  ImportSignInStartResponseDto,
} from 'src/dtos/import-sign-in.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { ImportSignInService } from 'src/services/import-sign-in.service.js';

const history = () => new HistoryBuilder().added('v3.0.0').alpha('v3.0.0');

/** Sign in to a file provider for an import connection, through Frameleaf Cloud (FL-959). */
@ApiTags(ApiTag.Assets)
@Controller('import-connections/:provider/sign-in')
export class ImportSignInController {
  constructor(private service: ImportSignInService) {}

  @Get()
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({ summary: 'Check whether signing in to a provider is possible', history: history() })
  getImportSignIn(@Param() { provider }: ImportSignInParamsDto): Promise<ImportSignInAvailabilityResponseDto> {
    return this.service.availability(provider);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Start signing in to a provider',
    description: 'A server that is not linked to a Frameleaf account is told to link it first.',
    history: history(),
  })
  startImportSignIn(
    @Auth() auth: AuthDto,
    @Param() { provider }: ImportSignInParamsDto,
    @Body() dto: ImportSignInStartDto,
  ): Promise<ImportSignInStartResponseDto> {
    return this.service.start(auth, provider, dto);
  }

  @Post('complete')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Finish signing in to a provider',
    description:
      'Ask until the state is no longer `pending`. Creates the connection, or renews the one named at the start.',
    history: history(),
  })
  completeImportSignIn(
    @Auth() auth: AuthDto,
    @Param() { provider }: ImportSignInParamsDto,
    @Body() dto: ImportSignInCompleteDto,
  ): Promise<ImportSignInCompleteResponseDto> {
    return this.service.complete(auth, provider, dto);
  }
}

/** Choose what a connection reads in the provider's own window, on Frameleaf Cloud's page (FL-974). */
@ApiTags(ApiTag.Assets)
@Controller('import-connections/:provider/pick')
export class ImportPickController {
  constructor(private service: ImportSignInService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: "Start choosing in the provider's own window",
    description:
      "Answers Frameleaf Cloud's page with the provider's window (Google Drive), to open in the browser. A server that is not linked to a Frameleaf account is told to link it first.",
    history: history(),
  })
  startImportPick(
    @Auth() auth: AuthDto,
    @Param() { provider }: ImportSignInParamsDto,
    @Body() dto: ImportPickStartDto,
  ): Promise<ImportPickStartResponseDto> {
    return this.service.startPick(auth, provider, dto);
  }

  @Post('complete')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: "Finish choosing in the provider's own window",
    description:
      'Ask until the state is no longer `pending`. Picked items are added to the connection; nothing already chosen is dropped.',
    history: history(),
  })
  completeImportPick(
    @Auth() auth: AuthDto,
    @Param() { provider }: ImportSignInParamsDto,
    @Body() dto: ImportPickCompleteDto,
  ): Promise<ImportPickCompleteResponseDto> {
    return this.service.completePick(auth, provider, dto);
  }
}
