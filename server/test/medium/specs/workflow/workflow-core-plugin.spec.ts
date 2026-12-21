import { WorkflowStepConfig, WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { Kysely } from 'kysely';
import { readFileSync } from 'node:fs';
import { PluginManifestDto } from 'src/dtos/plugin-manifest.dto.js';
import { AssetType, AssetVisibility, JobStatus, LogLevel } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumSummaryRepository } from 'src/repositories/album-summary.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FrameleafUserLicenseRepository } from 'src/repositories/frameleaf-user-license.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { WorkflowExecutionService } from 'src/services/workflow-execution.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { fetchAutomationHop } from 'src/utils/public-fetch.js';
import { toDefinition } from 'src/utils/workflow-definition.js';
import { resolveMethod } from 'src/utils/workflow.js';
import { MediumTestContext } from 'test/medium.factory.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { getKyselyDB } from 'test/utils.js';

vi.mock('src/utils/public-fetch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/public-fetch.js')>()),
  fetchAutomationHop: vi.fn(),
}));

const CORE_PLUGIN_DIR = '../packages/plugin-core';
const CORE_MANIFEST_PATH = `${CORE_PLUGIN_DIR}/manifest.json`;

type StepSpec = {
  method: string;
  config?: WorkflowStepConfig;
};

type WorkflowSpec = {
  ownerId: string;
  trigger: WorkflowTrigger;
  steps: StepSpec[];
};

let pluginSynced = false;

class CorePluginHarness extends MediumTestContext<typeof WorkflowExecutionService> {
  constructor(database: Kysely<DB>) {
    super(WorkflowExecutionService, {
      database,
      real: [
        AccessRepository,
        AlbumRepository,
        // Album search reads materialized album summary counts (FL-1297).
        AlbumSummaryRepository,
        AssetRepository,
        ClassificationRepository,
        CryptoRepository,
        DatabaseRepository,
        // Album search marks supporter badges among album members.
        FrameleafUserLicenseRepository,
        LoggingRepository,
        // Asset lock notifications are routed only to unlocked owner sessions (FL-1767).
        SessionRepository,
        // Located assets resolve viewer-scoped place labels (FL-949).
        MapRepository,
        PartnerRepository,
        // Moving an asset into the Locked folder triggers face thumbnail re-selection (FL-53).
        PersonRepository,
        PluginRepository,
        // Coordinate lookups query the place pack for reverse geocoding (FL-353).
        SearchRepository,
        // Album search omits owner-hidden smart albums (FL-522).
        SmartAlbumRepository,
        StorageRepository,
        UserRepository,
        WorkflowRepository,
      ],
      mock: [ConfigRepository, EventRepository, JobRepository, SystemMetadataRepository, WebsocketRepository],
    });
  }

  async bootstrapPlugin() {
    if (pluginSynced) {
      return;
    }

    const env = mockEnvData({});
    env.resourcePaths.corePlugin = CORE_PLUGIN_DIR;
    env.plugins.external.allow = false;

    this.getMock(ConfigRepository).getEnv.mockReturnValue(env);
    this.getMock(SystemMetadataRepository).get.mockResolvedValue({
      machineLearning: { imageDescription: { enabled: false }, nsfwDetection: { enabled: false } },
    });
    this.getMock(EventRepository).emit.mockResolvedValue();
    this.get(LoggingRepository).setLogLevel(LogLevel.Verbose);

    clearConfigCache();
    await this.sut.onPluginSync();
    await this.sut.onPluginLoad();
    pluginSynced = true;
  }
}

let harness: CorePluginHarness;

async function registerWorkflow(spec: WorkflowSpec) {
  const workflowRepo = harness.get(WorkflowRepository);
  const pluginRepo = harness.get(PluginRepository);
  const availableMethods = await pluginRepo.getForValidation();

  const resolvedSteps = spec.steps.map((step) => {
    const pluginMethod = resolveMethod(availableMethods, step.method);
    if (!pluginMethod) {
      throw new Error(`Plugin method not found: ${step.method}`);
    }
    return { ...step, pluginMethod };
  });

  const definition = toDefinition({
    trigger: spec.trigger,
    steps: spec.steps.map((step) => ({
      method: step.method,
      config: (step.config ?? null) as Record<string, unknown> | null,
    })),
  });

  return workflowRepo.create(
    {
      enabled: true,
      name: 'Core plugin test workflow',
      description: 'Medium test workflow for core plugin actions and filters',
      ownerId: spec.ownerId,
      trigger: spec.trigger,
    },
    definition,
    resolvedSteps.map((step, index) => ({
      id: definition.steps[index]!.id,
      order: index,
      enabled: true,
      pluginMethodId: step.pluginMethod.id,
      config: step.config,
    })),
  );
}

