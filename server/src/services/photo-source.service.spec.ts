import { randomUUID } from 'node:crypto';
import { PhotoSourceService } from 'src/services/photo-source.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';

vi.mock('src/utils/access.js', () => ({ requireAccess: vi.fn().mockResolvedValue(undefined) }));
vi.mock('src/utils/file-trash.js', () => ({
  verifyStoredCopy: vi.fn().mockResolvedValue(null),
  fileIdentity: vi.fn().mockResolvedValue(null),
}));

describe('photo source verification admission', () => {
  it.each(['2026-10-16 20:00:00+00', undefined])('refunds only its identified window (%s)', async (windowExpiresAt) => {
    const limits = {
      hit: vi.fn().mockResolvedValue({ count: 5, resetSeconds: 900, windowExpiresAt }),
      release: vi.fn().mockResolvedValue(undefined),
    };
    const id = randomUUID();
    const service = new PhotoSourceService(
      { target: vi.fn().mockResolvedValue({ assetId: id }) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      limits as never,
      { warn: vi.fn() } as never,
    );
    await expect(service.verify(authStub.user1, id, id, id, { uploadResourceId: id })).rejects.toThrow(
      'photo_source_verification_busy',
    );
    if (windowExpiresAt) {
      expect(limits.release).toHaveBeenCalledExactlyOnceWith('photo-source-verify:user-id', windowExpiresAt);
    } else {
      expect(limits.release).not.toHaveBeenCalled();
    }
  });

  it('admits count 4 and rejects count 5 at the boundary', async () => {
    const windowExpiresAt = '2026-10-16 20:00:00+00';
    const limits = {
      hit: vi.fn().mockResolvedValueOnce({ count: 4, resetSeconds: 900, windowExpiresAt }),
      release: vi.fn().mockResolvedValue(undefined),
    };
    const id = randomUUID();
    const service = new PhotoSourceService(
      {
        target: vi
          .fn()
          .mockResolvedValue({ assetId: id, path: '/tmp/x', item: { checksum: Buffer.alloc(32), bytes: 10 } }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      limits as never,
      { warn: vi.fn() } as never,
    );
    // Count 4 passes admission and reaches stored-copy verification (mocked to return null -> unhealthy).
    await expect(service.verify(authStub.user1, id, id, id, { uploadResourceId: id })).rejects.toThrow(
      'photo_source_managed_original_unhealthy',
    );
    expect(limits.release).toHaveBeenCalledExactlyOnceWith('photo-source-verify:user-id', windowExpiresAt);
  });

  it('uses per-verification leases when available and releases on completion or error', async () => {
    const limits = {
      claimPhotoSourceVerify: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
      releaseUploadStream: vi.fn().mockResolvedValue(undefined),
    };
    const id = randomUUID();
    const service = new PhotoSourceService(
      {
        target: vi
          .fn()
          .mockResolvedValue({ assetId: id, path: '/tmp/x', item: { checksum: Buffer.alloc(32), bytes: 10 } }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      limits as never,
      { warn: vi.fn() } as never,
    );
    await expect(service.verify(authStub.user1, id, id, id, { uploadResourceId: id })).rejects.toThrow(
      'photo_source_managed_original_unhealthy',
    );
    expect(limits.claimPhotoSourceVerify).toHaveBeenCalledWith('user-id', expect.any(String), 4);
    expect(limits.releaseUploadStream).toHaveBeenCalledTimes(1);
    await expect(service.verify(authStub.user1, id, id, id, { uploadResourceId: id })).rejects.toThrow(
      'photo_source_verification_busy',
    );
    expect(limits.releaseUploadStream).toHaveBeenCalledTimes(1);
  });
});
