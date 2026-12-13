import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  LegacyClaimResponseDto,
  LegacyContactForMeResponseDto,
  LegacyContactResponseDto,
  LegacyContactUpdateDto,
  LegacyOwnerParamDto,
} from 'src/dtos/legacy-contact.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { LegacyContactService } from 'src/services/legacy-contact.service.js';
import { UUIDParamDto } from 'src/validation.js';

/** FL-833: an owner's legacy contact, and the contact's claims on the owner's library. */
@ApiTags(ApiTag.LegacyContact)
@Controller()
export class LegacyContactController {
  constructor(private service: LegacyContactService) {}

  @Get('legacy-contact')
  @Authenticated({ permission: Permission.PartnerRead })
  @Endpoint({
    summary: 'Retrieve your legacy contact',
    description: 'Your legacy contact, their wait, whether they accepted, and their newest claim on your library.',
    history: new HistoryBuilder().added('v3'),
  })
  getLegacyContact(@Auth() auth: AuthDto): Promise<LegacyContactResponseDto> {
    return this.service.get(auth);
  }

  @Put('legacy-contact')
  @Authenticated({ permission: Permission.PartnerCreate })
  @Endpoint({
    summary: 'Name your legacy contact',
    description:
      'Names another account on this server as your legacy contact, or changes the wait (7, 14 or 30 days). A waiting claim is cancelled; a different contact must accept again. Needs an unlocked session when your library has a PIN or Locked items.',
    history: new HistoryBuilder().added('v3'),
  })
  setLegacyContact(@Auth() auth: AuthDto, @Body() dto: LegacyContactUpdateDto): Promise<LegacyContactResponseDto> {
    return this.service.set(auth, dto);
  }

  @Delete('legacy-contact')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.PartnerDelete })
  @Endpoint({
    summary: 'Remove your legacy contact',
    description: 'A waiting claim is cancelled.',
    history: new HistoryBuilder().added('v3'),
  })
  removeLegacyContact(@Auth() auth: AuthDto): Promise<void> {
    return this.service.remove(auth);
  }

  @Get('legacy-contact/for-me')
  @Authenticated({ permission: Permission.PartnerRead })
  @Endpoint({
    summary: 'People who named you as legacy contact',
    description: 'Everyone who named you, whether you accepted, and your newest claim on each library.',
    history: new HistoryBuilder().added('v3'),
  })
  getLegacyContactsForMe(@Auth() auth: AuthDto): Promise<LegacyContactForMeResponseDto[]> {
    return this.service.getForMe(auth);
  }

  @Post('legacy-contact/:ownerId/accept')
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Accept being a legacy contact',
    description: 'Accept before you can ask for access to their library.',
    history: new HistoryBuilder().added('v3'),
  })
  acceptLegacyContact(
    @Auth() auth: AuthDto,
    @Param() { ownerId }: LegacyOwnerParamDto,
  ): Promise<LegacyContactForMeResponseDto> {
    return this.service.accept(auth, ownerId);
  }

  @Post('legacy-contact/:ownerId/claims')
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Ask for access to a library',
    description:
      'As an accepted legacy contact, ask for access. The owner and the administrators are told; unless the owner refuses within the wait, the library is shared with you. Asking again while a request waits returns it.',
    history: new HistoryBuilder().added('v3'),
  })
  createLegacyClaim(@Auth() auth: AuthDto, @Param() { ownerId }: LegacyOwnerParamDto): Promise<LegacyClaimResponseDto> {
    return this.service.claim(auth, ownerId);
  }

  @Delete('legacy-contact/:ownerId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Decline or step down as a legacy contact',
    description:
      'As the person they named, decline the invitation or step down later. A waiting request is cancelled; they are told.',
    history: new HistoryBuilder().added('v3'),
  })
  declineLegacyContact(@Auth() auth: AuthDto, @Param() { ownerId }: LegacyOwnerParamDto): Promise<void> {
    return this.service.decline(auth, ownerId);
  }

  @Delete('legacy-contact/:ownerId/claims')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Withdraw your request for a library',
    description: 'As their legacy contact, take back a waiting request. Nothing is shared; they are told.',
    history: new HistoryBuilder().added('v3'),
  })
  withdrawLegacyClaim(@Auth() auth: AuthDto, @Param() { ownerId }: LegacyOwnerParamDto): Promise<void> {
    return this.service.withdraw(auth, ownerId);
  }

  @Post('legacy-claims/:id/refuse')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.PartnerUpdate })
  @Endpoint({
    summary: 'Refuse a request for your library',
    description: 'Stops a waiting request from your legacy contact; they are told.',
    history: new HistoryBuilder().added('v3'),
  })
  refuseLegacyClaim(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<LegacyClaimResponseDto> {
    return this.service.refuse(auth, id);
  }
}