async function runAssetWorkflow(workflowId: string, assetId: string) {
  return harness.sut.handleAssetTrigger({ workflowId, assetId });
}

function readAsset(assetId: string) {
  return harness.get(AssetRepository).getById(assetId);
}

beforeAll(async () => {
  const db = await getKyselyDB();
  harness = new CorePluginHarness(db);
  await harness.bootstrapPlugin();
}, 30_000);

describe('workflow core plugin', () => {
  describe('manifest schema and template integrity', () => {
    it('passes manifest validation with unique template names and valid SmartAlbum step references', () => {
      const parsed = PluginManifestDto.schema.safeParse(JSON.parse(readFileSync(CORE_MANIFEST_PATH, 'utf8')));
      if (!parsed.success) {
        const formattedIssues =
          'error' in parsed
            ? parsed.error.issues.map((issue) => `  - [${issue.path.join('.')}] ${issue.message}`).join('\n')
            : '';
        expect(parsed.success, `Invalid packages/plugin-core/manifest.json:\n${formattedIssues}`).toBe(true);
      }

      expect(parsed.success).toBe(true);

      const manifest = parsed.data!;
      const declaredMethods = new Set(manifest.methods.map((method) => `${manifest.name}#${method.name}`));
      const uniqueTemplateNames = new Set(manifest.templates.map((template) => template.name));
      expect(uniqueTemplateNames.size).toBe(manifest.templates.length);

      for (const template of manifest.templates) {
        if (!template.uiHints.includes('SmartAlbum')) {
          continue;
        }
        expect(template.steps.length).toBeGreaterThan(0);
        expect(template.steps.every((step) => declaredMethods.has(step.method))).toBe(true);
      }
    });
  });

  describe('assetArchive action', () => {
    it('moves a timeline asset into archive visibility', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetArchive' }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ visibility: AssetVisibility.Archive });
    });

    it('restores an archived asset to the timeline when inverse is enabled', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetArchive', config: { inverse: true } }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ visibility: AssetVisibility.Timeline });
    });
  });

  describe('assetLock action', () => {
    it('records an asset lock while keeping timeline visibility (FL-34)', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetLock' }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({
        visibility: AssetVisibility.Timeline,
        isLocked: true,
      });
    });

    it('skips automatic unlock workflows for already locked assets', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetLock', config: { inverse: true } }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBe(JobStatus.Skipped);
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isLocked: true });
    });
  });

  describe('assetFavorite action', () => {
    it('marks an asset as favorite', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetFavorite' }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: true });
    });

    it('clears favorite status when inverse is enabled', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, isFavorite: true });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetFavorite', config: { inverse: true } }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: false });
    });
  });

  describe('screenshots-collection-smart-album template', () => {
    it('routes matching uploads into an existing owned album without changing visibility', async () => {
      const manifest = PluginManifestDto.schema.parse(JSON.parse(readFileSync(CORE_MANIFEST_PATH, 'utf8')));
      const template = manifest.templates.find(({ name }) => name === 'screenshots-collection-smart-album')!;

      const { user } = await harness.newUser();
      const { album } = await harness.newAlbum({ ownerId: user.id, albumName: 'Screenshots' });
      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: template.trigger,
        steps: template.steps.map((step) => ({
          ...step,
          config: (step.config ?? {}) as WorkflowStepConfig,
        })),
      });

      const { asset: screenshotAsset } = await harness.newAsset({
        ownerId: user.id,
        originalFileName: 'SCREENSHOT-1.png',
      });
      const { asset: holidayAsset } = await harness.newAsset({
        ownerId: user.id,
        originalFileName: 'holiday.jpg',
      });

      for (const candidate of [screenshotAsset, holidayAsset]) {
        await runAssetWorkflow(workflow.id, candidate.id);
        await expect(readAsset(candidate.id)).resolves.toMatchObject({ visibility: AssetVisibility.Timeline });
      }

      const albumRepo = harness.get(AlbumRepository);
      await expect(albumRepo.getAll(user.id)).resolves.toHaveLength(1);
      await expect(albumRepo.getAssetIds(album.id, [screenshotAsset.id, holidayAsset.id])).resolves.toEqual(
        new Set([screenshotAsset.id]),
      );
    });
  });

  describe('assetAddToAlbums action', () => {
    it('creates a named album on demand and persists its ID into the workflow step config', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, isFavorite: true });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          { method: 'frameleaf-plugin-core#assetAddToAlbums', config: { albumIds: [], albumName: 'Screenshots' } },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();

      const albumRepo = harness.get(AlbumRepository);
      const userAlbums = await albumRepo.getAll(user.id);
      expect(userAlbums).toHaveLength(1);

      const createdAlbum = userAlbums[0]!;
      expect(createdAlbum.albumName).toBe('Screenshots');

      const persistedWorkflow = await harness.get(WorkflowRepository).get(workflow.id);
      expect(persistedWorkflow?.steps[0].config).toEqual({
        albumIds: [createdAlbum.id],
        albumName: 'Screenshots',
      });
      await expect(albumRepo.getAssetIds(createdAlbum.id, [asset.id])).resolves.toContain(asset.id);
    });

    it('uses explicit albumIds and ignores albumName when both are configured', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, isFavorite: true });
      const { album } = await harness.newAlbum({ ownerId: user.id });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetAddToAlbums',
            config: { albumIds: [album.id], albumName: 'Screenshots' },
          },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();

      const albumRepo = harness.get(AlbumRepository);
      const userAlbums = await albumRepo.getAll(user.id);
      expect(userAlbums).toHaveLength(1);
      expect(userAlbums[0].albumName).toBe(album.albumName);
      await expect(albumRepo.getAssetIds(album.id, [asset.id])).resolves.toContain(asset.id);
    });

    it('adds an asset to a single target album', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, isFavorite: true });
      const { album } = await harness.newAlbum({ ownerId: user.id });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetAddToAlbums', config: { albumIds: [album.id] } }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(harness.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toContain(asset.id);
    });

    it('adds an asset to every album listed in albumIds', async () => {
      const { user } = await harness.newUser();
      const [{ asset }, { album: firstAlbum }, { album: secondAlbum }] = await Promise.all([
        harness.newAsset({ ownerId: user.id, isFavorite: true }),
        harness.newAlbum({ ownerId: user.id }),
        harness.newAlbum({ ownerId: user.id }),
      ]);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetAddToAlbums',
            config: { albumIds: [firstAlbum.id, secondAlbum.id] },
          },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();

      const albumRepo = harness.get(AlbumRepository);
      await expect(albumRepo.getAssetIds(firstAlbum.id, [asset.id])).resolves.toContain(asset.id);
      await expect(albumRepo.getAssetIds(secondAlbum.id, [asset.id])).resolves.toContain(asset.id);
    });

    it('fails the workflow when the owner lacks access to the target album', async () => {
      harness.getMock(JobRepository).queue.mockResolvedValue();
      const { user: assetOwner } = await harness.newUser();
      const { user: albumOwner } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: assetOwner.id, isFavorite: true });
      const { album } = await harness.newAlbum({ ownerId: albumOwner.id });

      const workflow = await registerWorkflow({
        ownerId: assetOwner.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#assetAddToAlbums', config: { albumIds: [album.id] } }],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBe(JobStatus.Failed);
      await expect(harness.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.not.toContain(asset.id);
    });
  });

  describe('assetLocationFilter', () => {
    const vancouverCenter = { latitude: 49.28882167994929, longitude: -123.1111530988137 };

    it('passes assets whose coordinates fall inside the configured radius', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });
      await harness.newExif({ assetId: asset.id, latitude: 49.27335322114536, longitude: -123.10387144078764 });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetMetadataExtraction,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetLocationFilter',
            config: { coordinate: { ...vancouverCenter, radius: 2 } },
          },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: true });
    });

    it('stops the workflow for assets outside the configured radius', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });
      await harness.newExif({ assetId: asset.id, latitude: 49.26126605257035, longitude: -123.24895939078196 });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetMetadataExtraction,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetLocationFilter',
            config: { coordinate: { ...vancouverCenter, radius: 10 } },
          },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: false });
    });

    it('matches assets by city name in the region filter', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });
      await harness.newExif({ assetId: asset.id, city: 'Vancouver' });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetMetadataExtraction,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetLocationFilter',
            config: { region: { city: 'Vancouver' } },
          },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: true });
    });
  });

  describe('assetFileFilter', () => {
    it('evaluates contains patterns case-insensitively on filenames', async () => {
      const { user } = await harness.newUser();
      const [{ asset: mixedCase }, { asset: lowerCase }] = await Promise.all([
        harness.newAsset({ ownerId: user.id, originalFileName: 'exampleFile.png' }),
        harness.newAsset({ ownerId: user.id, originalFileName: 'anotherfile.jpg' }),
      ]);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          { method: 'frameleaf-plugin-core#assetFileFilter', config: { matchType: 'contains', pattern: 'File' } },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, mixedCase.id)).resolves.toBeUndefined();
      await expect(runAssetWorkflow(workflow.id, lowerCase.id)).resolves.toBeUndefined();
      await expect(readAsset(mixedCase.id)).resolves.toMatchObject({ isFavorite: true });
      await expect(readAsset(lowerCase.id)).resolves.toMatchObject({ isFavorite: true });
    });

    it('evaluates regular expressions against original filenames', async () => {
      const { user } = await harness.newUser();
      const [{ asset: pngAsset }, { asset: jpgAsset }] = await Promise.all([
        harness.newAsset({ ownerId: user.id, originalFileName: 'exampleFile.png' }),
        harness.newAsset({ ownerId: user.id, originalFileName: 'anotherfile.jpg' }),
      ]);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          { method: 'frameleaf-plugin-core#assetFileFilter', config: { matchType: 'regex', pattern: '.+png' } },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, pngAsset.id)).resolves.toBeUndefined();
      await expect(runAssetWorkflow(workflow.id, jpgAsset.id)).resolves.toBeUndefined();
      await expect(readAsset(pngAsset.id)).resolves.toMatchObject({ isFavorite: true });
      await expect(readAsset(jpgAsset.id)).resolves.toMatchObject({ isFavorite: false });
    });

    it('matches against originalPath when usePath is enabled', async () => {
      const { user } = await harness.newUser();
      const [{ asset: nestedAsset }, { asset: rootAsset }] = await Promise.all([
        harness.newAsset({ ownerId: user.id, originalPath: '/library/folder/file1.png' }),
        harness.newAsset({ ownerId: user.id, originalPath: '/library/file2.png' }),
      ]);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetFileFilter',
            config: { matchType: 'contains', pattern: 'folder', usePath: true },
          },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, nestedAsset.id)).resolves.toBeUndefined();
      await expect(runAssetWorkflow(workflow.id, rootAsset.id)).resolves.toBeUndefined();
      await expect(readAsset(nestedAsset.id)).resolves.toMatchObject({ isFavorite: true });
      await expect(readAsset(rootAsset.id)).resolves.toMatchObject({ isFavorite: false });
    });
  });

  describe('assetTypeFilter', () => {
    it('passes assets matching an allowed media type', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id, type: AssetType.Video });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          { method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['VIDEO'] } },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: true });
    });
  });

  describe('assetTagFilter', () => {
    it.each([
      { matching: 'any', tags: ['00000000-0000-4000-8000-000000000001'], expectedFavorite: false },
      { matching: 'all', tags: ['00000000-0000-4000-8000-000000000001'], expectedFavorite: false },
      { matching: 'none', tags: ['00000000-0000-4000-8000-000000000001'], expectedFavorite: true },
      { matching: 'any', tags: [], expectedFavorite: false },
    ])(
      'handles untagged assets with matching="$matching" and $tags.length configured tag(s)',
      async ({ matching, tags, expectedFavorite }) => {
        const { user } = await harness.newUser();
        const { asset } = await harness.newAsset({ ownerId: user.id });

        const workflow = await registerWorkflow({
          ownerId: user.id,
          trigger: WorkflowTrigger.AssetCreate,
          steps: [
            { method: 'frameleaf-plugin-core#assetTagFilter', config: { matching, tags } },
            { method: 'frameleaf-plugin-core#assetFavorite' },
          ],
        });

        await runAssetWorkflow(workflow.id, asset.id);
        await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: expectedFavorite });
      },
    );
  });

  describe('assetDateFilter', () => {
    it('matches assets strictly within a non-recurring date window', async () => {
      const { user } = await harness.newUser();
      const [{ asset: onStart }, { asset: atEnd }, { asset: afterEnd }] = await Promise.all([
        harness.newAsset({ ownerId: user.id, localDateTime: new Date('2000-04-01') }),
        harness.newAsset({ ownerId: user.id, localDateTime: new Date('2000-04-07T23:59:59Z') }),
        harness.newAsset({ ownerId: user.id, localDateTime: new Date('2000-04-08T00:00:00Z') }),
      ]);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetDateFilter',
            config: {
              startDate: { day: 1, month: 4, year: 2000 },
              endDate: { day: 7, month: 4, year: 2000 },
              recurring: false,
            },
          },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      for (const [asset, shouldFavorite] of [
        [onStart, true],
        [atEnd, true],
        [afterEnd, false],
      ] as const) {
        await runAssetWorkflow(workflow.id, asset.id);
        await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: shouldFavorite });
      }
    });

    it('evaluates year-wrapping recurring date ranges across arbitrary years', async () => {
      const { user } = await harness.newUser();
      const [{ asset: marchAsset }, { asset: decemberAsset }, { asset: aprilAsset }] = await Promise.all([
        harness.newAsset({ ownerId: user.id, localDateTime: new Date('2026-03-01') }),
        harness.newAsset({ ownerId: user.id, localDateTime: new Date('1998-12-21') }),
        harness.newAsset({ ownerId: user.id, localDateTime: new Date('2000-04-08T00:00:00Z') }),
      ]);
      await harness.newAsset({ ownerId: user.id, localDateTime: new Date('2010-06-15') });

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          {
            method: 'frameleaf-plugin-core#assetDateFilter',
            config: {
              startDate: { day: 12, month: 12, year: 2000 },
              endDate: { day: 30, month: 3, year: 2001 },
              recurring: true,
            },
          },
          { method: 'frameleaf-plugin-core#assetFavorite' },
        ],
      });

      for (const [asset, shouldFavorite] of [
        [marchAsset, true],
        [decemberAsset, true],
        [aprilAsset, false],
      ] as const) {
        await runAssetWorkflow(workflow.id, asset.id);
        await expect(readAsset(asset.id)).resolves.toMatchObject({ isFavorite: shouldFavorite });
      }
    });
  });

  describe('webhook action', () => {
    afterEach(() => {
      vi.mocked(fetchAutomationHop).mockReset();
    });

    it('dispatches outbound POST requests via the automation hop guard (FL-1420)', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });
      vi.mocked(fetchAutomationHop).mockResolvedValue(new Response('') as never);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [
          {
            method: 'frameleaf-plugin-core#webhook',
            config: { url: 'https://hooks.example.test/upload', method: 'POST' },
          },
        ],
      });

      await expect(runAssetWorkflow(workflow.id, asset.id)).resolves.toBeUndefined();
      expect(fetchAutomationHop).toHaveBeenCalledWith(
        'https://hooks.example.test/upload',
        expect.objectContaining({ method: 'POST' }),
        { allowHomeNetwork: false },
      );
    });

    it('blocks unsigned webhook delivery to localhost (FL-1420)', async () => {
      const { user } = await harness.newUser();
      const { asset } = await harness.newAsset({ ownerId: user.id });
      const realModule = await vi.importActual<typeof import('src/utils/public-fetch.js')>('src/utils/public-fetch.js');
      vi.mocked(fetchAutomationHop).mockImplementation(realModule.fetchAutomationHop);

      const workflow = await registerWorkflow({
        ownerId: user.id,
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'frameleaf-plugin-core#webhook', config: { url: 'http://localhost', method: 'POST' } }],
      });

      try {
        await runAssetWorkflow(workflow.id, asset.id);
      } catch {
        // Refusing a blocked destination may reject the trigger call; verify the hop itself threw.
      }

      expect(vi.mocked(fetchAutomationHop).mock.results).toEqual([expect.objectContaining({ type: 'throw' })]);
    });
  });
});
