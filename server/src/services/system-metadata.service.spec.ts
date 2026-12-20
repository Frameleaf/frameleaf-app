import * as enumMod from 'src/enum.js';
import { SystemMetadataService } from 'src/services/system-metadata.service.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { SystemMetadataKey } = enumMod;

describe('SystemMetadataService', suiteBlock_1);
function suiteBlock_1() {
  let service: SystemMetadataService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(SystemMetadataService);
    service = harness.sut;
    deps = harness.mocks;
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }

  describe('admin onboarding status', suiteBlock_3);
  function suiteBlock_3() {
    it('reads Frameleaf setup completion state', specCase_4);
    async function specCase_4() {
      deps.systemMetadata.get.mockResolvedValue({ completed: true });

      await expect(service.getAdminOnboarding()).resolves.toEqual({ isOnboarded: true });
      expect(deps.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FrameleafSetup);
    }

    it('defaults onboarding status to false when unset', specCase_5);
    async function specCase_5() {
      await expect(service.getAdminOnboarding()).resolves.toEqual({ isOnboarded: false });
    }

    it('persists completion across onboarding and setup metadata keys', specCase_6);
    async function specCase_6() {
      await expect(service.updateAdminOnboarding({ isOnboarded: true })).resolves.toBeUndefined();

      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.AdminOnboarding, { isOnboarded: true });
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.FrameleafSetup,
        expect.objectContaining({ completed: true, completedAt: expect.any(String) }),
      );
    }
    it('reopens onboarding and clears completedAt', specCase_1);
    async function specCase_1() {
      await expect(service.updateAdminOnboarding({ isOnboarded: false })).resolves.toBeUndefined();
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.AdminOnboarding, { isOnboarded: false });
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.FrameleafSetup,
        expect.objectContaining({ completed: false, completedAt: null }),
      );
    }
  }

  describe('Frameleaf setup flow (FL-176)', suiteBlock_7);
  function suiteBlock_7() {
    const sampleProgress = {
      version: 1,
      step: 'library',
      reached: 3,
      choices: { signIn: 'local' as const, accountCreated: true, adminName: 'Ada', nightlyBackup: true },
    };

    it('detects an existing library when multiple accounts exist without a saved flow', async () => {
      deps.user.getUserStats.mockResolvedValue([
        { userId: 'u1', photos: 0, videos: 0, usage: 0 },
        { userId: 'u2', photos: 3, videos: 0, usage: 10 },
      ] as never);

      await expect(service.getFrameleafSetup()).resolves.toEqual({
        completed: false,
        completedAt: null,
        flow: 'existing',
        progress: null,
      });
    });

    it('treats a single empty account without a saved flow as a new server', async () => {
      deps.user.getUserStats.mockResolvedValue([{ userId: 'u1', photos: 0, videos: 0, usage: 0 }] as never);

      await expect(service.getFrameleafSetup()).resolves.toMatchObject({ flow: 'new' });
      await expect(service.updateFrameleafSetup({ progress: sampleProgress })).resolves.toMatchObject({ flow: 'new' });
    });

    it('treats a single account with existing media as an existing library', async () => {
      deps.user.getUserStats.mockResolvedValue([{ userId: 'u1', photos: 40, videos: 2, usage: 99 }] as never);

      await expect(service.getFrameleafSetup()).resolves.toMatchObject({ flow: 'existing' });
    });

    it('stores progress and locks the flow on initial save', async () => {
      await expect(service.updateFrameleafSetup({ flow: 'new', progress: sampleProgress })).resolves.toEqual({
        completed: false,
        completedAt: null,
        flow: 'new',
        progress: sampleProgress,
      });

      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.FrameleafSetup,
        expect.objectContaining({ flow: 'new', progress: sampleProgress, completed: false }),
      );
    });

    it('preserves an already-saved flow when later updates specify another flow', async () => {
      deps.systemMetadata.get.mockResolvedValue({ flow: 'existing', completed: false });

      await expect(service.updateFrameleafSetup({ flow: 'new', progress: sampleProgress })).resolves.toMatchObject({
        flow: 'existing',
      });
    });

    it('retains a kept custom model choice across reloads', async () => {
      const keptChoice = {
        ...sampleProgress,
        choices: { ...sampleProgress.choices, modelChosen: true, keptModel: 'custom-model' },
      };
      deps.systemMetadata.get.mockResolvedValue({ flow: 'existing', progress: keptChoice });

      await expect(service.getFrameleafSetup()).resolves.toMatchObject({ progress: keptChoice });
    });

    it('discards stored progress that fails schema validation', async () => {
      deps.systemMetadata.get.mockResolvedValue({
        flow: 'new',
        progress: { version: 1, step: 'x', password: 'secret' },
      });

      await expect(service.getFrameleafSetup()).resolves.toMatchObject({ progress: null });
    });

    it('blocks completion until an admin account exists', async () => {
      deps.user.hasAdmin.mockResolvedValue(false);

      await expect(service.finishFrameleafSetup()).rejects.toThrow('Create the admin account');
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('blocks completion when storage cannot be written', async () => {
      deps.user.hasAdmin.mockResolvedValue(true);
      deps.storage.checkFileExists.mockResolvedValue(false);
      deps.storage.checkDiskUsage.mockResolvedValue({ available: 0, free: 0, total: 0 });

      await expect(service.finishFrameleafSetup()).rejects.toThrow("can't write");
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('completes setup and sets admin onboarding to true', async () => {
      deps.user.hasAdmin.mockResolvedValue(true);
      deps.storage.checkFileExists.mockResolvedValue(true);
      deps.storage.checkDiskUsage.mockResolvedValue({ available: 5e11, free: 5e11, total: 1e12 });
      deps.systemMetadata.get.mockResolvedValue({ flow: 'new', progress: sampleProgress });

      await expect(service.finishFrameleafSetup()).resolves.toMatchObject({ completed: true, flow: 'new' });
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.AdminOnboarding, { isOnboarded: true });
    });

    it('reports writability and available disk capacity', async () => {
      deps.storage.checkFileExists.mockResolvedValue(true);
      deps.storage.checkDiskUsage.mockResolvedValue({ available: 4e11, free: 5e11, total: 1e12 });

      await expect(service.getFrameleafSetupStorage()).resolves.toMatchObject({
        writable: true,
        freeBytes: 4e11,
        totalBytes: 1e12,
      });
    });

    it('aggregates library counts across accounts without double-counting partner copies', specCase_8);
    async function specCase_8() {
      deps.user.getUserStats.mockResolvedValue([
        { userId: 'u1', photos: 10, videos: 2, usage: 1000, copyPhotos: 0, copyVideos: 0, copyUsage: 0 },
        { userId: 'u2', photos: 5, videos: 0, usage: 500, copyPhotos: 3, copyVideos: 0, copyUsage: 300 },
      ] as never);
      deps.person.getNumberOfPeople.mockResolvedValue({ total: 3, hidden: 0 });
      deps.album.getAll.mockResolvedValue([{}, {}] as never);

      await expect(service.getFrameleafSetupLibrary()).resolves.toEqual({
        items: 14,
        people: 6,
        albums: 4,
        bytes: 1200,
        users: 2,
      });
    }
  }

  describe('reverse geocoding state', suiteBlock_9);
  function suiteBlock_9() {
    it('returns stored lastUpdate and lastImportFileName', specCase_10);
    async function specCase_10() {
      const stored = { lastUpdate: '2024-01-01', lastImportFileName: 'cities.txt' };
      deps.systemMetadata.get.mockResolvedValue(stored);

      const state = await service.getReverseGeocodingState();
      expect(state).toEqual(stored);
    }

    it('strips the internal restoring flag from the response (FL-402)', specCase_3);
    async function specCase_3() {
      deps.systemMetadata.get.mockResolvedValue({
        lastUpdate: '2024-01-01',
        lastImportFileName: 'cities.txt',
        restoring: true,
      });

      const state = await service.getReverseGeocodingState();
      expect(state).toEqual({ lastUpdate: '2024-01-01', lastImportFileName: 'cities.txt' });
    }

    it('defaults missing geocoding fields to null', specCase_11);
    async function specCase_11() {
      const state = await service.getReverseGeocodingState();
      expect(state).toEqual({ lastUpdate: null, lastImportFileName: null });
    }
  }
}
