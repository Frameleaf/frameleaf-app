import { Kysely, sql } from 'kysely';

/**
 * FL-953: automatic burst stacks. A stack records whether automatic stacking made it and which pick rule chose
 * its top photo; a photo its owner takes out of an automatic stack is never stacked automatically again.
 * Accounts from before automatic stacking start with it off and are asked once (new accounts start with it on).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.stack ADD COLUMN "isAutomatic" boolean NOT NULL DEFAULT false`.execute(db);
  await sql`ALTER TABLE public.stack ADD COLUMN "autoVersion" smallint`.execute(db);
  await sql`
    CREATE TABLE public.auto_stack_exclusion (
      "assetId" uuid NOT NULL,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT auto_stack_exclusion_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "auto_stack_exclusion_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`
    INSERT INTO public.user_metadata ("userId", key, value)
    SELECT id, 'preferences', '{"autoStack":{"enabled":false,"ask":true}}'::jsonb FROM public."user"
    ON CONFLICT ("userId", key) DO UPDATE
      SET value = public.user_metadata.value || '{"autoStack":{"enabled":false,"ask":true}}'::jsonb
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`UPDATE public.user_metadata SET value = value - 'autoStack' WHERE key = 'preferences'`.execute(db);
  await sql`DROP TABLE public.auto_stack_exclusion`.execute(db);
  await sql`ALTER TABLE public.stack DROP COLUMN "autoVersion"`.execute(db);
  await sql`ALTER TABLE public.stack DROP COLUMN "isAutomatic"`.execute(db);
}
