import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiExtraModels, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { LoginResponseDto, OAuthAuthorizeResponseDto, OAuthCallbackDto, OAuthConfigDto } from 'src/dtos/auth.dto.js';
import {
  FrameleafAccountLinkResponseDto,
  FrameleafHandoffCreateDto,
  FrameleafHandoffRedeemDto,
  FrameleafHandoffResponseDto,
  FrameleafLinkConfirmDto,
  FrameleafLinkDto,
  FrameleafLinkResponseDto,
  FrameleafStepUpDto,
  FrameleafTokenExchangeDto,
  FrameleafTokenExchangeErrorDto,
  VerificationRequiredResponseDto,
} from 'src/dtos/frameleaf-auth.dto.js';
import { ApiTag, AuthCookie, AuthType, Permission } from 'src/enum.js';
import { Auth, Authenticated, GetLoginDetails } from 'src/middleware/auth.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { FrameleafAuthService } from 'src/services/frameleaf-auth.service.js';
import { clearCookie, respondWithCookie } from 'src/utils/response.js';

/**
 * Sign in with Frameleaf (FL-158, CLD-005): the second OpenID Connect provider slot, beside the
 * administrator's own provider under `oauth/*`, which it never reads or changes.
 */
@ApiTags(ApiTag.Authentication)
@Controller('oauth/frameleaf')
export class FrameleafAuthController {
  constructor(private service: FrameleafAuthService) {}

