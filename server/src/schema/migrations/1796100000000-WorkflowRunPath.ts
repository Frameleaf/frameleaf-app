import { Kysely, sql } from 'kysely';

/** FL-1975: a run records the path its photo took at each block (If / otherwise, Choose a path). */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE workflow_log_detail ADD COLUMN path jsonb`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE workflow_log_detail DROP COLUMN path`.execute(db);
}
