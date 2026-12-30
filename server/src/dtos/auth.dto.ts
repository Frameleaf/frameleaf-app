import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { ConnectAccessPolicy } from 'src/utils/connect-policy.js';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { AuthApiKey, AuthSession, AuthSharedLink, AuthUser, UserAdmin } from 'src/database.js';
import { AuthCookie, UserMetadataKey } from 'src/enum.js';
import { UserMetadataItem } from 'src/types.js';
import { toEmail, toEmailOrUsername } from 'src/validation.js';

// ============================================================================
// Constants & Request Context Types
// ============================================================================

export const pinCodeRegex = /^\d{6}$/;
export const MIN_PASSWORD_LENGTH = 8;

export type CookieResponse = {
  isSecure: boolean;
  rememberMe?: boolean;
  values: Array<{ key: AuthCookie; value: string | null }>;
};

export type AuthOAuthApp = {
  grantId: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  /** Optional RFC 8707 resource target bound to the grant. */
  resource: string | null;
  accessPolicy?: ConnectAccessPolicy | null;
  policyRevision?: number;
};

export type AuthDto = {
  user: AuthUser;
  /** Durable internal worker authority; never populated from external requests. */
  system?: true;
  apiKey?: AuthApiKey;
  oauthApp?: AuthOAuthApp;
  sharedLink?: AuthSharedLink;
  session?: AuthSession;
  /** FL-2038: scoped non-elevatable grant for Desktop Keep offline and Offline albums. */
  desktopOfflineGrant?: true;
  hideNsfwAssets?: boolean;
  hiddenContent?: HiddenContentFilter;
  suppressedContent?: HiddenContentFilter;
};

// ============================================================================
// Reusable Credential & Verification Fields
// ============================================================================

const chosenPasswordField = (label: string) =>
  z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
    .describe(`${label} (min ${MIN_PASSWORD_LENGTH} characters)`);

const totpCodeField = z.string().regex(pinCodeRegex).describe('The 6-digit code from the authenticator app');
const recoveryCodeField = z.string().min(1).max(32).describe('One of the recovery codes, as written down');
const recentSignInPasswordField = () =>
  z
    .string()
    .optional()
    .describe('The account password; may be left out within 10 minutes of a Frameleaf or passkey sign-in');

const stepsField = z
  .boolean()
  .optional()
  .describe('Answer in sign-in steps: status "done" with the session, or "next" with a transaction and methods');

export const confirmationField = z
  .object({
    password: z.string().max(1000).optional().describe('The account password'),
    code: z.string().regex(pinCodeRegex).optional().describe('The 6-digit code from the authenticator app'),
    recoveryCode: z.string().min(1).max(32).optional().describe('A recovery code, instead of code'),
  })
  .optional()
  .describe(
    'Confirm it’s you. Not needed within 10 minutes of a Frameleaf or passkey sign-in; otherwise the password, and the authenticator code when the account has one',
  );

export const capabilitiesField = z
  .array(z.string().max(64))
  .max(16)
  .optional()
  .describe(
    'What this client can do; "verification" means it can answer verification_required; "password_change" means it can ask for the new password an administrator required, and without it such a password sign-in is refused with 403 password_change_required (default: none). Send it on every request that can create a session, including the two-step completion (POST /auth/login/two-factor), or as the X-Frameleaf-Capabilities header; without it the session is recorded as an older-app session.',
  );

// ============================================================================
// Login, Sign-Up, Session & Password Schemas
// ============================================================================

const LoginCredentialSchema = z
  .object({
    email: toEmailOrUsername
      .describe('User email, or the account username (FL-790: a value without @ is a username)')
      .meta({ example: 'testuser@email.com' }),
    password: z.string().describe('User password').meta({ example: 'password' }),
    rememberMe: z
      .boolean()
      .optional()
      .describe('Persist authentication cookies across browser sessions (default true)'),
    capabilities: capabilitiesField,
    steps: stepsField,
    twoFactor: z
      .boolean()
      .optional()
      .describe(
        'FL-793: this client can show the two-step code step. Without it, an account with two-step sign-in is refused (403, code two_factor_required) instead of answered with twoFactorRequired.',
      ),
  })
  .meta({ id: 'LoginCredentialDto' });

