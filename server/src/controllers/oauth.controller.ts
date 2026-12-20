import { Body, Controller, Get, HttpCode, HttpStatus, Post, Redirect, Req, Res } from '@nestjs/common';
import { ApiConsumes, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  type AuthDto,
  LoginResponseDto,
  OAuthAuthorizeResponseDto,
  OAuthBackchannelLogoutDto,
  OAuthCallbackDto,
  OAuthConfigDto,
} from 'src/dtos/auth.dto.js';
import { UserAdminResponseDto } from 'src/dtos/user.dto.js';
import { ApiTag, AuthCookie, AuthType } from 'src/enum.js';
import { Auth, Authenticated, GetLoginDetails } from 'src/middleware/auth.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { AuthService, type LoginDetails } from 'src/services/auth.service.js';
import { clearCookie, respondWithCookie } from 'src/utils/response.js';

const buildTemporaryRedirect = (url: string) => ({
  url,
  statusCode: HttpStatus.TEMPORARY_REDIRECT,
});

@ApiTags(ApiTag.Authentication)
@Controller('oauth')
export class OAuthController {
  constructor(private readonly authService: AuthService) {}

  // ---------------------------------------------------------------------------
  // Mobile Redirect Bridges
  // ---------------------------------------------------------------------------

  @Get('mobile-redirect')
  @Authenticated({ public: true })
  @Redirect()
  @Endpoint({
    summary: 'Redirect OAuth to mobile',
    description:
      'Requests to this URL are automatically forwarded to the mobile app, and is used in some cases for OAuth redirecting.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  redirectOAuthToMobile(@Req() req: Request) {
    return buildTemporaryRedirect(this.authService.getMobileRedirect(req.url));
  }

  @Get('frameleaf-mobile-redirect')
  @Authenticated({ public: true })
  @Redirect()
  @Endpoint({
    summary: 'Redirect OAuth to the Frameleaf mobile app',
    description:
      'Requests to this URL are automatically forwarded to the Frameleaf mobile app (frameleaf-auth:///oauth-callback), and is used when an identity provider only accepts HTTP callbacks.',
    history: new HistoryBuilder().added('v3'),
  })
  redirectOAuthToFrameleafMobile(@Req() req: Request) {
    return buildTemporaryRedirect(this.authService.getFrameleafMobileRedirect(req.url));
  }

  // ---------------------------------------------------------------------------
  // Authorization & Callback Flow
  // ---------------------------------------------------------------------------

  @Post('authorize')
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'Start OAuth',
    description: 'Initiate the OAuth authorization process.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async startOAuth(
    @Body() body: OAuthConfigDto,
    @Res({ passthrough: true }) res: Response,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<OAuthAuthorizeResponseDto> {
    const { url, state, codeVerifier } = await this.authService.authorize(body);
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
  @RateLimited(RATE_LIMITS.oauthCallback)
  @Endpoint({
    summary: 'Finish OAuth',
    description: 'Complete the OAuth authorization process by exchanging the authorization code for a session token.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async finishOAuth(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: OAuthCallbackDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const session = await this.authService.callback(body, req.headers, loginDetails);

    clearCookie(res, AuthCookie.OAuthState);
    clearCookie(res, AuthCookie.OAuthCodeVerifier);

    return respondWithCookie(res, session, {
      isSecure: loginDetails.isSecure,
      rememberMe: body.rememberMe,
      values: [
        { key: AuthCookie.AccessToken, value: session.accessToken },
        { key: AuthCookie.AuthType, value: AuthType.OAuth },
        { key: AuthCookie.IsAuthenticated, value: 'true' },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // Account Linking & Backchannel Logout
  // ---------------------------------------------------------------------------

  @Post('link')
  @Authenticated()
  @RateLimited(RATE_LIMITS.oauthCallback)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Link OAuth account',
    description: 'Link an OAuth account to the authenticated user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  linkOAuthAccount(
    @Req() req: Request,
    @Auth() auth: AuthDto,
    @Body() body: OAuthCallbackDto,
  ): Promise<UserAdminResponseDto> {
    return this.authService.link(auth, body, req.headers);
  }

  @Post('unlink')
  @Authenticated()
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Unlink OAuth account',
    description: 'Unlink the OAuth account from the authenticated user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  unlinkOAuthAccount(@Auth() auth: AuthDto): Promise<UserAdminResponseDto> {
    return this.authService.unlink(auth);
  }

  @Post('backchannel-logout')
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('application/x-www-form-urlencoded')
  @Endpoint({
    summary: 'Backchannel OAuth logout',
    description:
      'Logout the OAuth account and invalidate the session specified by the sid claim or all sessions if the sid claim is not present.',
    history: new HistoryBuilder().added('v2'),
  })
  logoutOAuth(@Body() body: OAuthBackchannelLogoutDto): Promise<void> {
    return this.authService.backchannelLogout(body);
  }
}
