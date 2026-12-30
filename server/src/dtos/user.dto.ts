import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { MaybeDehydrated, UserMetadataItem } from 'src/types.js';
import { User, UserAdmin } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { MIN_PASSWORD_LENGTH, confirmationField, pinCodeRegex } from 'src/dtos/auth.dto.js';
import {
  AdminAuditActionSchema,
  ServerRole,
  UserAvatarColor,
  UserAvatarColorSchema,
  UserMetadataKey,
  UserStatusSchema,
} from 'src/enum.js';
import { ACCOUNT_KINDS } from 'src/utils/account-kind.js';
import { asDateTimeString } from 'src/utils/date.js';
import { isoDatetimeToDate, sanitizeFilename, stringToBool, toEmail, toUsername } from 'src/validation.js';

// ============================================================================
// Reusable Field Builders
// ============================================================================

const pinCodeInputField = () =>
  z.string().regex(pinCodeRegex).nullable().optional().describe('PIN code').meta({ example: '123456' });
const storageLabelField = () => z.string().pipe(sanitizeFilename).nullish().describe('Storage label');
const quotaSizeInputField = () => z.int().min(0).nullish().describe('Storage quota in bytes');

const AccountKindRequestSchema = z
  .enum(ACCOUNT_KINDS)
  .describe(
    'standard, child (guardians receive their photos; no public links, Frameleaf Cloud sign-in or partners other than guardians) or guest (starts with uploads paused and no space; can have an end date)',
  );

const guardianIdsField = z
  .array(z.uuidv4())
  .max(20)
  .describe("A child account's guardians: adults (not child accounts) who receive the child's photos as partners");

const accessEndsAtField = isoDatetimeToDate.describe(
  'When access ends: from then the account cannot sign in, and its library stays. Set a later date or null to extend it',
);

const ServerRoleSchema = z
  .enum(ServerRole)
  .describe(
    'Your role on this server. `owner` (the administrator whose Frameleaf account owns this server) and `admin` administer it; `user` has their own library, as does everyone Frameleaf Cloud invited to this server. What others share with you (items, albums, spaces) appears under Spaces.',
  )
  .meta({ id: 'ServerRole' });

// ============================================================================
// Self-Service User & Supporter Schemas
// ============================================================================

export const UserUpdateMeSchema = z
  .object({
    email: toEmail.optional().describe('User email'),
    password: z
      .string()
      .optional()
      .describe('User password (deprecated, use change password endpoint)')
      .meta({ deprecated: true }),
    name: z.string().optional().describe('User name'),
    avatarColor: UserAvatarColorSchema.nullish(),
  })
  .meta({ id: 'UserUpdateMeDto' });

export const UserResponseSchema = z
  .object({
    id: z.uuidv4().describe('User ID'),
    name: z.string().describe('User name'),
    email: toEmail.describe('User email'),
    profileImagePath: z.string().describe('Profile image path'),
    avatarColor: UserAvatarColorSchema,
    profileChangedAt: z.string().meta({ format: 'date-time' }).describe('Profile change date'),
  })
  .meta({ id: 'UserResponseDto' });

export const UserChildResponseSchema = UserResponseSchema.extend({
  username: z
    .string()
    .nullable()
    .optional()
    .describe("The child's sign-in name, when the account has one; email is an empty string when there is no email"),
}).meta({ id: 'UserChildResponseDto' });

/** Personal supporter key metadata exposed on user records (the full key is never returned). */
export const UserSupporterSchema = z
  .object({
    kind: z.literal('individual').describe('Supporter key kind; personal keys are always individual'),
    keyHint: z.string().describe('Last four symbols of the key'),
    activatedAt: isoDatetimeToDate.describe('Activation date'),
  })
  .meta({ id: 'UserLicense' });

export const UserLicenseSchema = UserSupporterSchema;

const UserSearchSchema = z
  .object({
    email: toEmail
      .optional()
      .describe('Find the one account with this full email address; the result keeps the address the caller typed'),
  })
  .meta({ id: 'UserSearchDto' });

const UserChildPasswordSchema = z
  .object({
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
      .max(1000)
      .describe(`The child's new password (min ${MIN_PASSWORD_LENGTH} characters)`),
  })
  .meta({ id: 'UserChildPasswordDto' });

const UnseenCountResponseSchema = z
  .object({
    count: z
      .int()
      .min(0)
      .describe(
        'Photos, videos and comments other people added to your shared spaces since you last marked each one visited',
      ),
  })
  .meta({ id: 'UnseenCountResponseDto' });

