import * as sql from '@frameleaf/sql-tools';
import type { ColumnType } from 'kysely';
import * as schema from 'src/decorators.js';
import { UserAvatarColor, UserStatus } from 'src/enum.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { ClusterGroupTable } from 'src/schema/tables/cluster-group.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.user_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

const UPDATED_AT_ID_INDEX: sql.IndexOptions = {
  columns: ['updatedAt', 'id'],
};

/** Optional email remains unique among accounts that specify one (FL-790). */
const EMAIL_UNIQUE_INDEX: sql.IndexOptions = {
  name: 'user_email_uq',
  columns: ['email'],
  unique: true,
  where: '(email IS NOT NULL)',
};

/** Case-insensitive uniqueness constraint for sign-in usernames (FL-790). */
const USERNAME_UNIQUE_INDEX: sql.IndexOptions = {
  name: 'user_username_uq',
  expression: 'lower((username)::text)',
  unique: true,
};

const ACCOUNT_KIND_CHECK: sql.CheckOptions = {
  name: 'user_accountKind_check',
  expression: `"accountKind" = ANY (ARRAY['standard'::text, 'child'::text, 'guest'::text])`,
};

/** Frameleaf 1.4.0 user account table covering authentication, quotas, profiles, and access lifecycle. */
@sql.Table({ name: 'user' })
@schema.UpdatedAtTrigger('user_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.Index(UPDATED_AT_ID_INDEX)
@sql.Index(EMAIL_UNIQUE_INDEX)
@sql.Index(USERNAME_UNIQUE_INDEX)
@sql.Check(ACCOUNT_KIND_CHECK)
export class UserTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  /** Optional email address; null for username-only accounts (FL-790). */
  @sql.Column({ type: 'character varying', nullable: true })
  email!: string | null;

  /** Optional case-insensitive sign-in handle without `@` (FL-790). */
  @sql.Column({ type: 'character varying', nullable: true })
  username!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  password!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  pinCode!: string | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying', default: '' })
  profileImagePath!: sql.Generated<string>;

  /** Source asset from which the profile avatar was copied, cleared if that asset becomes locked (FL-53). */
  @sql.ForeignKeyColumn(() => AssetTable, { nullable: true, onDelete: 'SET NULL', onUpdate: 'CASCADE' })
  profileImageAssetId!: string | null;

  @sql.Column({ type: 'boolean', default: false })
  isAdmin!: sql.Generated<boolean>;

  @sql.Column({ type: 'boolean', default: true })
  shouldChangePassword!: sql.Generated<boolean>;

  @sql.Column({ type: 'character varying', nullable: true })
  avatarColor!: UserAvatarColor | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'character varying', nullable: true })
  oauthId!: string | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying', nullable: true, unique: true })
  storageLabel!: string | null;

  /** Display name associated with the user account. */
  @sql.Column({ type: 'character varying', default: '' })
  name!: string;

  @sql.Column({ type: 'bigint', nullable: true })
  quotaSizeInBytes!: ColumnType<number> | null;

  @sql.Column({ type: 'bigint', default: 0 })
  quotaUsageInBytes!: sql.Generated<ColumnType<number>>;

  @sql.Column({ type: 'character varying', default: UserStatus.Active })
  status!: sql.Generated<UserStatus>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  profileChangedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => ClusterGroupTable, { nullable: false, onUpdate: 'CASCADE' })
  clusterGroupId!: string;

  /** Administratively pauses new uploads for this account while preserving existing assets (FL-538). */
  @sql.Column({ type: 'boolean', default: false })
  uploadsPaused!: sql.Generated<boolean>;

  /** SHA-256 digest of the active single-use password setup link emailed to the user (FL-538). */
  @sql.Column({ type: 'bytea', nullable: true })
  passwordLinkHash!: Buffer | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  passwordLinkExpiresAt!: sql.Timestamp | null;

  /** Requires imported account owners to redeem a destination-issued password link before sign-in. */
  @sql.Column({ type: 'boolean', default: false })
  importClaimPending!: sql.Generated<boolean>;

  /** Import operation identifier kept without a foreign key so partial restores remain decoupled. */
  @sql.Column({ type: 'uuid', nullable: true })
  importOperationId!: string | null;

  /** Account tier (`standard`, `child`, or `guest`) governing guardian and sharing policies (FL-814). */
  @sql.Column({ type: 'text', default: 'standard' })
  accountKind!: sql.Generated<string>;

  /** Optional expiration timestamp after which sign-in is blocked while library data remains intact (FL-814). */
  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  accessEndsAt!: sql.Timestamp | null;
}
