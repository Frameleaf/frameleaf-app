import { ICloudMetadataService } from 'src/services/icloud-metadata.service.js';
import { tryPromise } from 'src/utils/promise.js';

describe('iCloud metadata immediate lock followup', () => {
  it('follows up an earlier committed lock even when a later connection fails', async () => {
    const repository = {
      afterExtraction: vi.fn((_asset: string, _owner: string, locked?: string[]) =>
        tryPromise(() => {
          locked?.push('committed');
          throw new Error('later connection failed');
        }),
      ),
    };
    const events = { emit: vi.fn().mockResolvedValue(undefined) };
    const sut = new ICloudMetadataService(repository as never, events as never, {} as never);
    await expect(sut.onAssetMetadataExtracted({ assetId: 'asset', userId: 'owner' } as never)).rejects.toThrow(
      'later connection failed',
    );
    expect(events.emit).toHaveBeenCalledExactlyOnceWith('AssetLockAll', { assetIds: ['committed'], userId: 'owner' });
  });

  it("hands a sync run's place to the repository, which looks for the next photo behind it (FL-2472)", async () => {
    const repository = { reconcile: vi.fn().mockResolvedValue(false) };
    const sut = new ICloudMetadataService(repository as never, { emit: vi.fn() } as never, {} as never);
    const cursor = { after: 'last' };
    await expect(sut.reconcile('connection', 'owner', cursor)).resolves.toBe(false);
    expect(repository.reconcile).toHaveBeenCalledExactlyOnceWith('connection', 'owner', undefined, [], [], cursor);
  });

  it('does not send a lock followup for a failed transaction with no committed ids', async () => {
    const repository = { afterExtraction: vi.fn().mockRejectedValue(new Error('transaction failed')) };
    const events = { emit: vi.fn() };
    const sut = new ICloudMetadataService(repository as never, events as never, {} as never);
    await expect(sut.onAssetMetadataExtracted({ assetId: 'asset', userId: 'owner' } as never)).rejects.toThrow(
      'transaction failed',
    );
    expect(events.emit).not.toHaveBeenCalled();
  });
});
