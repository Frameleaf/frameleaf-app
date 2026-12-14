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

export class UserUpdateMeDto extends createZodDto(UserUpdateMeSchema) {}

export const UserResponseSchema = z
  .object({
    id: z.uuidv4().describe('User ID'),
    name: z.string().describe('User name'),
    email: toEmail.describe('User email'),
    profileImagePath: z.string().describe('Profile image path'),
    avatarColor: UserAvatarColorSchema,
    // TODO: use `isoDatetimeToDate` when using `ZodSerializerDto` on the controllers.
    profileChangedAt: z.string().meta({ format: 'date-time' }).describe('Profile change date'),
  })
  .meta({ id: 'UserResponseDto' });

export class UserResponseDto extends createZodDto(UserResponseSchema) {}

/**
 * FL-156: a person's own Frameleaf supporter key (`FL-I…`), as it is shown again: its kind, the last
 * four symbols and when it was activated. The key itself is never returned. The schema keeps the
 * `UserLicense` id; the shape replaced the previous product key's (a protocol change for the apps).
 */
export const UserSupporterSchema = z
  .object({
    kind: z.literal('individual').describe('Supporter key kind; personal keys are always individual'),
    keyHint: z.string().describe('Last four symbols of the key'),
    activatedAt: isoDatetimeToDate.describe('Activation date'),
  })
  .meta({ id: 'UserLicense' });
export const UserLicenseSchema = UserSupporterSchema;

const emailToAvatarColor = (email: string): UserAvatarColor => {
  const values = Object.values(UserAvatarColor);
  let sum = 0;
  for (const letter of email) {
    sum += letter.codePointAt(0) ?? 0;
  }
  return values[sum % values.length];
};

export const mapUser = (entity: MaybeDehydrated<User | UserAdmin>): UserResponseDto => {
  return {
    id: entity.id,
    email: entity.email,
    name: entity.name,
    profileImagePath: entity.profileImagePath,
    avatarColor: entity.avatarColor ?? emailToAvatarColor(entity.email),
    profileChangedAt: asDateTimeString(entity.profileChangedAt),
  };
};

/**
 * FL-1743: people who share an album or a space are not sent each other's email address. The field stays, empty,
 * because the native apps require it. The avatar colour is still the one their address gives.
 */
export const mapMember = (entity: Parameters<typeof mapUser>[0]): UserResponseDto => ({
  ...mapUser(entity),
  email: '',
});

const UserSearchSchema = z
  .object({
    email: toEmail
      .optional()
      .describe('Find the one account with this full email address; the result keeps the address the caller typed'),
  })
  .meta({ id: 'UserSearchDto' });

/** FL-1871: invite pickers find someone by an address typed in full without the browser holding everyone's. */
export class UserSearchDto extends createZodDto(UserSearchSchema) {}

const UserAdminSearchSchema = z
  .object({
    withDeleted: stringToBool.optional().describe('Include deleted users'),
    id: z.uuidv4().optional().describe('User ID filter'),
  })
  .meta({ id: 'UserAdminSearchDto' });

export class UserAdminSearchDto extends createZodDto(UserAdminSearchSchema) {}

/** FL-814: the account kinds an administrator can choose; responses send the kind as a plain string. */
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
    pinCode: z.string().regex(pinCodeRegex).nullable().optional().describe('PIN code').meta({ example: '123456' }),
    storageLabel: z.string().pipe(sanitizeFilename).nullish().describe('Storage label'),
    quotaSizeInBytes: z.int().min(0).nullish().describe('Storage quota in bytes'),
    shouldChangePassword: z.boolean().optional().describe('Require password change on next login'),
    notify: z.boolean().optional().describe('Send notification email'),
    passwordLink: z
      .boolean()
      .optional()
      .describe(
        'Email the person a single-use link to choose their own password instead of setting one (needs email to be set up and a public address)',
      ),
    isAdmin: z.boolean().optional().describe('Grant admin privileges'),
    accountKind: AccountKindRequestSchema.optional(),
    guardianIds: guardianIdsField.optional(),
    accessEndsAt: accessEndsAtField.nullable().optional(),
  })
  .refine((dto) => !!dto.email || !!dto.username, {
    message: 'Add an email address or a username',
    path: ['email'],
  })
  .meta({ id: 'UserAdminCreateDto' });

export class UserAdminCreateDto extends createZodDto(UserAdminCreateSchema) {}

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
    pinCode: z.string().regex(pinCodeRegex).nullable().optional().describe('PIN code').meta({ example: '123456' }),
    name: z.string().optional().describe('User name'),
    avatarColor: UserAvatarColorSchema.nullish(),
    storageLabel: z.string().pipe(sanitizeFilename).nullish().describe('Storage label'),
    shouldChangePassword: z.boolean().optional().describe('Require password change on next login'),
    quotaSizeInBytes: z.int().min(0).nullish().describe('Storage quota in bytes'),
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

export class UserAdminUpdateDto extends createZodDto(UserAdminUpdateSchema) {}