const LoginResponseSchema = z
  .object({
    accessToken: z.string().describe('Access token'),
    userId: z.uuidv4().describe('User ID'),
    userEmail: toEmail.describe('User email'),
    name: z.string().describe('User name'),
    profileImagePath: z.string().describe('Profile image path'),
    isAdmin: z.boolean().describe('Is admin user'),
    shouldChangePassword: z.boolean().describe('Should change password'),
    isOnboarded: z.boolean().describe('Is onboarded'),
    twoFactorRequired: z
      .boolean()
      .optional()
      .describe(
        'FL-793: the password was right and the account uses two-step sign-in. No session was created and accessToken is empty: send the code to POST /auth/login/two-factor with twoFactorToken.',
      ),
    twoFactorToken: z
      .string()
      .optional()
      .describe('FL-793: proves the password step for five minutes; send it with the code'),
    status: z
      .enum(['done', 'next'])
      .meta({ id: 'SignInStepStatus' })
      .optional()
      .describe('Sign in in steps (sent when the request had steps: true): done, or next with a transaction'),
    transaction: z
      .string()
      .optional()
      .describe(
        'Sign in in steps: with status next, send it with the proof to POST /auth/login/two-factor as twoFactorToken',
      ),
    methods: z
      .array(z.enum(['totp', 'recovery_code', 'email_code', 'password', 'passkey']).meta({ id: 'SignInStepMethod' }))
      .optional()
      .describe('Sign in in steps: with status next, what would complete the step, most preferred first'),
  })
  .meta({ id: 'LoginResponseDto' });

const LogoutResponseSchema = z
  .object({
    successful: z.boolean().describe('Logout successful'),
    redirectUri: z.string().describe('Redirect URI'),
  })
  .meta({ id: 'LogoutResponseDto' });

const SignUpSchema = LoginCredentialSchema.omit({ rememberMe: true, twoFactor: true, capabilities: true, steps: true })
  .extend({
    email: toEmail.describe('User email').meta({ example: 'testuser@email.com' }),
    name: z.string().describe('User name').meta({ example: 'Admin' }),
  })
  .meta({ id: 'SignUpDto' });

const ChangePasswordSchema = z
  .object({
    password: z
      .string()
      .describe('Current password, or empty when setting the linked owner’s first local password')
      .meta({ example: 'password' }),
    newPassword: chosenPasswordField('New password').meta({ example: 'password' }),
    invalidateSessions: z.boolean().default(true).optional().describe('Invalidate all other sessions'),
  })
  .meta({ id: 'ChangePasswordDto' });

const PasswordLinkCheckSchema = z
  .object({
    token: z.string().min(1).max(200).describe('The token from the emailed link'),
  })
  .meta({ id: 'PasswordLinkCheckDto' });

const PasswordLinkCheckResponseSchema = z
  .object({
    name: z.string().describe('Name of the person the link is for'),
    email: z.string().describe('The email address they sign in with'),
  })
  .meta({ id: 'PasswordLinkCheckResponseDto' });

const PasswordLinkRedeemSchema = PasswordLinkCheckSchema.extend({
  newPassword: chosenPasswordField('The password they chose').meta({ example: 'password' }),
}).meta({ id: 'PasswordLinkRedeemDto' });

const ValidateAccessTokenResponseSchema = z
  .object({
    authStatus: z.boolean().describe('Authentication status'),
  })
  .meta({ id: 'ValidateAccessTokenResponseDto' });

const AuthStatusResponseSchema = z
  .object({
    pinCode: z.boolean().describe('Has PIN code set'),
    password: z.boolean().describe('Has password set'),
    localPasswordRequired: z
      .boolean()
      .optional()
      .describe('This freshly signed-in owner needs to set their first local password'),
    isElevated: z.boolean().describe('Is elevated session'),
    expiresAt: z.string().optional().describe('Session expiration date'),
    pinExpiresAt: z.string().optional().describe('PIN expiration date'),
    twoFactorEnabled: z.boolean().describe('FL-793: two-step sign-in is on'),
    recoveryCodesRemaining: z.int().min(0).describe('FL-793: unused recovery codes (0 when two-step sign-in is off)'),
    passkeysAvailable: z
      .boolean()
      .describe('FL-836: passkeys can be added and used at the address this request was sent to'),
    hasPasskeys: z.boolean().describe('FL-836: the account has at least one passkey'),
  })
  .meta({ id: 'AuthStatusResponseDto' });

// ============================================================================
// Two-Factor, Step-Up & PIN Code Schemas
// ============================================================================

const LoginTwoFactorSchema = z
  .object({
    twoFactorToken: z.string().min(1).max(1000).describe('twoFactorToken from POST /auth/login'),
    code: totpCodeField.optional(),
    recoveryCode: recoveryCodeField.optional(),
    trustDevice: z.boolean().optional().describe('Skip the code step in this browser for 30 days'),
    capabilities: capabilitiesField,
    steps: stepsField,
  })
  .meta({ id: 'LoginTwoFactorDto' });