// ============================================================================
// Admin User Management & Audit Schemas
// ============================================================================

const UserAdminSearchSchema = z
  .object({
    withDeleted: stringToBool.optional().describe('Include deleted users'),
    id: z.uuidv4().optional().describe('User ID filter'),
  })
  .meta({ id: 'UserAdminSearchDto' });

export const UserAdminCreateSchema = z
  .object({
    email: toEmail
      .optional()
      .describe('User email; optional when a username is given (FL-790)')
      .meta({ example: 'testuser@email.com' }),
    username: toUsername
      .optional()
      .describe(
        'Sign-in name, unique ignoring case and without @; needed when there is no email. An account without email needs a password of at least 8 characters',
      ),
    password: z.string().describe('User password'),
    name: z.string().describe('User name'),
    avatarColor: UserAvatarColorSchema.nullish(),
    pinCode: pinCodeInputField(),
    storageLabel: storageLabelField(),
    quotaSizeInBytes: quotaSizeInputField(),
    shouldChangePassword: z.boolean().optional().describe('Require password change on next login'),
    notify: z.boolean().optional().describe('Send notification email'),
    passwordLink: z
      .boolean()
      .optional()
      .describe(
        'Email the person a single-use link to choose their own password instead of setting one (needs email to be set up and a public address)',
      ),
    returnPasswordLink: z
      .boolean()
      .optional()
      .describe(
        'FL-2382: Create a single-use link (valid 7 days) for the person to choose their own password and return it in the response instead of emailing it. Works on a home address without email set up.',
      ),
    isAdmin: z.boolean().optional().describe('Grant admin privileges'),
    accountKind: AccountKindRequestSchema.optional(),
    guardianIds: guardianIdsField.optional(),
    accessEndsAt: accessEndsAtField.nullable().optional(),
  })
  .refine((dto) => Boolean(dto.email || dto.username), {
    message: 'Add an email address or a username',
    path: ['email'],
  })
  .meta({ id: 'UserAdminCreateDto' });

const UserAdminUpdateSchema = z
  .object({
    email: toEmail
      .nullable()
      .optional()
      .describe('User email; null removes it from an account that has a username (FL-790)'),
    username: toUsername
      .nullable()
      .optional()
      .describe('Sign-in name, unique ignoring case and without @; null removes it from an account that has an email'),
    password: z.string().optional().describe('User password'),
    pinCode: pinCodeInputField(),
    name: z.string().optional().describe('User name'),
    avatarColor: UserAvatarColorSchema.nullish(),
    storageLabel: storageLabelField(),
    shouldChangePassword: z.boolean().optional().describe('Require password change on next login'),
    quotaSizeInBytes: quotaSizeInputField(),
    isAdmin: z.boolean().optional().describe('Grant admin privileges'),
    uploadsPaused: z
      .boolean()
      .optional()
      .describe('Pause new uploads: what the person has stays, and nothing new can be added until this is turned off'),
    accountKind: AccountKindRequestSchema.optional(),
    guardianIds: guardianIdsField.optional(),
    accessEndsAt: accessEndsAtField.nullable().optional(),
  })
  .meta({ id: 'UserAdminUpdateDto' });

const UserAdminDeleteSchema = z
  .object({
    force: z.boolean().optional().describe('Force delete even if user has assets'),
    confirmEmail: z
      .string()
      .trim()
      .max(320)
      .optional()
      .describe(
        "The account's email as the administrator typed it to confirm; when sent, the delete is refused unless it matches (case-insensitive)",
      )
      .meta(new HistoryBuilder().added('v3.2.0').getExtensions()),
    confirmation: confirmationField,
  })
  .meta({ id: 'UserAdminDeleteDto' });

const UserAdminSessionParamSchema = z.object({
  id: z.uuidv4(),
  sessionId: z.uuidv4(),
});

const UserAdminHistorySearchSchema = z.object({
  before: z.uuidv7().optional().describe('Only events older than this event, for paging'),
  take: z.coerce.number().int().min(1).max(200).optional().describe('Page size, 50 by default'),
});

const UserAdminHistoryEventResponseSchema = z
  .object({
    id: z.uuidv7().describe('Event ID'),
    action: AdminAuditActionSchema,
    subject: z.string().describe("The account's or library's name at the time"),
    detail: z
      .string()
      .nullable()
      .describe(
        'What the action carries: a quota in bytes, a storage label, a recovery period in days, a device name or the changed preference sections; null otherwise',
      ),
    libraryId: z
      .uuidv4()
      .nullable()
      .describe('The library a library event is about; null for account events and once the library is gone'),
    actorId: z.uuidv4().nullable().describe('The administrator who did it; null once that account is gone'),
    actorName: z.string().nullable().describe("That administrator's name; null once that account is gone"),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When it happened'),
  })
  .meta({ id: 'UserAdminHistoryEventResponseDto' });

