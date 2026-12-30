import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Post, Put, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { parseCookie } from 'cookie';
import type { Request, Response } from 'express';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  type AuthDto,
  AuthStatusResponseDto,
  ChangePasswordDto,
  LoginCredentialDto,
  LoginResponseDto,
  LoginTwoFactorDto,
  LogoutResponseDto,
  PasswordLinkCheckDto,
  PasswordLinkCheckResponseDto,
  PasswordLinkRedeemDto,
  PhoneSignInCodeRedeemDto,
  PhoneSignInCodeResponseDto,
  PinCodeChangeDto,
  PinCodeResetDto,
  PinCodeSetupDto,
  SessionUnlockDto,
  SignUpDto,
  StepUpDto,
  TwoFactorCodeDto,
  TwoFactorPasswordDto,
  TwoFactorProofDto,
  TwoFactorRecoveryCodesResponseDto,
  TwoFactorSetupResponseDto,
  ValidateAccessTokenResponseDto,
} from 'src/dtos/auth.dto.js';
import { UserAdminResponseDto } from 'src/dtos/user.dto.js';
import { ApiTag, AuthCookie, AuthType, Permission } from 'src/enum.js';
import {
  Auth,
  Authenticated,
  GetLoginDetails,
  PasswordChangeExempt,
  RemoteSignInExempt,
} from 'src/middleware/auth.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { AuthService, type LoginDetails } from 'src/services/auth.service.js';
import { PasskeyService } from 'src/services/passkey.service.js';
import { PhoneSignInCodeService } from 'src/services/phone-sign-in-code.service.js';
import { passkeyDetails } from 'src/utils/passkey.js';
import { respondWithCookie, respondWithoutCookie } from 'src/utils/response.js';

const SESSION_COOKIE_KEYS: AuthCookie[] = [AuthCookie.AccessToken, AuthCookie.AuthType, AuthCookie.IsAuthenticated];

const buildSessionCookies = (accessToken: string, trustToken?: string) => [
  { key: AuthCookie.AccessToken, value: accessToken },
  { key: AuthCookie.AuthType, value: AuthType.Password },
  { key: AuthCookie.IsAuthenticated, value: 'true' },
  ...(trustToken ? [{ key: AuthCookie.TwoFactorTrust, value: trustToken }] : []),
];