const StepUpSchema = z
  .object({
    transaction: z.string().min(1).max(4000).describe('transaction from the verification_required answer'),
    code: totpCodeField.optional(),
    recoveryCode: recoveryCodeField.optional(),
  })
  .meta({ id: 'StepUpDto' });

const TwoFactorPasswordSchema = z
  .object({
    password: recentSignInPasswordField(),
  })
  .meta({ id: 'TwoFactorPasswordDto' });

const TwoFactorSetupResponseSchema = z
  .object({
    secret: z.string().describe('The key to type into an authenticator app (base32)'),
    otpauthUri: z.string().describe('otpauth:// address to show as a QR code'),
  })
  .meta({ id: 'TwoFactorSetupResponseDto' });

const TwoFactorCodeSchema = z
  .object({
    code: totpCodeField,
  })
  .meta({ id: 'TwoFactorCodeDto' });

const TwoFactorRecoveryCodesResponseSchema = z
  .object({
    recoveryCodes: z.array(z.string()).describe('Ten one-time recovery codes, shown only now'),
  })
  .meta({ id: 'TwoFactorRecoveryCodesResponseDto' });

const TwoFactorProofSchema = z
  .object({
    password: recentSignInPasswordField(),
    code: totpCodeField.optional(),
    recoveryCode: recoveryCodeField.optional(),
  })
  .meta({ id: 'TwoFactorProofDto' });

const PinCodeSetupSchema = z
  .object({
    pinCode: z.string().regex(pinCodeRegex).describe('PIN code (6 digits)').meta({ example: '123456' }),
  })
  .meta({ id: 'PinCodeSetupDto' });

const PinCodeResetSchema = z.object({
  pinCode: z
    .string()
    .regex(pinCodeRegex)
    .optional()
    .describe('Current PIN code (6 digits)')
    .meta({ example: '123456' }),
  password: z
    .string()
    .optional()
    .describe('User password (required if PIN code is not provided)')
    .meta({ example: 'password' }),
});

const SessionUnlockSchema = PinCodeResetSchema.meta({ id: 'SessionUnlockDto' });

const PinCodeChangeSchema = PinCodeResetSchema.extend({
  newPinCode: z.string().regex(pinCodeRegex).describe('New PIN code (6 digits)'),
}).meta({ id: 'PinCodeChangeDto' });

// ============================================================================
// OAuth Schemas
// ============================================================================

export const OAuthCallbackSchema = z
  .object({
    url: z.string().min(1).describe('OAuth callback URL'),
    rememberMe: z
      .boolean()
      .optional()
      .describe('Persist authentication cookies across browser sessions (default true)'),
    state: z.string().optional().describe('OAuth state parameter'),
    codeVerifier: z.string().optional().describe('OAuth code verifier (PKCE)'),
    capabilities: capabilitiesField,
  })
  .meta({ id: 'OAuthCallbackDto' });

const OAuthConfigSchema = z
  .object({
    redirectUri: z.string().describe('OAuth redirect URI'),
    state: z.string().optional().describe('OAuth state parameter'),
    codeChallenge: z.string().optional().describe('OAuth code challenge (PKCE)'),
    reauthenticate: z
      .boolean()
      .optional()
      .describe(
        "The administrator's own provider only: ask it to authenticate the person again now (max_age=0), so the sign-in counts as recent, for example to set up Two-Step Verification on an account with no password",
      ),
    verified: z
      .boolean()
      .optional()
      .describe(
        'Sign in with Frameleaf only: ask Frameleaf for a passkey or two steps before it returns (acr_values verified)',
      ),
  })
  .meta({ id: 'OAuthConfigDto' });

const OAuthAuthorizeResponseSchema = z
  .object({
    url: z.string().describe('OAuth authorization URL'),
  })
  .meta({ id: 'OAuthAuthorizeResponseDto' });

const OAuthBackchannelLogoutSchema = z
  .object({
    logout_token: z.string().describe('OAuth logout token'),
  })
  .meta({ id: 'OAuthBackchannelLogoutDto' });

const OAuthCheckSchema = z
  .object({
    issuerUrl: z.url().describe('The provider address (issuer URL)'),
    clientId: z.string().min(1).describe('Client ID given by the provider'),
    clientSecret: z.string().optional().describe('Client secret; empty to use the saved one'),
    allowInsecureRequests: z.boolean().optional().describe('Allow a provider without a valid certificate'),
  })
  .meta({ id: 'OAuthCheckDto' });

const OAuthCheckResponseSchema = z
  .object({
    ok: z.boolean().describe('Whether the provider answered'),
    issuer: z.string().nullable().describe('The issuer the provider names, when it answered'),
    error: z.string().nullable().describe('Why the check failed, when it did'),
  })
  .meta({ id: 'OAuthCheckResponseDto' });