const UserAdminHistoryResponseSchema = z
  .object({
    events: z.array(UserAdminHistoryEventResponseSchema).describe('Newest first'),
    hasMore: z.boolean().describe('True when older events exist beyond this page'),
  })
  .meta({ id: 'UserAdminHistoryResponseDto' });

const UserAdminPinCodeStateResponseSchema = z
  .object({
    pinCode: z.boolean().describe('Whether the account has a PIN set'),
    twoFactorEnabled: z.boolean().describe('FL-793: whether the account has two-step sign-in on'),
    passkeys: z.int().min(0).describe('FL-836: how many passkeys the account has'),
  })
  .meta({ id: 'UserAdminPinCodeStateResponseDto' });

export const UserAdminResponseSchema = UserResponseSchema.extend({
  clusterGroupId: z
    .uuidv4()
    .describe('Cluster group the user is a member of')
    .meta(new HistoryBuilder().added('v3.2.0').getExtensions()),
  storageLabel: z.string().nullable().describe('Storage label'),
  shouldChangePassword: z.boolean().describe('Require password change on next login'),
  isAdmin: z.boolean().describe('Is admin user'),
  createdAt: isoDatetimeToDate.describe('Creation date'),
  deletedAt: isoDatetimeToDate.nullable().describe('Deletion date'),
  updatedAt: isoDatetimeToDate.describe('Last update date'),
  oauthId: z.string().describe('OAuth ID'),
  quotaSizeInBytes: z.int().min(0).nullable().describe('Storage quota in bytes'),
  quotaUsageInBytes: z.int().min(0).nullable().describe('Storage usage in bytes'),
  username: z
    .string()
    .nullable()
    .optional()
    .describe(
      'FL-790: the sign-in name, when the account has one; `email` is an empty string for an account without email',
    ),
  uploadsPaused: z.boolean().describe('New uploads are paused for this person'),
  accountKind: z
    .string()
    .optional()
    .describe('FL-814: standard, child or guest. A plain string: treat a value you do not know as standard'),
  accessEndsAt: isoDatetimeToDate
    .nullable()
    .optional()
    .describe('FL-814: when access ends; after it the account cannot sign in. Null for no end'),
  guardianIds: z.array(z.uuidv4()).optional().describe("FL-814: a child account's guardians; empty for other accounts"),
  status: UserStatusSchema,
  license: UserLicenseSchema.nullable(),
  lockedEncryption: z
    .boolean()
    .describe('Whether this person has Locked encryption on; their PIN can’t be cleared or changed then')
    .meta(new HistoryBuilder().added('v3.2.0').getExtensions()),
  passwordLink: z
    .string()
    .optional()
    .describe(
      'FL-2382: Single-use link to choose a password, returned only when created with returnPasswordLink; only its hash is stored',
    ),
  passwordLinkExpiresAt: z
    .string()
    .meta({ format: 'date-time' })
    .optional()
    .describe('FL-2382: When the returned single-use password link expires'),
}).meta({ id: 'UserAdminResponseDto' });

const UserAdminPasswordLinkResponseSchema = z
  .object({
    link: z
      .string()
      .describe(
        'Single-use link (valid 7 days) to choose a password: full URL when a public address is configured, otherwise a relative path for the home address',
      ),
    expiresAt: z.string().meta({ format: 'date-time' }).describe('When this setup link expires'),
  })
  .meta({ id: 'UserAdminPasswordLinkResponseDto' });

