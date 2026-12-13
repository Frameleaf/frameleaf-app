import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AccountRequestApproveDto,
  AccountRequestCreateDto,
  AccountRequestResponseDto,
} from 'src/dtos/account-request.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { AccountRequestService } from 'src/services/account-request.service.js';
import { UUIDParamDto } from 'src/validation.js';

/** FL-876: asking for an account from the sign-in page. */
@ApiTags(ApiTag.Authentication)
@Controller('auth/account-requests')
export class AccountRequestController {
  constructor(private service: AccountRequestService) {}

  @Post()
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.accountRequest)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Request an account',
    description:
      'Ask for an account on this server with a name, email and optional message; no password is taken. The answer is the same whether the request is new, one is already waiting for that address, or the address already has an account. Not found when the server is not taking requests.',
    history: new HistoryBuilder().added('v3'),
  })
  createAccountRequest(@Body() dto: AccountRequestCreateDto): Promise<void> {
    return this.service.create(dto);
  }
}

/** FL-876: the administrators' answer to account requests. */
@ApiTags(ApiTag.UsersAdmin)
@Controller('admin/account-requests')
export class AccountRequestAdminController {
  constructor(private service: AccountRequestService) {}

  @Get()
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'List account requests',
    description: 'Account requests nobody has approved or declined yet, newest first.',
    history: new HistoryBuilder().added('v3'),
  })
  getAccountRequests(@Auth() auth: AuthDto): Promise<AccountRequestResponseDto[]> {
    return this.service.getWaiting(auth);
  }

  @Post(':id/approve')
  @Authenticated({ permission: Permission.AdminUserCreate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Approve an account request',
    description:
      'Makes the account (never an administrator) with the chosen kind and storage, emails the person a link to choose their own password, and invites them to the chosen shared spaces. Needs email to be set up and a public address.',
    history: new HistoryBuilder().added('v3'),
  })
  approveAccountRequest(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AccountRequestApproveDto,
  ): Promise<void> {
    return this.service.approve(auth, id, dto);
  }

  @Post(':id/decline')
  @Authenticated({ permission: Permission.AdminUserCreate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Decline an account request',
    description: 'Removes the request from the list; nothing is sent to the person. They can ask again later.',
    history: new HistoryBuilder().added('v3'),
  })
  declineAccountRequest(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.decline(auth, id);
  }
}