const PhoneSignInCodeResponseSchema = z
  .object({
    code: z.string().describe('Single-use sign-in code for the Frameleaf phone app, valid for 10 minutes'),
    expiresAt: z.string().describe('ISO timestamp when the code stops working'),
    expiresInSeconds: z.number().int().positive().describe('Seconds from issuance until the code stops working'),
    serverUrl: z
      .string()
      .nullable()
      .describe('Address of this server included in the phone app link, or null when the server knows none'),
    url: z
      .string()
      .nullable()
      .describe('Full https://frameleaf.app/get#server=…&code=… link to open or scan on the phone, or null'),
  })
  .meta({ id: 'PhoneSignInCodeResponseDto' });

const PhoneSignInCodeRedeemSchema = z
  .object({
    code: z.string().min(1).max(256).describe('The single-use phone sign-in code from setup or Settings'),
    rememberMe: z.boolean().optional().describe('Keep the session across browser restarts (default: true)'),
    capabilities: capabilitiesField,
  })
  .meta({ id: 'PhoneSignInCodeRedeemDto' });

// ============================================================================
// DTO Classes & Mappers
// ============================================================================

export class LoginCredentialDto extends createZodDto(LoginCredentialSchema) {}
export class LoginResponseDto extends createZodDto(LoginResponseSchema) {}
export class LogoutResponseDto extends createZodDto(LogoutResponseSchema) {}
export class SignUpDto extends createZodDto(SignUpSchema) {}
export class ChangePasswordDto extends createZodDto(ChangePasswordSchema) {}
export class PasswordLinkCheckDto extends createZodDto(PasswordLinkCheckSchema) {}
export class PasswordLinkCheckResponseDto extends createZodDto(PasswordLinkCheckResponseSchema) {}
export class PasswordLinkRedeemDto extends createZodDto(PasswordLinkRedeemSchema) {}
export class StepUpDto extends createZodDto(StepUpSchema) {}
export class LoginTwoFactorDto extends createZodDto(LoginTwoFactorSchema) {}
export class TwoFactorPasswordDto extends createZodDto(TwoFactorPasswordSchema) {}
export class TwoFactorSetupResponseDto extends createZodDto(TwoFactorSetupResponseSchema) {}
export class TwoFactorCodeDto extends createZodDto(TwoFactorCodeSchema) {}
export class TwoFactorRecoveryCodesResponseDto extends createZodDto(TwoFactorRecoveryCodesResponseSchema) {}
export class TwoFactorProofDto extends createZodDto(TwoFactorProofSchema) {}
export class PinCodeSetupDto extends createZodDto(PinCodeSetupSchema) {}
export class PinCodeResetDto extends createZodDto(PinCodeResetSchema) {}
export class SessionUnlockDto extends createZodDto(SessionUnlockSchema) {}
export class PinCodeChangeDto extends createZodDto(PinCodeChangeSchema) {}
export class ValidateAccessTokenResponseDto extends createZodDto(ValidateAccessTokenResponseSchema) {}
export class OAuthCallbackDto extends createZodDto(OAuthCallbackSchema) {}
export class OAuthCheckDto extends createZodDto(OAuthCheckSchema) {}
export class OAuthCheckResponseDto extends createZodDto(OAuthCheckResponseSchema) {}
export class OAuthConfigDto extends createZodDto(OAuthConfigSchema) {}
export class OAuthAuthorizeResponseDto extends createZodDto(OAuthAuthorizeResponseSchema) {}
export class OAuthBackchannelLogoutDto extends createZodDto(OAuthBackchannelLogoutSchema) {}
export class AuthStatusResponseDto extends createZodDto(AuthStatusResponseSchema) {}
export class PhoneSignInCodeResponseDto extends createZodDto(PhoneSignInCodeResponseSchema) {}
export class PhoneSignInCodeRedeemDto extends createZodDto(PhoneSignInCodeRedeemSchema) {}

export function mapLoginResponse(entity: UserAdmin, accessToken: string): LoginResponseDto {
  const onboarding = entity.metadata.find(
    (entry): entry is UserMetadataItem<UserMetadataKey.Onboarding> => entry.key === UserMetadataKey.Onboarding,
  )?.value;

  return {
    accessToken,
    userId: entity.id,
    userEmail: entity.email,
    name: entity.name,
    isAdmin: entity.isAdmin,
    profileImagePath: entity.profileImagePath,
    shouldChangePassword: entity.shouldChangePassword,
    isOnboarded: onboarding?.isOnboarded ?? false,
  };
}