  @Post('authorize')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @Endpoint({
    operationId: 'startFrameleafSignIn',
    summary: 'Start Sign in with Frameleaf',
    description:
      'The Frameleaf authorization URL for one of the callbacks registered for this server. PKCE is used when the provider advertises it.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  async authorize(
    @Body() dto: OAuthConfigDto,
    @Res({ passthrough: true }) res: Response,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<OAuthAuthorizeResponseDto> {
    const { url, state, codeVerifier } = await this.service.authorize(dto);
    return respondWithCookie(
      res,
      { url },
      {
        isSecure: loginDetails.isSecure,
        values: [
          { key: AuthCookie.OAuthState, value: state },
          { key: AuthCookie.OAuthCodeVerifier, value: codeVerifier },
        ],
      },
    );
  }

  @Post('callback')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @Endpoint({
    operationId: 'finishFrameleafSignIn',
    summary: 'Finish Sign in with Frameleaf',
    description:
      'Exchanges the authorization code, requires a verified email, links or creates the account Frameleaf Cloud authorized, and signs in with a session Frameleaf Cloud can end.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  @ApiResponse({
    status: 403,
    type: VerificationRequiredResponseDto,
    description:
      'verification_required (a client that declared the verification capability): more is needed, with the methods and transaction that complete it',
  })
  async callback(
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: OAuthCallbackDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const body = await this.service.callback(dto, request.headers, loginDetails);
    clearCookie(res, AuthCookie.OAuthState);
    clearCookie(res, AuthCookie.OAuthCodeVerifier);
    return this.signedIn(res, body, loginDetails, dto.rememberMe);
  }

  @Post('exchange')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @Endpoint({
    operationId: 'exchangeFrameleafToken',
    summary: 'Sign in with a Frameleaf account token',
    description:
      'For the Frameleaf apps: exchanges a token the Frameleaf identity provider minted for this server (OAuth token exchange) for a session here, without a browser. The token is verified like a Sign in with Frameleaf ID token (the linked issuer, this server as its audience, the signature, its expiry and the instance-access claims), can be used once, and is at most two minutes old. The account is matched, linked or created as in Sign in with Frameleaf, and the session is a Sign in with Frameleaf session: a back-channel logout, unlinking the Frameleaf account or Frameleaf Cloud removing access ends it. Every refusal carries a FrameleafTokenExchangeErrorCode in `code`.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  @ApiResponse({
    status: 400,
    type: FrameleafTokenExchangeErrorDto,
    description:
      'frameleaf_exchange_not_linked, frameleaf_exchange_sign_in_off, frameleaf_exchange_email_unverified, frameleaf_exchange_account_removed or frameleaf_exchange_account_conflict',
  })
  @ApiResponse({
    status: 401,
    type: FrameleafTokenExchangeErrorDto,
    description:
      'frameleaf_exchange_invalid, frameleaf_exchange_wrong_audience, frameleaf_exchange_expired or frameleaf_exchange_replayed',
  })
  @ApiExtraModels(FrameleafTokenExchangeErrorDto, VerificationRequiredResponseDto)
  @ApiResponse({
    status: 403,
    description:
      'frameleaf_exchange_no_access: the account has no access to this server, or it was removed; or verification_required (a client that declared the verification capability): more is needed, with the methods and transaction that complete it',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(FrameleafTokenExchangeErrorDto) },
        { $ref: getSchemaPath(VerificationRequiredResponseDto) },
      ],
    },
  })
  async exchange(
    @Res({ passthrough: true }) res: Response,
    @Body() dto: FrameleafTokenExchangeDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const body = await this.service.exchangeToken(dto, loginDetails);
    return this.signedIn(res, body, loginDetails, dto.rememberMe);
  }

  @Post('step-up')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    operationId: 'stepUpFrameleafSignIn',
    summary: 'Finish a Sign in with Frameleaf that needs the local password or authenticator',
    description:
      'A Sign in with Frameleaf (callback or exchange) can answer 403 verification_required with a transaction. Send the transaction with the local password and/or authenticator code (or recovery code) it asked for and receive the session, as the exchange would have returned it.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  async stepUp(
    @Res({ passthrough: true }) res: Response,
    @Body() dto: FrameleafStepUpDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const body = await this.service.stepUp(dto, loginDetails);
    return this.signedIn(res, body, loginDetails, dto.rememberMe);
  }

  @Post('handoff')
  @Authenticated()
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @Endpoint({
    operationId: 'createFrameleafHandoff',
    summary: 'Hand a Sign in with Frameleaf session to another address',
    description:
      'A single-use code, valid for a minute, that signs you in on another address of this server (for example your home address). Only a Sign in with Frameleaf session can be handed over, and only to a home address this server published.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  createHandoff(@Auth() auth: AuthDto, @Body() dto: FrameleafHandoffCreateDto): Promise<FrameleafHandoffResponseDto> {
    return this.service.createHandoff(auth, dto);
  }

  @Post('handoff/redeem')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @Endpoint({
    operationId: 'redeemFrameleafHandoff',
    summary: 'Sign in with a handoff code',
    description: 'Exchanges a handoff code for a new session tagged like the one that created it.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  async redeemHandoff(
    @Res({ passthrough: true }) res: Response,
    @Body() dto: FrameleafHandoffRedeemDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const body = await this.service.redeemHandoff(dto, loginDetails);
    return this.signedIn(res, body, loginDetails, dto.rememberMe);
  }

  @Get('link')
  @Authenticated({ permission: Permission.FrameleafAccountRead })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @Endpoint({
    operationId: 'getFrameleafAccountLink',
    summary: 'Get your Frameleaf account link',
    description: 'Whether your account here is linked to a Frameleaf account, and which one.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getLink(@Auth() auth: AuthDto): Promise<FrameleafAccountLinkResponseDto> {
    return this.service.getLink(auth);
  }

  @Post('link')
  @Authenticated({ permission: Permission.FrameleafAccountUpdate })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    operationId: 'linkFrameleafAccount',
    summary: 'Link your Frameleaf account',
    description:
      'Links the Frameleaf account you just signed in with to your account here, so you can sign in with it when you are away from home. A verified email is required. If that Frameleaf account holds an admin share of this server on Frameleaf Cloud, you become an administrator here at once (roleChange: granted-admin) and the other administrators are notified. With preview: true nothing is linked yet: the response reports the role change and a confirmToken for link/confirm.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  link(
    @Req() request: Request,
    @Auth() auth: AuthDto,
    @Body() dto: FrameleafLinkDto,
  ): Promise<FrameleafLinkResponseDto> {
    return this.service.link(auth, dto, request.headers);
  }

  @Post('link/confirm')
  @Authenticated({ permission: Permission.FrameleafAccountUpdate })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    operationId: 'confirmFrameleafAccountLink',
    summary: 'Confirm linking your Frameleaf account',
    description:
      'Links the Frameleaf account a preview reported, by its confirm token (valid for 10 minutes, for this session only). If the Frameleaf account holds an admin share of this server, you become an administrator here.',
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  confirmLink(@Auth() auth: AuthDto, @Body() dto: FrameleafLinkConfirmDto): Promise<FrameleafLinkResponseDto> {
    return this.service.confirmLink(auth, dto);
  }

  @Delete('link')
  @Authenticated({ permission: Permission.FrameleafAccountUpdate })
  @RateLimited(RATE_LIMITS.frameleafSignIn)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    operationId: 'unlinkFrameleafAccount',
    summary: 'Unlink your Frameleaf account',
    description:
      'Unlinks your Frameleaf account and ends your other Sign in with Frameleaf sessions. Signing in at home is unchanged.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  unlink(@Auth() auth: AuthDto): Promise<void> {
    return this.service.unlink(auth);
  }

  private signedIn(res: Response, body: LoginResponseDto, loginDetails: LoginDetails, rememberMe?: boolean) {
    return respondWithCookie(res, body, {
      isSecure: loginDetails.isSecure,
      rememberMe,
      values: [
        { key: AuthCookie.AccessToken, value: body.accessToken },
        // not AuthType.OAuth: signing out must never send a Frameleaf session to the other provider
        { key: AuthCookie.AuthType, value: AuthType.Password },
        { key: AuthCookie.IsAuthenticated, value: 'true' },
      ],
    });
  }
}