@ApiTags(ApiTag.Authentication)
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly passkeyService: PasskeyService,
    private readonly phoneSignInCodeService: PhoneSignInCodeService,
  ) {}

  // =========================================================================
  // Sign-In, Bootstrap & Session Lifecycle
  // =========================================================================

  @Post('login')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.login)
  @Endpoint({
    summary: 'Login',
    description: 'Login with username and password and receive a session token.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async login(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() credentials: LoginCredentialDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const trustToken = parseCookie(request.headers.cookie || '')[AuthCookie.TwoFactorTrust];
    const outcome = await this.authService.login(credentials, loginDetails, trustToken);

    if (outcome.twoFactorRequired) {
      return outcome;
    }

    return respondWithCookie(response, outcome, {
      isSecure: loginDetails.isSecure,
      rememberMe: credentials.rememberMe,
      values: buildSessionCookies(outcome.accessToken),
    });
  }

  @Post('login/two-factor')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.twoFactorLogin)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Finish a two-step sign-in',
    description:
      'Send the authenticator code (or a recovery code) for a password sign-in that answered twoFactorRequired, and receive the session token.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  async loginTwoFactor(
    @Res({ passthrough: true }) response: Response,
    @Body() payload: LoginTwoFactorDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const {
      response: loginResponse,
      rememberMe,
      trustToken,
    } = await this.authService.loginTwoFactor(payload, loginDetails);

    return respondWithCookie(response, loginResponse, {
      isSecure: loginDetails.isSecure,
      rememberMe,
      values: buildSessionCookies(loginResponse.accessToken, trustToken),
    });
  }

  @Post('step-up')
  @Authenticated({ permission: false })
  @RemoteSignInExempt()
  @RateLimited(RATE_LIMITS.stepUp)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Answer a verification_required with the authenticator',
    description:
      "A request answered 403 verification_required lists the methods that would complete it. Send the transaction from that answer with an authenticator code (or a recovery code); the session then counts as verified. Cloud's own step-up is answered with a new exchange token instead.",
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  stepUp(
    @Auth() auth: AuthDto,
    @Body() payload: StepUpDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<void> {
    return this.authService.stepUp(auth, payload, loginDetails);
  }

  @Post('admin-sign-up')
  @Authenticated({ public: true, setup: true })
  @RateLimited(RATE_LIMITS.frameleafSetup)
  @Endpoint({
    summary: 'Register admin',
    description: 'Create the first admin user in the system.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  signUpAdmin(@Body() payload: SignUpDto, @GetLoginDetails() details: LoginDetails): Promise<UserAdminResponseDto> {
    return this.authService.adminSignUp(payload, { ip: details.clientIp, via: details.via ?? null });
  }

  @Post('validateToken')
  @PasswordChangeExempt()
  @Authenticated({ permission: false })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Validate access token',
    description: 'Validate the current authorization method is still valid.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  validateAccessToken(): ValidateAccessTokenResponseDto {
    return { authStatus: true };
  }

  @Post('logout')
  @PasswordChangeExempt()
  @Authenticated()
  @RemoteSignInExempt()
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Logout',
    description: 'Logout the current user and invalidate the session token.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Auth() auth: AuthDto,
  ): Promise<LogoutResponseDto> {
    const authType = (request.cookies || {})[AuthCookie.AuthType];
    const outcome = await this.authService.logout(auth, authType);
    return respondWithoutCookie(response, outcome, SESSION_COOKIE_KEYS);
  }

  @Get('status')
  @PasswordChangeExempt()
  @Authenticated({ refreshElevation: false })
  @Endpoint({
    summary: 'Retrieve auth status',
    description:
      'Get information about the current session, including whether the user has a password, and if the session can access locked assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async getAuthStatus(
    @Req() request: Request,
    @Auth() auth: AuthDto,
    @GetLoginDetails() details: LoginDetails,
  ): Promise<AuthStatusResponseDto> {
    const isSecureOrigin = passkeyDetails(request, details).isSecure;
    const [sessionStatus, passkeyStatus] = await Promise.all([
      this.authService.getAuthStatus(auth),
      this.passkeyService.getStatus(auth, request.headers, isSecureOrigin),
    ]);
    return { ...sessionStatus, ...passkeyStatus };
  }

  // =========================================================================
  // Two-Factor Authentication Management
  // =========================================================================

  @Post('two-factor/setup')
  @RateLimited(RATE_LIMITS.twoFactorChange)
  @Authenticated({ permission: Permission.AuthChangePassword })
  @Endpoint({
    summary: 'Start setting up two-step sign-in',
    description:
      'Check the password and create a new authenticator key. Two-step sign-in turns on once a code from it is confirmed.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  setupTwoFactor(@Auth() auth: AuthDto, @Body() payload: TwoFactorPasswordDto): Promise<TwoFactorSetupResponseDto> {
    return this.authService.setupTwoFactor(auth, payload);
  }

  @Post('two-factor/enable')
  @RateLimited(RATE_LIMITS.twoFactorChange)
  @Authenticated({ permission: Permission.AuthChangePassword })
  @Endpoint({
    summary: 'Turn on two-step sign-in',
    description: 'Confirm the new authenticator key with a code. Returns ten recovery codes, shown only this once.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  enableTwoFactor(
    @Auth() auth: AuthDto,
    @Body() payload: TwoFactorCodeDto,
  ): Promise<TwoFactorRecoveryCodesResponseDto> {
    return this.authService.enableTwoFactor(auth, payload);
  }

  @Delete('two-factor')
  @RateLimited(RATE_LIMITS.twoFactorChange)
  @Authenticated({ permission: Permission.AuthChangePassword })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Turn off two-step sign-in',
    description: 'Turn off two-step sign-in with the password and an authenticator or recovery code.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  disableTwoFactor(@Auth() auth: AuthDto, @Body() payload: TwoFactorProofDto): Promise<void> {
    return this.authService.disableTwoFactor(auth, payload);
  }

  @Post('two-factor/move')
  @RateLimited(RATE_LIMITS.twoFactorChange)
  @Authenticated({ permission: Permission.AuthChangePassword })
  @Endpoint({
    summary: 'Start moving two-step sign-in to a new phone',
    description:
      'Check the password and a code from the old phone (or a recovery code) and create the new phone’s key. The old phone works until the move is confirmed.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  startTwoFactorMove(@Auth() auth: AuthDto, @Body() payload: TwoFactorProofDto): Promise<TwoFactorSetupResponseDto> {
    return this.authService.startTwoFactorMove(auth, payload);
  }

  @Post('two-factor/move/confirm')
  @RateLimited(RATE_LIMITS.twoFactorChange)
  @Authenticated({ permission: Permission.AuthChangePassword })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Finish moving two-step sign-in to a new phone',
    description: 'Confirm the new phone with a code from it. Recovery codes and trusted browsers stay.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  confirmTwoFactorMove(@Auth() auth: AuthDto, @Body() payload: TwoFactorCodeDto): Promise<void> {
    return this.authService.confirmTwoFactorMove(auth, payload);
  }

  @Post('two-factor/recovery-codes')
  @RateLimited(RATE_LIMITS.twoFactorChange)
  @Authenticated({ permission: Permission.AuthChangePassword })
  @Endpoint({
    summary: 'Make new recovery codes',
    description: 'Replace every recovery code with ten new ones, shown only this once.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  regenerateRecoveryCodes(
    @Auth() auth: AuthDto,
    @Body() payload: TwoFactorPasswordDto,
  ): Promise<TwoFactorRecoveryCodesResponseDto> {
    return this.authService.regenerateRecoveryCodes(auth, payload);
  }

  // =========================================================================
  // Password & Recovery Links
  // =========================================================================

  @Post('change-password')
  @RateLimited(RATE_LIMITS.login)
  @PasswordChangeExempt()
  @Authenticated({ permission: Permission.AuthChangePassword })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Change password',
    description: 'Change the password of the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  changePassword(@Auth() auth: AuthDto, @Body() payload: ChangePasswordDto): Promise<UserAdminResponseDto> {
    return this.authService.changePassword(auth, payload);
  }

  @Post('password-link/check')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.login)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Check a choose-a-password link',
    description: 'Who an emailed single-use link to choose a password is for, while it can still be used.',
    history: new HistoryBuilder().added('v3.2.1'),
  })
  checkPasswordLink(@Body() payload: PasswordLinkCheckDto): Promise<PasswordLinkCheckResponseDto> {
    return this.authService.checkPasswordLink(payload);
  }

  @Post('password-link')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.login)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Choose a password with a link',
    description:
      'Set the password with an emailed single-use link. The link stops working once used, and every session of the account is signed out.',
    history: new HistoryBuilder().added('v3.2.1'),
  })
  redeemPasswordLink(@Body() payload: PasswordLinkRedeemDto): Promise<void> {
    return this.authService.redeemPasswordLink(payload);
  }

  // =========================================================================
  // PIN Code & Elevated Session Access
  // =========================================================================

  @Post('pin-code')
  @Authenticated({ permission: Permission.PinCodeCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Setup pin code',
    description: 'Setup a new pin code for the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  setupPinCode(@Auth() auth: AuthDto, @Body() payload: PinCodeSetupDto): Promise<void> {
    return this.authService.setupPinCode(auth, payload);
  }

  @Put('pin-code')
  @RateLimited(RATE_LIMITS.login)
  @Authenticated({ permission: Permission.PinCodeUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Change pin code',
    description: 'Change the pin code for the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  changePinCode(@Auth() auth: AuthDto, @Body() payload: PinCodeChangeDto): Promise<void> {
    return this.authService.changePinCode(auth, payload);
  }

  @Delete('pin-code')
  @RateLimited(RATE_LIMITS.login)
  @Authenticated({ permission: Permission.PinCodeDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Reset pin code',
    description: 'Reset the pin code for the current user by providing the account password',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  resetPinCode(@Auth() auth: AuthDto, @Body() payload: PinCodeResetDto): Promise<void> {
    return this.authService.resetPinCode(auth, payload);
  }

  @Post('session/unlock')
  @Authenticated()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Unlock auth session',
    description: 'Temporarily grant the session elevated access to locked assets by providing the correct PIN code.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  unlockAuthSession(@Auth() auth: AuthDto, @Body() payload: SessionUnlockDto): Promise<void> {
    return this.authService.unlockSession(auth, payload);
  }

  @Post('session/lock')
  @Authenticated()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Lock auth session',
    description: 'Remove elevated access to locked assets from the current session.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  lockAuthSession(@Auth() auth: AuthDto): Promise<void> {
    return this.authService.lockSession(auth);
  }

  // =========================================================================
  // Phone App One-Time Sign-In Code (FL-2383)
  // =========================================================================

  @Post('phone-code')
  @Authenticated({ permission: false, sessionOnly: true })
  @RateLimited(RATE_LIMITS.phoneSignInCode)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    operationId: 'createPhoneSignInCode',
    summary: 'Create a one-time phone app sign-in code',
    description:
      'Signed in with a session (never a key), from the home network or one of this server’s own addresses. Makes a single-use code valid for 10 minutes that installs the Frameleaf phone app and signs it in to this account. Only the SHA-256 hash is stored.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  createPhoneSignInCode(
    @Req() request: Request,
    @Auth() auth: AuthDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<PhoneSignInCodeResponseDto> {
    return this.phoneSignInCodeService.createCode(auth, loginDetails, request.headers);
  }

  @Post('phone-code/redeem')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.phoneSignInCodeRedeem)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    operationId: 'redeemPhoneSignInCode',
    summary: 'Sign in with a one-time phone app code',
    description:
      'Public: the single-use code is the proof. Accepted from the home network or one of this server’s own addresses. Trades the code for a new session and consumes it on the first attempt.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  async redeemPhoneSignInCode(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() payload: PhoneSignInCodeRedeemDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<LoginResponseDto> {
    const loginResponse = await this.phoneSignInCodeService.redeemCode(payload, loginDetails, request.headers);
    return respondWithCookie(response, loginResponse, {
      isSecure: loginDetails.isSecure,
      rememberMe: payload.rememberMe,
      values: buildSessionCookies(loginResponse.accessToken),
    });
  }
}
