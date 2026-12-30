import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AssetRotationSuggestionResponseDto,
  RotationSuggestionActionDto,
  RotationSuggestionApplyResponseDto,
  RotationSuggestionDismissResponseDto,
  RotationSuggestionListResponseDto,
} from 'src/dtos/rotation-suggestion.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { RotationSuggestionService } from 'src/services/rotation-suggestion.service.js';
import { UUIDParamDto } from 'src/validation.js';

const history = () => new HistoryBuilder().added('v3.5.0').alpha('v3.5.0');

/** FL-958: Sideways/upside-down photo detection suggestions — list, scan, apply (non-destructive Rotate edit), dismiss. */
@ApiTags(ApiTag.MediaHealth)
@Controller('rotation-suggestions')
export class RotationSuggestionController {
  constructor(private service: RotationSuggestionService) {}

  @Get()
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List rotation suggestions',
    description: 'Pending sideways or upside-down photos detected in your library, ready for one-tap rotation fixes.',
    history: history(),
  })
  getRotationSuggestions(@Auth() auth: AuthDto): Promise<RotationSuggestionListResponseDto> {
    return this.service.list(auth);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get rotation suggestion for a photo',
    description: 'Returns the pending rotation suggestion for a single photo, if one has been detected.',
    history: history(),
  })
  getAssetRotationSuggestion(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
  ): Promise<AssetRotationSuggestionResponseDto> {
    return this.service.getForAsset(auth, id);
  }

  @Post('scan')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Scan library for sideways photos',
    description: 'Queues orientation detection across eligible photos without EXIF orientation or existing edits.',
    history: history(),
  })
  scanRotationSuggestions(@Auth() auth: AuthDto): Promise<void> {
    return this.service.scan(auth);
  }

  @Post('apply')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Apply rotation suggestions',
    description:
      'Saves a non-destructive Rotate edit for each selected photo. Original files are never modified and every fix is undoable via edit history.',
    history: history(),
  })
  applyRotationSuggestions(
    @Auth() auth: AuthDto,
    @Body() dto: RotationSuggestionActionDto,
  ): Promise<RotationSuggestionApplyResponseDto> {
    return this.service.apply(auth, dto);
  }

  @Post('dismiss')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Dismiss rotation suggestions',
    description: 'Dismisses rotation suggestions for the selected photos so they are not suggested again.',
    history: history(),
  })
  dismissRotationSuggestions(
    @Auth() auth: AuthDto,
    @Body() dto: RotationSuggestionActionDto,
  ): Promise<RotationSuggestionDismissResponseDto> {
    return this.service.dismiss(auth, dto);
  }
}
