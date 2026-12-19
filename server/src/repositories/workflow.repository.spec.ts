import { WorkflowRepository, saveCancelsRuns } from 'src/repositories/workflow.repository.js';
import { toDefinition } from 'src/utils/workflow-definition.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('which saves cancel a workflow’s runs on the library (FL-1970)', () => {
  const definition = toDefinition({ trigger: 'AssetChanged', source: { filter: {} }, steps: [] });
  const changed = toDefinition({
    trigger: 'AssetChanged',
    source: { filter: { isFavorite: { eq: true } } },
    steps: [],
  });

  it('keeps a one-time run when a workflow that is off is saved off with the same definition', () => {
    expect(saveCancelsRuns({ enabled: false, definition }, { enabled: false }, { definition })).toBe(false);
    expect(
      saveCancelsRuns({ enabled: false, definition }, { enabled: false }, { definition: structuredClone(definition) }),
    ).toBe(false);
  });

  it('cancels when the workflow is switched off', () => {
    expect(saveCancelsRuns({ enabled: true, definition }, { enabled: false })).toBe(true);
  });

  it('cancels when what the workflow does changes', () => {
    expect(saveCancelsRuns({ enabled: false, definition }, { enabled: false }, { definition: changed })).toBe(true);
    expect(saveCancelsRuns({ enabled: true, definition: null }, {}, { definition })).toBe(true);
  });

  it('keeps runs for a save that changes neither', () => {
    expect(saveCancelsRuns({ enabled: true, definition }, { enabled: true, name: 'Renamed' })).toBe(false);
  });
});

describe('WorkflowRepository.finishBatchItem atomic delta counters', () => {
  const batchId = '00000000-0000-4000-8000-000000000001';
  const itemId = '00000000-0000-4000-8000-000000000002';

  it('updates workflow_batch counters with an atomic delta instead of scanning workflow_batch_item with count(*)', async () => {
    const { db, queries } = scriptedKysely(({ sql }) =>
      sql.includes('FOR UPDATE') ? { rows: [{ prevStatus: 'failed' }] } : { rows: [] },
    );
    try {
      await new WorkflowRepository(db).finishBatchItem(batchId, itemId, 'completed');
      const batchUpdate = queries.find(({ sql }) => sql.includes('UPDATE workflow_batch SET'))!;
      expect(batchUpdate.sql).not.toMatch(/count\(\*\)/i);
      // Transition failed -> completed: completed +1, skipped +0, failed -1
      expect(batchUpdate.parameters).toEqual([1, 0, -1, batchId]);
    } finally {
      await db.destroy();
    }
  });

  it('skips updating workflow_batch when the batch item row does not exist', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    try {
      await new WorkflowRepository(db).finishBatchItem(batchId, itemId, 'completed');
      expect(queries.some(({ sql }) => sql.includes('UPDATE workflow_batch SET'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });
});
