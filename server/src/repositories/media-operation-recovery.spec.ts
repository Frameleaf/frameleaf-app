import { MediaOperationStatus } from 'src/enum.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const OPERATION_ID = '00000000-0000-4000-8000-0000000000c1';

describe('recoverExpiredClaims (FL-1080)', () => {
  it('sends a completed Create job whose lease lapsed back to collect its results, never to failed', async () => {
    const { db, queries } = scriptedKysely(({ sql }) =>
      sql.startsWith('select "id" from "media_operation"') || (sql.startsWith('update') && sql.includes("? 'create'"))
        ? { rows: [{ id: OPERATION_ID, ownerId: 'owner-1' }] }
        : { rows: [] },
    );

    const recovery = await new MediaOperationRepository(db).recoverExpiredClaims({
      errorCode: 'lease_expired',
      error: 'The worker stopped',
    });

    expect(recovery.retried).toBe(1);
    const updates = queries.filter(({ sql }) => sql.startsWith('update'));
    const collected = updates.findIndex(({ sql }) => sql.includes("? 'create'"));
    const failed = updates.findIndex(({ parameters }) => parameters.includes(MediaOperationStatus.Failed));
    // it runs before the step that fails expired claims, so the job is queued (not failed) with its cancel cleared
    expect(collected).toBeGreaterThan(-1);
    expect(collected).toBeLessThan(failed);
    const { sql, parameters } = updates[collected];
    expect(parameters).toContain(MediaOperationStatus.Queued);
    expect(sql).toContain("'job' ->> 'status', '') = 'completed'");
    expect(sql).toContain('"cancelRequestedAt" = $');
    expect(sql).not.toContain('"finishedAt"');
    expect(sql).not.toContain('"autoRetries"');
  });
});