/** FL-814: a guardian sets their child's password. */
const UserChildPasswordSchema = z
  .object({
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
      .max(1000)
      .describe(`The child's new password (min ${MIN_PASSWORD_LENGTH} characters)`),
  })
  .meta({ id: 'UserChildPasswordDto' });

export class UserChildPasswordDto extends createZodDto(UserChildPasswordSchema) {}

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

export class UserAdminDeleteDto extends createZodDto(UserAdminDeleteSchema) {}

/**
 * FL-76: an administrator revoking one of an account's signed-in devices. `sessionId` alone is
 * not enough to scope the request to the account named in the URL, so the service checks the
 * session actually belongs to `id` before deleting it.
 */
const UserAdminSessionParamSchema = z.object({
  id: z.uuidv4(),
  sessionId: z.uuidv4(),
});

export class UserAdminSessionParamDto extends createZodDto(UserAdminSessionParamSchema) {}

/**
 * FL-76: one page of an account's administrator history, the account detail's Activity tab. Paged
 * newest first: `before` is the id of the last event already shown.
 */
const UserAdminHistorySearchSchema = z.object({
  before: z.uuidv7().optional().describe('Only events older than this event, for paging'),
  take: z.coerce.number().int().min(1).max(200).optional().describe('Page size, 50 by default'),
});

export class UserAdminHistorySearchDto extends createZodDto(UserAdminHistorySearchSchema) {}

/**
 * What an administrator did to an account or one of its libraries. Names and settings only: a
 * password or PIN change is recorded as having happened, never with its value.
 */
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

/**
 * FL-76 (CC-30): whether an account has a Locked PIN, for the administrator's Security tab
 * (`AccountsLibraries.jsx` 1403-1435). Its own admin-only endpoint, never part of a user DTO, and
 * never the PIN or its hash.
 */
const UserAdminPinCodeStateResponseSchema = z
  .object({
    pinCode: z.boolean().describe('Whether the account has a PIN set'),
    twoFactorEnabled: z.boolean().describe('FL-793: whether the account has two-step sign-in on'),
    passkeys: z.int().min(0).describe('FL-836: how many passkeys the account has'),
  })
  .meta({ id: 'UserAdminPinCodeStateResponseDto' });

export class UserAdminPinCodeStateResponseDto extends createZodDto(UserAdminPinCodeStateResponseSchema) {}
export class UserAdminHistoryEventResponseDto extends createZodDto(UserAdminHistoryEventResponseSchema) {}
export class UserAdminHistoryResponseDto extends createZodDto(UserAdminHistoryResponseSchema) {}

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
}).meta({ id: 'UserAdminResponseDto' });

export class UserAdminResponseDto extends createZodDto(UserAdminResponseSchema) {}

const ServerRoleSchema = z
  .enum(ServerRole)
  .describe(
    'Your role on this server. `owner` (the administrator whose Frameleaf account owns this server) and `admin` administer it; `user` has their own library, as does everyone Frameleaf Cloud invited to this server. What others share with you (items, albums, spaces) appears under Spaces.',
  )
  .meta({ id: 'ServerRole' });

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

export class UserMeResponseDto extends createZodDto(UserMeResponseSchema) {}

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

export class UnseenCountResponseDto extends createZodDto(UnseenCountResponseSchema) {}

export function mapUserAdmin(entity: UserAdmin): UserAdminResponseDto {
  const metadata = entity.metadata || [];
  const stored = metadata.find(
    (item): item is UserMetadataItem<UserMetadataKey.License> => item.key === UserMetadataKey.License,
  )?.value;
  // Only a Frameleaf supporter key counts; a stored value of the previous product key is ignored.
  const license = stored && stored.kind === 'individual' && typeof stored.keyHint === 'string' ? stored : undefined;

  return {
    ...mapUser(entity),
    clusterGroupId: entity.clusterGroupId,
    storageLabel: entity.storageLabel,
    shouldChangePassword: entity.shouldChangePassword,
    isAdmin: entity.isAdmin,
    createdAt: entity.createdAt,
    deletedAt: entity.deletedAt,
    updatedAt: entity.updatedAt,
    // TODO(v4): remove the mapping and make `oauthId` nullable
    oauthId: entity.oauthId ?? '',
    quotaSizeInBytes: entity.quotaSizeInBytes,
    quotaUsageInBytes: entity.quotaUsageInBytes,
    username: entity.username ?? null,
    uploadsPaused: entity.uploadsPaused ?? false,
    accountKind: entity.accountKind ?? 'standard',
    accessEndsAt: entity.accessEndsAt ?? null,
    guardianIds: entity.guardianIds ?? [],
    // FL-721: whether it is on, nothing else (spec §10)
    lockedEncryption: entity.lockedEncryption ?? false,
    status: entity.status,
    license: license
      ? { kind: 'individual', keyHint: license.keyHint, activatedAt: new Date(license.activatedAt) }
      : null,
  };
}
