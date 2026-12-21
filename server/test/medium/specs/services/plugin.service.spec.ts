import { Kysely } from 'kysely';
import { WorkflowType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { DB } from 'src/schema/index.js';
import { PluginService } from 'src/services/plugin.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const sampleWasm = Buffer.from('some-wasm-binary-data');
const sampleDigest = Buffer.from('some-manifest-hash');

const createPluginHarness = (db: Kysely<DB> = sharedDb) =>
  newMediumService(PluginService, {
    database: db,
    real: [PluginRepository, AccessRepository],
    mock: [LoggingRepository],
  });

type UpsertArgs = Parameters<PluginRepository['upsert']>;

const registerPlugin = (
  ctx: ReturnType<typeof createPluginHarness>['ctx'],
  metadata: Omit<UpsertArgs[0], 'enabled' | 'templates' | 'wasmBytes' | 'sha256hash'>,
  methods: UpsertArgs[1] = [],
) =>
  ctx.get(PluginRepository).upsert(
    {
      enabled: true,
      templates: [],
      wasmBytes: sampleWasm,
      sha256hash: sampleDigest,
      ...metadata,
    },
    methods,
  );

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

afterEach(async () => {
  await sharedDb.deleteFrom('plugin').execute();
});

describe(PluginService.name, () => {
  describe('search', () => {
    it('returns an empty list when no plugins are installed', async () => {
      const { sut } = createPluginHarness();
      await expect(sut.search({})).resolves.toEqual([]);
    });

    it('returns an installed plugin that defines no workflow methods', async () => {
      const { ctx, sut } = createPluginHarness();

      const saved = await registerPlugin(ctx, {
        name: 'test-plugin',
        title: 'Test Plugin',
        description: 'A test plugin',
        author: 'Test Author',
        version: '1.0.0',
      });

      const found = await sut.search({});
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        id: saved.id,
        name: 'test-plugin',
        description: 'A test plugin',
        author: 'Test Author',
        version: '1.0.0',
        methods: [],
      });
    });

    it('includes method schemas and types for plugins with multiple methods', async () => {
      const { ctx, sut } = createPluginHarness();

      const expectedMethods = [
        {
          name: 'test-filter',
          title: 'Test Filter',
          description: 'A test filter',
          types: [WorkflowType.AssetV1],
          schema: { type: 'object' as const, properties: {} },
        },
        {
          name: 'test-action',
          title: 'Test Action',
          description: 'A test action',
          types: [WorkflowType.AssetV1],
          schema: { type: 'object' as const, properties: {} },
        },
      ];

      await registerPlugin(
        ctx,
        {
          name: 'full-plugin',
          title: 'Full Plugin',
          description: 'A plugin with multiple methods',
          author: 'Test Author',
          version: '1.0.0',
        },
        expectedMethods,
      );

      const found = await sut.search({});
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        name: 'full-plugin',
        methods: expectedMethods,
      });
    });

    it('maps each plugin to its own set of registered methods', async () => {
      const { ctx, sut } = createPluginHarness();

      await registerPlugin(
        ctx,
        {
          name: 'plugin-1',
          title: 'Plugin 1',
          description: 'First plugin',
          author: 'Author 1',
          version: '1.0.0',
        },
        [
          {
            name: 'filter-1',
            title: 'Filter 1',
            description: 'Filter for plugin 1',
            types: [WorkflowType.AssetV1],
          },
        ],
      );

      await registerPlugin(
        ctx,
        {
          name: 'plugin-2',
          title: 'Plugin 2',
          description: 'Second plugin',
          author: 'Author 2',
          version: '2.0.0',
        },
        [
          {
            name: 'action-2',
            title: 'Action 2',
            description: 'Action for plugin 2',
            types: [WorkflowType.AssetV1],
          },
        ],
      );

      const found = await sut.search({});
      expect(found).toHaveLength(2);
      expect(found[0].name).toBe('plugin-1');
      expect(found[0].methods).toHaveLength(1);
      expect(found[1].name).toBe('plugin-2');
      expect(found[1].methods).toHaveLength(1);
    });

    it('handles plugins declaring several filter and action methods without schemas', async () => {
      const { ctx, sut } = createPluginHarness();

      await registerPlugin(
        ctx,
        {
          name: 'multi-plugin',
          title: 'Multi Plugin',
          description: 'Plugin with multiple methods',
          author: 'Test Author',
          version: '1.0.0',
        },
        [
          {
            name: 'filter-a',
            title: 'Filter A',
            description: 'First filter',
            types: [WorkflowType.AssetV1],
            schema: undefined,
          },
          {
            name: 'filter-b',
            title: 'Filter B',
            description: 'Second filter',
            types: [WorkflowType.AssetV1],
            schema: undefined,
          },
          {
            name: 'action-x',
            title: 'Action X',
            description: 'First action',
            types: [WorkflowType.AssetV1],
            schema: undefined,
          },
          {
            name: 'action-y',
            title: 'Action Y',
            description: 'Second action',
            types: [WorkflowType.AssetV1],
            schema: undefined,
          },
        ],
      );

      const found = await sut.search({});
      expect(found).toHaveLength(1);
      expect(found[0].methods).toHaveLength(4);
    });
  });

  describe('get', () => {
    it('throws when requesting an unknown plugin id', async () => {
      const { sut } = createPluginHarness();
      await expect(sut.get('00000000-0000-0000-0000-000000000000')).rejects.toThrow('Plugin not found');
    });

    it('retrieves a single plugin by id together with its methods', async () => {
      const { ctx, sut } = createPluginHarness();

      const saved = await registerPlugin(
        ctx,
        {
          name: 'single-plugin',
          title: 'Single Plugin',
          description: 'A single plugin',
          author: 'Test Author',
          version: '1.0.0',
        },
        [
          {
            name: 'single-filter',
            title: 'Single Filter',
            description: 'A single filter',
            types: [WorkflowType.AssetV1],
            schema: undefined,
          },
          {
            name: 'single-action',
            title: 'Single Action',
            description: 'A single action',
            types: [WorkflowType.AssetV1],
            schema: undefined,
          },
        ],
      );

      const retrieved = await sut.get(saved.id);
      expect(retrieved).toMatchObject({
        id: saved.id,
        name: 'single-plugin',
        methods: [
          { name: 'single-filter', title: 'Single Filter' },
          { name: 'single-action', title: 'Single Action' },
        ],
      });
    });
  });
});
