import { Kysely, sql } from 'kysely';

/**
 * FL-777: household groups. An administrator's groups of accounts; an album or space shared with a group reaches
 * each member (album membership, or a space invitation), and `album_user_source` records which people a group
 * reached so taking someone out of a group removes only what a group gave.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE user_group (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name character varying NOT NULL,
    color character varying,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT user_group_pkey PRIMARY KEY (id)
  )`.execute(db);
  await sql`CREATE TABLE user_group_member (
    "groupId" uuid NOT NULL,
    "userId" uuid NOT NULL,
    "addedAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT user_group_member_pkey PRIMARY KEY ("groupId", "userId"),
    CONSTRAINT "user_group_member_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES user_group (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "user_group_member_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "user_group_member_userId_idx" ON user_group_member ("userId")`.execute(db);
  await sql`CREATE TABLE album_group_grant (
    "albumId" uuid NOT NULL,
    "groupId" uuid NOT NULL,
    role album_user_role_enum NOT NULL DEFAULT 'viewer',
    "createdById" uuid,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT album_group_grant_pkey PRIMARY KEY ("albumId", "groupId"),
    CONSTRAINT "album_group_grant_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES album (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "album_group_grant_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES user_group (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "album_group_grant_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT album_group_grant_role_check CHECK (role <> 'owner')
  )`.execute(db);
  await sql`CREATE INDEX "album_group_grant_groupId_idx" ON album_group_grant ("groupId")`.execute(db);
  await sql`CREATE TABLE album_user_source (
    "albumId" uuid NOT NULL,
    "userId" uuid NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT album_user_source_pkey PRIMARY KEY ("albumId", "userId"),
    CONSTRAINT "album_user_source_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES album (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "album_user_source_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "album_user_source_userId_idx" ON album_user_source ("userId")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE album_user_source`.execute(db);
  await sql`DROP TABLE album_group_grant`.execute(db);
  await sql`DROP TABLE user_group_member`.execute(db);
  await sql`DROP TABLE user_group`.execute(db);
}
