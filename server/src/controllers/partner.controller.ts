import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { PartnerLockedNoticeResponseDto } from 'src/dtos/partner-locked-notice.dto.js';
import {
  PartnerCreateDto,
  PartnerResponseDto,
  PartnerScopeEstimateResponseDto,
  PartnerScopeResponseDto,
  PartnerScopeUpdateDto,
  PartnerSearchDto,
  PartnerUpdateDto,
} from 'src/dtos/partner.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { PartnerLockedNoticeService } from 'src/services/partner-locked-notice.service.js';
import { PartnerService } from 'src/services/partner.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Partners)
@Controller('partners')
export class PartnerController {
  constructor(
    private readonly partnerService: PartnerService,
    private readonly lockedNoticeService: PartnerLockedNoticeService,
  ) {}

  // ---------------------------------------------------------------------------
  // Locked Items Notice (declared ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Get('locked-notice')
  @Authenticated({ permission: Permission.PartnerRead })
  @Endpoint({
    summary: 'Get the Locked partner items notice',
    description:
      'Whether to show the one-time notice that Locked items arrived from a partner and stay hidden until you set a PIN.',
    history: new HistoryBuilder().added('v2'),
  })
  getPartnerLockedNotice(@Auth() auth: AuthDto): Promise<PartnerLockedNoticeResponseDto> {
    return this.lockedNoticeService.getNotice(auth);
  }

  @Put('locked-notice')
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Dismiss the Locked partner items notice',
    description: 'Dismisses the one-time notice about Locked partner items for good. The items stay locked.',
    history: new HistoryBuilder().added('v2'),
  })
  dismissPartnerLockedNotice(@Auth() auth: AuthDto): Promise<PartnerLockedNoticeResponseDto> {
    return this.lockedNoticeService.dismiss(auth);
  }

  // ---------------------------------------------------------------------------
  // Partnership Collection & Scope Estimation
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.PartnerRead })
  @Endpoint({
    summary: 'Retrieve partners',
    description: 'Retrieve a list of partners with whom assets are shared.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getPartners(@Auth() auth: AuthDto, @Query() query: PartnerSearchDto): Promise<PartnerResponseDto[]> {
    return this.partnerService.search(auth, query);
  }

  @Post()
  @Authenticated({ permission: Permission.PartnerCreate })
  @Endpoint({
    summary: 'Create a partner',
    description: 'Create a new partner to share assets with.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createPartner(@Auth() auth: AuthDto, @Body() body: PartnerCreateDto): Promise<PartnerResponseDto> {
    return this.partnerService.create(auth, body);
  }

  @Post('scope/estimate')
  @Authenticated({ permission: Permission.PartnerRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Count what a partner would receive',
    description: 'How many of your items a partner scope would send now, before it is saved (FL-774).',
    history: new HistoryBuilder().added('v2'),
  })
  estimatePartnerScope(
    @Auth() auth: AuthDto,
    @Body() body: PartnerScopeUpdateDto,
  ): Promise<PartnerScopeEstimateResponseDto> {
    return this.partnerService.estimateScope(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Partnership Item & Scope Management
  // ---------------------------------------------------------------------------

  @Put(':id')
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Update a partner',
    description:
      'A partnership has no settings left (FL-326): partners receive their own copies and locations are always shared. Kept for older clients; returns the partner who shares with the user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updatePartner(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: PartnerUpdateDto,
  ): Promise<PartnerResponseDto> {
    return this.partnerService.update(auth, params.id, body);
  }

  @Get(':id/scope')
  @Authenticated({ permission: Permission.PartnerRead })
  @Endpoint({
    summary: 'Get what a partner receives',
    description:
      'What your library sends to this partner: everything, or only the albums, people, folders and dates you chose (FL-774).',
    history: new HistoryBuilder().added('v2'),
  })
  getPartnerScope(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<PartnerScopeResponseDto> {
    return this.partnerService.getScope(auth, params.id);
  }

  @Put(':id/scope')
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Change what a partner receives',
    description:
      'Choose everything, or only chosen albums, people, folders and a start date. Only the owner changes it. Widening copies the newly matching items; narrowing stops further copies and the partner keeps what they already received (FL-774).',
    history: new HistoryBuilder().added('v2'),
  })
  updatePartnerScope(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: PartnerScopeUpdateDto,
  ): Promise<PartnerScopeResponseDto> {
    return this.partnerService.updateScope(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.PartnerDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove a partner',
    description: 'Stop sharing assets with a partner.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removePartner(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.partnerService.remove(auth, params.id);
  }
}