const UserMeResponseSchema = UserAdminResponseSchema.extend({
  serverRole: ServerRoleSchema.meta(new HistoryBuilder().added('v3').getExtensions()),
  canUpload: z
    .boolean()
    .describe(
      'Whether you may upload to this server, so an app shows backup ("this phone backs up here") only where it is true: false only for an API key without asset.upload',
    )
    .meta(new HistoryBuilder().added('v3').getExtensions()),
  passwordChangeRequired: z
    .boolean()
    .optional()
    .describe(
      'True while this password sign-in can only choose the new password an administrator required. Reading the account and signing out still work; every other request is refused (403, code password_change_required)',
    )
    .meta(new HistoryBuilder().added('v3').getExtensions()),
}).meta({ id: 'UserMeResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class UserUpdateMeDto extends createZodDto(UserUpdateMeSchema) {}
export class UserResponseDto extends createZodDto(UserResponseSchema) {}
export class UserChildResponseDto extends createZodDto(UserChildResponseSchema) {}
export class UserSearchDto extends createZodDto(UserSearchSchema) {}
export class UserAdminSearchDto extends createZodDto(UserAdminSearchSchema) {}
export class UserAdminCreateDto extends createZodDto(UserAdminCreateSchema) {}
export class UserAdminUpdateDto extends createZodDto(UserAdminUpdateSchema) {}
export class UserChildPasswordDto extends createZodDto(UserChildPasswordSchema) {}
export class UserAdminDeleteDto extends createZodDto(UserAdminDeleteSchema) {}
export class UserAdminSessionParamDto extends createZodDto(UserAdminSessionParamSchema) {}
export class UserAdminHistorySearchDto extends createZodDto(UserAdminHistorySearchSchema) {}
export class UserAdminPinCodeStateResponseDto extends createZodDto(UserAdminPinCodeStateResponseSchema) {}
export class UserAdminHistoryEventResponseDto extends createZodDto(UserAdminHistoryEventResponseSchema) {}
export class UserAdminHistoryResponseDto extends createZodDto(UserAdminHistoryResponseSchema) {}
export class UserAdminResponseDto extends createZodDto(UserAdminResponseSchema) {}
export class UserAdminPasswordLinkResponseDto extends createZodDto(UserAdminPasswordLinkResponseSchema) {}
export class UserMeResponseDto extends createZodDto(UserMeResponseSchema) {}
export class UnseenCountResponseDto extends createZodDto(UnseenCountResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

const AVATAR_COLORS = Object.values(UserAvatarColor);

function deriveAvatarColor(email: string): UserAvatarColor {
  let codePointTotal = 0;
  for (const char of email) {
    codePointTotal += char.codePointAt(0) ?? 0;
  }
  return AVATAR_COLORS[codePointTotal % AVATAR_COLORS.length];
}

export const mapUser = (entity: MaybeDehydrated<User | UserAdmin>): UserResponseDto => ({
  id: entity.id,
  email: entity.email,
  name: entity.name,
  profileImagePath: entity.profileImagePath,
  avatarColor: entity.avatarColor ?? deriveAvatarColor(entity.email),
  profileChangedAt: asDateTimeString(entity.profileChangedAt),
});

export const mapChildUser = (entity: MaybeDehydrated<User & { username?: string | null }>): UserChildResponseDto => ({
  ...mapUser(entity),
  username: entity.username ?? null,
});

/** Shared album/space members keep the email field as empty string while preserving email-derived avatar color. */
export const mapMember = (entity: Parameters<typeof mapUser>[0]): UserResponseDto => ({
  ...mapUser(entity),
  email: '',
});

function extractSupporterLicense(metadata: UserAdmin['metadata']): UserAdminResponseDto['license'] {
  const licenseEntry = (metadata ?? []).find(
    (item): item is UserMetadataItem<UserMetadataKey.License> => item.key === UserMetadataKey.License,
  )?.value;

  if (!licenseEntry || licenseEntry.kind !== 'individual' || typeof licenseEntry.keyHint !== 'string') {
    return null;
  }

  return {
    kind: 'individual',
    keyHint: licenseEntry.keyHint,
    activatedAt: new Date(licenseEntry.activatedAt),
  };
}

export function mapUserAdmin(entity: UserAdmin): UserAdminResponseDto {
  return {
    ...mapUser(entity),
    clusterGroupId: entity.clusterGroupId,
    storageLabel: entity.storageLabel,
    shouldChangePassword: entity.shouldChangePassword,
    isAdmin: entity.isAdmin,
    createdAt: entity.createdAt,
    deletedAt: entity.deletedAt,
    updatedAt: entity.updatedAt,
    oauthId: entity.oauthId ?? '',
    quotaSizeInBytes: entity.quotaSizeInBytes,
    quotaUsageInBytes: entity.quotaUsageInBytes,
    username: entity.username ?? null,
    uploadsPaused: entity.uploadsPaused ?? false,
    accountKind: entity.accountKind ?? 'standard',
    accessEndsAt: entity.accessEndsAt ?? null,
    guardianIds: entity.guardianIds ?? [],
    lockedEncryption: entity.lockedEncryption ?? false,
    status: entity.status,
    license: extractSupporterLicense(entity.metadata),
  };
}
