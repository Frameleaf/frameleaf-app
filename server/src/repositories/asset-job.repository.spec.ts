import { NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { JobName, QueueName } from 'src/enum.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const auth = { user: { id: '00000000-0000-4000-8000-000000000001', isAdmin: false } } as AuthDto;
const assetA = '00000000-0000-4000-8000-000000000010';
const assetB = '00000000-0000-4000-8000-000000000020';

describe('AssetJobRepository.updateProcessingFailures batching', () => {
  it('batches multi-item dismiss in canonical lock order without per-item queries', async () => {
    const { db, queries } = scriptedKysely((q) => {
      if (q.sql.includes('for update of "failure"')) {
        return {
          rows: [
            {
              assetId: assetA,
              step: JobName.AssetGenerateThumbnails,
              attempts: 3,
              dismissedAt: null,
              quarantinedAt: new Date(),
            },
            { assetId: assetB, step: JobName.Ocr, attempts: 2, dismissedAt: null, quarantinedAt: null },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      await new AssetJobRepository(db).updateProcessingFailures(auth, {
        items: [
          { assetId: assetB, step: JobName.Ocr },
          { assetId: assetA, step: JobName.AssetGenerateThumbnails },
        ],
      });
      const lockQuery = queries.find((q) => q.sql.includes('for update of "failure"'))!;
      expect(lockQuery.sql).toContain('order by "failure"."assetId", "failure"."step"');
      expect(queries.filter((q) => q.sql.includes('update "asset_processing_failure"'))).toHaveLength(1);
    } finally {
      await db.destroy();
    }
  });

  it('throws NotFoundException when any requested failure is missing or invisible', async () => {
    const { db, queries } = scriptedKysely((q) => {
      if (q.sql.includes('for update of "failure"')) {
        return {
          rows: [
            {
              assetId: assetA,
              step: JobName.AssetGenerateThumbnails,
              attempts: 1,
              dismissedAt: null,
              quarantinedAt: null,
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      await expect(
        new AssetJobRepository(db).updateProcessingFailures(auth, {
          items: [
            { assetId: assetA, step: JobName.AssetGenerateThumbnails },
            { assetId: assetB, step: JobName.Ocr },
          ],
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(queries.some((q) => q.sql.includes('update "asset_processing_failure"'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('batches retry reset and live-job checks while skipping already-reset items and already-live jobs', async () => {
    const { db, queries } = scriptedKysely((q) => {
      if (q.sql.includes('for update of "failure"')) {
        return {
          rows: [
            {
              assetId: assetA,
              step: JobName.AssetGenerateThumbnails,
              attempts: 3,
              dismissedAt: null,
              quarantinedAt: new Date(),
            },
            { assetId: assetB, step: JobName.Ocr, attempts: 2, dismissedAt: null, quarantinedAt: null },
          ],
        };
      }
      if (q.sql.includes('from job')) {
        // assetA already has a live job; only assetB should be enqueued.
        return {
          rows: [{ queue: QueueName.ThumbnailGeneration, name: JobName.AssetGenerateThumbnails, assetId: assetA }],
        };
      }
      return { rows: [] };
    });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    try {
      await new AssetJobRepository(db).updateProcessingFailures(
        auth,
        {
          items: [
            { assetId: assetA, step: JobName.AssetGenerateThumbnails },
            { assetId: assetB, step: JobName.Ocr },
          ],
        },
        {
          queueName: (step) => (step === JobName.Ocr ? QueueName.Ocr : QueueName.ThumbnailGeneration),
          enqueue,
        },
      );
      expect(queries.filter((q) => q.sql.includes('update "asset_processing_failure"'))).toHaveLength(1);
      expect(queries.filter((q) => q.sql.includes('from job'))).toHaveLength(1);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), JobName.Ocr, assetB);
    } finally {
      await db.destroy();
    }
  });
});

describe('AssetJobRepository smart-album pagination and pet gating', () => {
  it('omits fileCreatedAt sorting from selectionForSmartAlbumReevaluation to keep cursor pagination O(N)', async () => {
    const { db } = scriptedKysely(() => ({ rows: [] }));
    try {
      const compiled = new AssetJobRepository(db).selectionForSmartAlbumReevaluation().compile();
      expect(compiled.sql).not.toContain('fileCreatedAt');
    } finally {
      await db.destroy();
    }
  });

  it('checks confirmed pets or existing pet detections in hasPetRecognitionWork', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ needed: true }] }));
    try {
      await expect(new AssetJobRepository(db).hasPetRecognitionWork(auth.user.id, assetA)).resolves.toBe(true);
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain('pet_observation');
      expect(queries[0].sql).toContain('pet_detection');
    } finally {
      await db.destroy();
    }
  });
});
