import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { BadRequestException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { PluginManifestDto } from 'src/dtos/plugin-manifest.dto.js';
import { JobName, UserMetadataKey, WorkflowIssueCode, WorkflowType } from 'src/enum.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { workflowActions } from 'src/utils/workflow-definition.js';
import { factory, newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const webhookSchema = {
  type: 'object',
  properties: {
    url: { type: 'string', title: 'URL' },
    headerName: { type: 'string' },
    headerValue: { type: 'string' },
  },
  required: ['url'],
};

const methods = [
  {
    id: newUuid(),
    name: 'assetTypeFilter',
    pluginName: 'frameleaf-plugin-core',
    types: [WorkflowType.AssetV1],
    schema: null,
  },
  {
    id: newUuid(),
    name: 'webhook',
    pluginName: 'frameleaf-plugin-core',
    types: [WorkflowType.AssetV1],
    schema: webhookSchema,
  },
];

describe(WorkflowService.name, () => {
  let sut: WorkflowService;
  let mocks: ServiceMocks;
  const auth = factory.auth();
  const workflowId = newUuid();

  /** The repository echoes what it stores, as the database would. */
  const stored = (overrides: Record<string, unknown> = {}) => ({
    id: workflowId,
    name: 'Receipts',
    description: null,
    trigger: WorkflowTrigger.AssetCreate,
    enabled: false,
    logging: true,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    updatedAt: new Date('2026-09-01T00:00:00Z'),
    steps: [],
    definition: null,
    ...overrides,
  });

  beforeEach(() => {
    ({ sut, mocks } = newTestService(WorkflowService));
    mocks.plugin.getForValidation.mockResolvedValue(methods as never);
    mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set([workflowId]));
    mocks.workflow.create.mockImplementation((dto, definition) =>
      Promise.resolve(stored({ ...dto, definition }) as never),
    );
    mocks.workflow.update.mockImplementation((_id, dto, replacement) =>
      Promise.resolve(stored({ ...dto, ...(replacement && { definition: replacement.definition }) }) as never),
    );
  });

  describe('import and export', () => {
    it('discovers every trigger and installed automation template on the new endpoint', async () => {
      mocks.plugin.search.mockResolvedValue([
        {
          name: 'sample',
          methods: [],
          templates: [
            { name: 'scheduled', title: 'Scheduled', description: '', trigger: WorkflowTrigger.Schedule, steps: [] },
          ],
        },
      ] as never);
      const discovery = await sut.discovery(auth);
      expect(discovery.triggers.map(({ trigger }) => trigger)).toEqual(
        expect.arrayContaining([WorkflowTrigger.AssetChanged, WorkflowTrigger.Schedule, WorkflowTrigger.AssetCreate]),
      );
      expect(discovery.templates).toEqual([
        expect.objectContaining({ key: 'sample#scheduled', trigger: WorkflowTrigger.Schedule }),
      ]);
      expect(mocks.plugin.search).toHaveBeenCalledWith({ enabled: true });
    });

    it('discovers every core plugin template with its gallery fields, scheduled and change-driven ones included (FL-1970)', async () => {
      // the manifest as the plugin import stores it, so discovery sees what a real server would
      const raw = JSON.parse(
        readFileSync(new URL('../../../packages/plugin-core/manifest.json', import.meta.url), 'utf8'),
      ) as unknown;
      const manifest = PluginManifestDto.schema.parse(raw);
      mocks.plugin.search.mockResolvedValue([
        { name: manifest.name, templates: manifest.templates, methods: manifest.methods },
      ] as never);
      // an administrator with Cloud Backup is offered every template, Back up to Cloud now included
      mocks.systemMetadata.get.mockResolvedValue({ frameleafCloud: { cloudBackup: { enabled: true } } });
      clearConfigCache();
      const admin = await sut.discovery(factory.auth({ user: { isAdmin: true } }));
      const templates = [...admin.templates, ...admin.otherTemplates];
      expect(templates).toHaveLength(manifest.templates.length);
      // FL-1972: templates on a Frameleaf event are listed apart, and only to administrators
      expect(admin.otherTemplates.map(({ trigger }) => trigger)).toContain(WorkflowTrigger.CloudBackupFailed);
      expect(admin.templates.map(({ trigger }) => trigger)).not.toContain(WorkflowTrigger.CloudBackupFailed);
      const member = await sut.discovery(factory.auth({ user: { isAdmin: false } }));
      // a member gets the newer photo triggers' templates (FL-1974), never one on a Frameleaf event
      expect(member.otherTemplates.map(({ trigger }) => trigger)).not.toContain(WorkflowTrigger.CloudBackupFailed);
      expect(member.otherTemplates.map(({ trigger }) => trigger)).toContain(WorkflowTrigger.AssetFavorited);
      const byName = new Map(templates.map((template) => [template.key.split('#', 2)[1], template]));
      for (const template of manifest.templates) {
        const { name, icon, categories, source, schedule, blanks, suggest } = template;
        // compared as sent: a date filter is a Date here and text in the manifest
        expect(JSON.parse(JSON.stringify(byName.get(name))), name).toMatchObject(
          JSON.parse(JSON.stringify({ icon, categories, source, schedule, blanks, suggest })) as object,
        );
      }
      expect(byName.get('best')).toMatchObject({
        trigger: WorkflowTrigger.Schedule,
        schedule: { cron: '0 9 * * 0' },
        source: { filter: { technicalScore: { gt: 0.85 } }, rollingDates: [{ field: 'takenAt', days: 7 }] },
      });
      expect(byName.get('portfolio')).toMatchObject({
        trigger: WorkflowTrigger.AssetChanged,
        source: { filter: { rating: { eq: 5 } } },
        blanks: [{ key: 'camera', kind: 'text', path: 'source.filter.model.like' }],
      });
    });

    it('leaves out Back up to Cloud now, and templates using it, unless an administrator has Cloud Backup (FL-1973)', async () => {
      const method = { name: 'backUpToCloud', uiHints: ['NeedsCloudBackup'] };
      const template = {
        name: 'backup',
        title: 'Backup',
        description: '',
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ method: 'sample#backUpToCloud', config: {} }],
      };
      mocks.plugin.search.mockResolvedValue([{ name: 'sample', methods: [method], templates: [template] }] as never);

      const off = await sut.discovery(factory.auth({ user: { isAdmin: true } }));
      expect(off.unavailableMethods).toEqual(['sample#backUpToCloud']);
      expect(off.templates).toEqual([]);

      mocks.systemMetadata.get.mockResolvedValue({ frameleafCloud: { cloudBackup: { enabled: true } } });
      clearConfigCache();
      const admin = await sut.discovery(factory.auth({ user: { isAdmin: true } }));
      expect(admin.unavailableMethods).toEqual([]);
      expect(admin.templates).toHaveLength(1);
      const member = await sut.discovery(factory.auth({ user: { isAdmin: false } }));
      expect(member.unavailableMethods).toEqual(['sample#backUpToCloud']);
    });

    it('lists Frameleaf events apart from the published triggers, to administrators only (FL-819)', async () => {
      mocks.plugin.search.mockResolvedValue([]);
      const member = await sut.discovery(factory.auth({ user: { isAdmin: false } }));
      const admin = await sut.discovery(factory.auth({ user: { isAdmin: true } }));
      for (const discovery of [member, admin]) {
        expect(discovery.triggers.map(({ trigger }) => trigger)).not.toContain(WorkflowTrigger.CloudBackupFailed);
      }
      expect(member.eventTriggers).toEqual([]);
      expect(admin.eventTriggers).toEqual(
        expect.arrayContaining([
          { trigger: WorkflowTrigger.CloudBackupFailed, event: 'cloud.backup.failed' },
          { trigger: WorkflowTrigger.StudioExportCompleted, event: 'studio.export.completed' },
        ]),
      );
      expect(admin.eventTriggers).toHaveLength(5);
    });

    it('keeps legacy trigger discovery within the original closed enum', () => {
      expect(sut.getTriggers().map(({ trigger }) => trigger)).toEqual([
        WorkflowTrigger.AssetCreate,
        WorkflowTrigger.AssetMetadataExtraction,
        WorkflowTrigger.AssetTagged,
      ]);
    });

    const imported = {
      trigger: WorkflowTrigger.AssetCreate,
      name: 'Imported',
      enabled: false,
      extra: { source: 'another-server', legacyDefinition: { trigger: 'Asset upload' } },
      steps: [
        { method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['IMAGE'], futureOption: true } },
        { method: 'third-party#faceCount', config: { minimum: 2 }, enabled: false, extra: { note: 'keep me' } },
      ],
    };

    it('stores unknown methods, parameters and fields paused, and runs only installed steps', async () => {
      const response = await sut.create(auth, imported);

      const [dto, definition, runnable] = mocks.workflow.create.mock.calls[0]!;
      expect(dto).toMatchObject({ enabled: false, trigger: WorkflowTrigger.AssetCreate, ownerId: auth.user.id });
      expect(definition.extra).toEqual(imported.extra);
      expect(
        workflowActions(definition.steps).map(({ method, config, enabled, extra }) => ({
          method,
          config,
          enabled,
          extra,
        })),
      ).toEqual([
        {
          method: 'frameleaf-plugin-core#assetTypeFilter',
          config: { allowedTypes: ['IMAGE'], futureOption: true },
          enabled: true,
          extra: {},
        },
        { method: 'third-party#faceCount', config: { minimum: 2 }, enabled: false, extra: { note: 'keep me' } },
      ]);
      expect(runnable).toEqual([
        expect.objectContaining({ id: definition.steps[0]!.id, order: 0, pluginMethodId: methods[0]!.id }),
      ]);
      expect(response.issues).toEqual([
        expect.objectContaining({ step: 1, code: WorkflowIssueCode.MethodUnavailable }),
      ]);
    });

    it('round-trips an export into an identical definition', async () => {
      const created = await sut.create(auth, imported);
      mocks.workflow.get.mockResolvedValue(
        stored({ name: created.name, definition: mocks.workflow.create.mock.calls[0]![1] }) as never,
      );

      const exported = await sut.share(auth, workflowId);
      await sut.create(auth, { ...exported, enabled: false });

      const first = mocks.workflow.create.mock.calls[0]![1];
      const second = mocks.workflow.create.mock.calls[1]![1];
      const withoutIds = (definition: typeof first) => ({
        ...definition,
        steps: definition.steps.map(({ id: _, ...step }) => step),
      });
      expect(withoutIds(second)).toEqual(withoutIds(first));
    });

    it('refuses to enable an unsupported definition and stores nothing', async () => {
      await expect(sut.create(auth, { ...imported, enabled: true })).rejects.toThrow(
        /Pause this workflow before saving. Step 2: this plugin method is unavailable/,
      );
      expect(mocks.workflow.create).not.toHaveBeenCalled();
    });

    it('keeps an unavailable trigger in the definition without inventing one', async () => {
      const response = await sut.create(auth, { trigger: 'FutureTrigger', enabled: false, steps: [] });

      const [dto, definition] = mocks.workflow.create.mock.calls[0]!;
      expect(dto.trigger).toBe(WorkflowTrigger.AssetCreate);
      expect(definition.trigger).toBe('FutureTrigger');
      expect(response.trigger).toBe('FutureTrigger');
      expect(response.issues).toEqual([expect.objectContaining({ code: WorkflowIssueCode.TriggerUnavailable })]);
      expect(sut.getTriggers().map(({ trigger }) => trigger)).not.toContain('FutureTrigger');
    });

    it('refuses definitions that are not ordinary JSON or too large', async () => {
      await expect(
        sut.create(auth, {
          trigger: WorkflowTrigger.AssetCreate,
          enabled: false,
          steps: [{ method: 'frameleaf-plugin-core#assetTypeFilter', config: { value: 'x'.repeat(300_000) } }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('enabling', () => {
    it('refuses a step whose parameters do not match the installed schema', async () => {
      await expect(
        sut.create(auth, {
          trigger: WorkflowTrigger.AssetCreate,
          enabled: true,
          steps: [{ method: 'frameleaf-plugin-core#webhook', config: {} }],
        }),
      ).rejects.toThrow(/URL is required/);
    });

    it.each([
      ['an empty list', 'assetAddTags', { tags: [] }, /Step 1: Tags is required/],
      ['blank text', 'notifyMe', { title: '  ' }, /Step 1: Title is required/],
      ['a missing field', 'assetAddToAlbums', {}, /Step 1: Albums is required/],
    ])('refuses an action whose required field is %s, even when paused (FL-2242)', async (_, name, config, message) => {
      const core = PluginManifestDto.schema.parse(
        JSON.parse(readFileSync(new URL('../../../packages/plugin-core/manifest.json', import.meta.url), 'utf8')),
      );
      mocks.plugin.getForValidation.mockResolvedValue(
        core.methods.map((method) => ({
          id: newUuid(),
          pluginName: core.name,
          name: method.name,
          types: method.types,
          schema: method.schema ?? null,
        })) as never,
      );
      const steps = [{ method: `frameleaf-plugin-core#${name}`, config }];
      await expect(sut.create(auth, { trigger: WorkflowTrigger.AssetCreate, enabled: false, steps })).rejects.toThrow(
        message,
      );
      expect(mocks.workflow.create).not.toHaveBeenCalled();

      mocks.workflow.get.mockResolvedValue(stored() as never);
      await expect(sut.update(auth, workflowId, { steps })).rejects.toThrow(message);
      expect(mocks.workflow.update).not.toHaveBeenCalled();
    });

    it('refuses to enable a stored workflow that can no longer run, without changing it', async () => {
      mocks.workflow.get.mockResolvedValue(
        stored({
          definition: {
            version: 1,
            trigger: WorkflowTrigger.AssetCreate,
            extra: {},
            steps: [{ id: newUuid(), method: 'removed-plugin#method', config: {}, enabled: true, extra: {} }],
          },
        }) as never,
      );

      await expect(sut.update(auth, workflowId, { enabled: true })).rejects.toThrow(/unavailable/);
      expect(mocks.workflow.update).not.toHaveBeenCalled();
    });

    it('returns the tree of a definition with a block, and refuses a save that would drop it (FL-1975)', async () => {
      const definition = {
        version: 2,
        trigger: WorkflowTrigger.AssetCreate,
        extra: {},
        steps: [
          {
            id: newUuid(),
            kind: 'split',
            name: null,
            extra: {},
            paths: [
              { id: newUuid(), name: null, source: { filter: {} }, extra: {}, steps: [] },
              { id: newUuid(), name: null, source: null, extra: {}, steps: [] },
            ],
          },
        ],
      };
      mocks.workflow.get.mockResolvedValue(stored({ definition }) as never);
      const response = await sut.get(auth, workflowId);
      expect(response).toMatchObject({ needsAdvanced: true, steps: [], tree: [{ kind: 'split' }] });
      await expect(sut.update(auth, workflowId, { steps: [] })).rejects.toThrow(/Advanced/);
      expect(mocks.workflow.update).not.toHaveBeenCalled();
    });

    it('pauses without re-evaluating or rewriting the definition', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: true }) as never);

      await sut.update(auth, workflowId, { enabled: false });

      expect(mocks.workflow.update).toHaveBeenCalledWith(workflowId, { enabled: false }, undefined);
    });
  });

  describe('credentials', () => {
    const stepId = newUuid();
    const secretDefinition = {
      version: 1 as const,
      trigger: WorkflowTrigger.AssetCreate,
      extra: {},
      steps: [
        {
          id: stepId,
          method: 'frameleaf-plugin-core#webhook',
          config: { url: 'https://hooks.example.test', headerName: 'Authorization', headerValue: 'Bearer s3cret' },
          enabled: true,
          extra: {},
        },
      ],
    };

    beforeEach(() => {
      mocks.workflow.get.mockResolvedValue(stored({ definition: secretDefinition }) as never);
    });

    it('never returns a stored credential, and says where one is kept', async () => {
      const response = await sut.get(auth, workflowId);

      expect(response.steps[0]).toMatchObject({
        id: stepId,
        config: { url: 'https://hooks.example.test', headerName: 'Authorization' },
        storedSecrets: ['headerValue'],
      });
      expect(JSON.stringify(response)).not.toContain('s3cret');
      expect(JSON.stringify(await sut.share(auth, workflowId))).not.toContain('s3cret');
    });

    describe('in additional fields', () => {
      const withExtraSecrets = {
        ...secretDefinition,
        extra: { integration: { apiKey: 'workflow-key-1', region: 'eu' } },
        steps: [{ ...secretDefinition.steps[0], extra: { remote: { token: 'step-token-1', label: 'hook' } } }],
      };

      beforeEach(() => {
        mocks.workflow.get.mockResolvedValue(stored({ definition: withExtraSecrets }) as never);
      });

      it('never returns a credential-shaped value kept in extra', async () => {
        const response = await sut.get(auth, workflowId);
        const shared = await sut.share(auth, workflowId);
        mocks.workflow.search.mockResolvedValue([stored({ definition: withExtraSecrets })] as never);
        const listed = await sut.search(auth, {});

        expect(response.extra).toEqual({ integration: { region: 'eu' } });
        expect(response.steps[0]!.extra).toEqual({ remote: { label: 'hook' } });
        for (const body of [response, shared, listed]) {
          expect(JSON.stringify(body)).not.toContain('workflow-key-1');
          expect(JSON.stringify(body)).not.toContain('step-token-1');
        }
      });

      it('keeps the stored extra credentials when the returned definition is saved back', async () => {
        const response = await sut.get(auth, workflowId);

        await sut.update(auth, workflowId, {
          extra: response.extra,
          steps: response.steps.map(({ id, method, extra }) => ({
            id,
            method,
            config: { url: 'https://hooks.example.test', headerName: 'Authorization' },
            extra,
          })),
        });

        const replacement = mocks.workflow.update.mock.calls[0]![2]!.definition;
        expect(replacement.extra).toEqual({ integration: { apiKey: 'workflow-key-1', region: 'eu' } });
        expect(replacement.steps[0]!.extra).toEqual({ remote: { token: 'step-token-1', label: 'hook' } });
        expect(workflowActions(replacement.steps)[0]!.config).toMatchObject({ headerValue: 'Bearer s3cret' });
      });

      it('keeps the workflow extra credentials when only the steps are saved', async () => {
        await sut.update(auth, workflowId, {
          steps: [
            {
              id: stepId,
              method: 'frameleaf-plugin-core#webhook',
              config: { url: 'https://hooks.example.test', headerName: 'Authorization' },
            },
          ],
        });

        const replacement = mocks.workflow.update.mock.calls[0]![2]!.definition;
        expect(replacement.extra).toEqual(withExtraSecrets.extra);
      });

      it('keeps the stored step extra, credentials included, when a step is saved without extra', async () => {
        await sut.update(auth, workflowId, {
          steps: [
            {
              id: stepId,
              method: 'frameleaf-plugin-core#webhook',
              config: { url: 'https://hooks.example.test', headerName: 'Authorization' },
            },
          ],
        });

        expect(mocks.workflow.update.mock.calls[0]![2]!.definition.steps[0]!.extra).toEqual({
          remote: { token: 'step-token-1', label: 'hook' },
        });
      });

      it('does not carry a step extra over to a different method', async () => {
        await sut.update(auth, workflowId, {
          steps: [{ id: stepId, method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['IMAGE'] } }],
        });

        expect(mocks.workflow.update.mock.calls[0]![2]!.definition.steps[0]!.extra).toEqual({});
      });

      it('replaces an extra credential that is sent', async () => {
        await sut.update(auth, workflowId, { extra: { integration: { apiKey: 'workflow-key-2', region: 'eu' } } });

        expect(mocks.workflow.update.mock.calls[0]![2]!.definition.extra).toEqual({
          integration: { apiKey: 'workflow-key-2', region: 'eu' },
        });
      });
    });

    it('keeps a stored credential the edit leaves out, for the same step and method', async () => {
      await sut.update(auth, workflowId, {
        steps: [
          {
            id: stepId,
            method: 'frameleaf-plugin-core#webhook',
            config: { url: 'https://hooks.example.test', headerName: 'Authorization' },
          },
        ],
      });

      const replacement = mocks.workflow.update.mock.calls[0]![2];
      expect(workflowActions(replacement!.definition.steps)[0]!.config).toEqual({
        url: 'https://hooks.example.test',
        headerName: 'Authorization',
        headerValue: 'Bearer s3cret',
      });
    });

    it('requires a credential again when the destination changes', async () => {
      await expect(
        sut.update(auth, workflowId, {
          steps: [{ id: stepId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://other.test' } }],
        }),
      ).rejects.toThrow(/Re-enter stored credentials/);
      expect(mocks.workflow.update).not.toHaveBeenCalled();
    });

    it.each(['replacement-signing-secret', ''])(
      'accepts explicit signing-secret replacement or removal (%j)',
      async (secret) => {
        mocks.workflow.get.mockResolvedValue(
          stored({
            definition: {
              ...secretDefinition,
              steps: [
                { ...secretDefinition.steps[0], config: { url: 'https://old.test', secret: 'old-signing-secret' } },
              ],
            },
          }) as never,
        );

        await expect(
          sut.update(auth, workflowId, {
            steps: [{ id: stepId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://new.test' } }],
          }),
        ).rejects.toThrow(/Re-enter stored credentials/);
        expect(mocks.workflow.update).not.toHaveBeenCalled();

        await sut.update(auth, workflowId, {
          steps: [{ id: stepId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://new.test', secret } }],
        });
        expect(workflowActions(mocks.workflow.update.mock.calls[0]![2]!.definition.steps)[0]!.config).toEqual({
          url: 'https://new.test',
          secret,
        });
      },
    );

    it('replaces or clears a credential that is sent', async () => {
      await sut.update(auth, workflowId, {
        steps: [
          { id: stepId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://h.test', headerValue: '' } },
        ],
      });

      const replacement = mocks.workflow.update.mock.calls[0]![2];
      expect(workflowActions(replacement!.definition.steps)[0]!.config).toEqual({
        url: 'https://h.test',
        headerValue: '',
      });
    });

    it('does not hand a credential to a different step or method', async () => {
      await sut.update(auth, workflowId, {
        steps: [{ method: 'frameleaf-plugin-core#webhook', config: { url: 'https://other.test' } }],
      });

      const replacement = mocks.workflow.update.mock.calls[0]![2];
      expect(workflowActions(replacement!.definition.steps)[0]!.config).toEqual({ url: 'https://other.test' });
    });

    it('keeps two different webhook credentials with their ids when the steps are reordered', async () => {
      const secondId = newUuid();
      mocks.workflow.get.mockResolvedValue(
        stored({
          definition: {
            ...secretDefinition,
            steps: [
              { ...secretDefinition.steps[0], config: { url: 'https://a.test', headerValue: 'secret-a' } },
              {
                ...secretDefinition.steps[0],
                id: secondId,
                config: { url: 'https://b.test', headerValue: 'secret-b' },
              },
            ],
          },
        }) as never,
      );

      await sut.update(auth, workflowId, {
        steps: [
          { id: secondId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://b.test' } },
          { id: stepId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://a.test' } },
        ],
      });

      expect(
        workflowActions(mocks.workflow.update.mock.calls[0]![2]!.definition.steps).map(({ id, config }) => ({
          id,
          config,
        })),
      ).toEqual([
        { id: secondId, config: { url: 'https://b.test', headerValue: 'secret-b' } },
        { id: stepId, config: { url: 'https://a.test', headerValue: 'secret-a' } },
      ]);
    });

    it('does not restore a credential twice from a duplicate step id', async () => {
      await sut.update(auth, workflowId, {
        steps: [
          {
            id: stepId,
            method: 'frameleaf-plugin-core#webhook',
            config: { url: 'https://hooks.example.test', headerName: 'Authorization' },
          },
          { id: stepId, method: 'frameleaf-plugin-core#webhook', config: { url: 'https://other.test' } },
        ],
      });
      const steps = workflowActions(mocks.workflow.update.mock.calls[0]![2]!.definition.steps);
      expect(steps[0]!.config).toMatchObject({ headerValue: 'Bearer s3cret' });
      expect(steps[1]!.id).not.toBe(stepId);
      expect(steps[1]!.config).toEqual({ url: 'https://other.test' });
    });

    it('rejects prototype keys on create and credential restoration without changing Object.prototype', async () => {
      const malicious = JSON.parse('{"nested":{"__proto__":{"token":"probe"}}}') as Record<string, unknown>;
      await expect(
        sut.create(auth, {
          trigger: WorkflowTrigger.AssetCreate,
          enabled: false,
          steps: [{ method: 'frameleaf-plugin-core#webhook', config: malicious }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.workflow.create).not.toHaveBeenCalled();

      mocks.workflow.get.mockResolvedValue(
        stored({
          definition: { ...secretDefinition, steps: [{ ...secretDefinition.steps[0], config: malicious }] },
        }) as never,
      );
      await expect(
        sut.update(auth, workflowId, {
          steps: [{ id: stepId, method: 'frameleaf-plugin-core#webhook', config: {} }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.workflow.update).not.toHaveBeenCalled();
      expect(Object.hasOwn(Object.prototype, 'token')).toBe(false);
    });
  });

  describe('retryRun', () => {
    const runId = newUuid();
    const assetId = newUuid();

    it('queues the next attempt of the run as a manual retry', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: true }) as never);
      mocks.workflow.getLatestRunAttempt.mockResolvedValue({ runId, triggerDataId: assetId, attempt: 1 } as never);

      await sut.retryRun(auth, workflowId, runId);

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.WorkflowAssetTrigger,
        data: { workflowId, assetId, runId, attempt: 2, manual: true, executionId: expect.any(String) },
      });
    });

    it('refuses to retry a paused workflow', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: false }) as never);
      mocks.workflow.getLatestRunAttempt.mockResolvedValue({ runId, triggerDataId: assetId, attempt: 0 } as never);
      mocks.workflow.isManualBatchRun.mockResolvedValue(false);

      await expect(sut.retryRun(auth, workflowId, runId)).rejects.toThrow(/Enable this workflow/);
      expect(mocks.workflow.isManualBatchRun).toHaveBeenCalledWith(workflowId, runId);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('retries a photo of a one-time run on the library while the automation is off (FL-1970)', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: false }) as never);
      mocks.workflow.getLatestRunAttempt.mockResolvedValue({ runId, triggerDataId: assetId, attempt: 1 } as never);
      mocks.workflow.isManualBatchRun.mockResolvedValue(true);

      await sut.retryRun(auth, workflowId, runId);

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.WorkflowAssetTrigger,
        data: {
          workflowId,
          assetId,
          runId,
          attempt: 2,
          manual: true,
          runsWhileOff: true,
          executionId: expect.any(String),
        },
      });
    });

    it('refuses to retry a run without the photo that started it', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: true }) as never);
      mocks.workflow.getLatestRunAttempt.mockResolvedValue(undefined);

      await expect(sut.retryRun(auth, workflowId, runId)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('requires update access to the workflow', async () => {
      mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.retryRun(auth, workflowId, runId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('a one-time run on the library (FL-1970)', () => {
    const definition = {
      version: 1,
      trigger: WorkflowTrigger.AssetCreate,
      source: { filter: {} },
      extra: {},
      steps: [
        {
          id: newUuid(),
          method: 'frameleaf-plugin-core#webhook',
          config: { url: 'https://hooks.example.test' },
          enabled: true,
          extra: {},
        },
      ],
    };
    const batch = {
      id: newUuid(),
      workflowId,
      status: 'pending',
      reason: 'manual',
      total: 3,
      completed: 0,
      skipped: 0,
      failed: 0,
      error: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      finishedAt: null,
      snapshotAt: new Date(),
    };

    beforeEach(() => {
      (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vi.fn().mockResolvedValue({
        machineLearning: { nsfwDetection: { enabled: false }, imageDescription: { enabled: false } },
      });
      mocks.workflow.createBatch.mockResolvedValue(batch as never);
    });

    it('starts on an automation that is off, which stays off', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: false, definition }) as never);

      await expect(sut.runBatch(auth, workflowId)).resolves.toMatchObject({ id: batch.id, reason: 'manual' });

      expect(mocks.workflow.createBatch).toHaveBeenCalledWith(
        expect.objectContaining({ workflowId, reason: 'manual', source: definition.source }),
      );
      // FL-2119: the job worker is told, so the run does not sit at Pending until its next pass
      expect(mocks.websocket.serverSend).toHaveBeenCalledWith('WorkflowRunRequested', { workflowId });
      expect(mocks.workflow.update).not.toHaveBeenCalled();
    });

    it('never starts a scheduled run of an automation that is off', async () => {
      mocks.workflow.get.mockResolvedValue(stored({ enabled: false, definition }) as never);

      await expect(sut.runBatch(auth, workflowId, 'schedule')).rejects.toThrow(/Enable this workflow/);
      expect(mocks.workflow.createBatch).not.toHaveBeenCalled();
    });

    it('refuses an automation that needs attention, with the reason', async () => {
      mocks.workflow.get.mockResolvedValue(
        stored({
          enabled: false,
          definition: { ...definition, steps: [{ ...definition.steps[0], method: 'frameleaf-plugin-core#gone' }] },
        }) as never,
      );

      await expect(sut.runBatch(auth, workflowId)).rejects.toThrow(/Step 1: this plugin method is unavailable/);
      expect(mocks.workflow.createBatch).not.toHaveBeenCalled();
    });

    it('still refuses an automation that runs on a Frameleaf event while it is off', async () => {
      mocks.workflow.get.mockResolvedValue(
        stored({
          enabled: false,
          trigger: WorkflowTrigger.CloudBackupFailed,
          definition: { version: 1, trigger: WorkflowTrigger.CloudBackupFailed, steps: [], extra: {} },
        }) as never,
      );

      await expect(sut.runBatch(auth, workflowId)).rejects.toThrow(
        'This workflow runs each time its event happens in Frameleaf',
      );
      expect(mocks.workflow.createBatch).not.toHaveBeenCalled();
    });
  });
});

describe('workflow source persistence', () => {
  it('stores source beside the definition instead of writing unknown workflow columns', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    mocks.plugin.getForValidation.mockResolvedValue([]);
    mocks.workflow.create.mockImplementation((dto, definition) =>
      Promise.resolve({
        id: newUuid(),
        createdAt: new Date(),
        updatedAt: new Date(),
        name: null,
        description: null,
        logging: false,
        ...dto,
        definition,
        steps: [],
      } as never),
    );
    const source = { filter: { rating: { gte: 4 } } };
    const result = await sut.create(factory.auth(), { trigger: 'AssetChanged', source, steps: [] });
    expect(result.source).toEqual(source);
    expect(mocks.workflow.create.mock.calls[0]?.[0]).not.toHaveProperty('source');
  });
});

it('previews a saved credential-dependent workflow without requiring its secret back from the client', async () => {
  const { sut, mocks } = newTestService(WorkflowService);
  const id = newUuid(),
    stepId = newUuid();
  const auth = factory.auth();
  mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set([id]));
  mocks.workflow.get.mockResolvedValue({
    id,
    name: 'secret',
    enabled: true,
    logging: true,
    trigger: 'AssetChanged',
    createdAt: new Date(),
    updatedAt: new Date(),
    steps: [],
    definition: {
      version: 1,
      trigger: 'AssetChanged',
      source: { filter: {} },
      extra: {},
      steps: [{ id: stepId, method: 'plugin#http', config: { apiKey: 'stored-secret' }, enabled: true, extra: {} }],
    },
  } as never);
  mocks.plugin.getForValidation.mockResolvedValue([
    {
      id: newUuid(),
      pluginName: 'plugin',
      name: 'http',
      types: [WorkflowType.AssetV1],
      schema: { type: 'object', properties: { apiKey: { type: 'string' } }, required: ['apiKey'] },
    },
  ]);
  mocks.workflow.previewSource.mockResolvedValue({ count: 0, exampleAssetIds: [] });
  const result = await sut.preview(auth, {
    workflowId: id,
    trigger: 'AssetChanged',
    source: { filter: {} },
    steps: [{ id: stepId, method: 'plugin#http', config: {} }],
  } as never);
  expect(result.issues).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('stored-secret');
  expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
});

describe('preview with filter steps (FL-729)', () => {
  const coreMethod = (name: string) => ({
    id: newUuid(),
    pluginName: 'frameleaf-plugin-core',
    name,
    types: [WorkflowType.AssetV1],
    schema: null,
  });
  const previewAsset = (type: string) => ({
    id: newUuid(),
    type,
    localDateTime: new Date('2026-10-01T00:00:00Z'),
    originalPath: '/a.jpg',
    originalFileName: 'a.jpg',
    tags: [],
    exifInfo: null,
  });
  const setup = () => {
    const { sut, mocks } = newTestService(WorkflowService);
    mocks.plugin.getForValidation.mockResolvedValue([
      coreMethod('assetTypeFilter'),
      coreMethod('assetAddTags'),
      { ...coreMethod('faces'), pluginName: 'third-party' },
    ]);
    return { sut, mocks };
  };

  it('counts only what the built-in filters keep, and runs no step', async () => {
    const { sut, mocks } = setup();
    const video = previewAsset('VIDEO');
    mocks.workflow.previewAssets.mockResolvedValue([previewAsset('IMAGE'), video, previewAsset('IMAGE')] as never);
    const result = await sut.preview(factory.auth(), {
      trigger: 'AssetCreate',
      source: { filter: {} },
      steps: [
        { method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['VIDEO'] } },
        { method: 'frameleaf-plugin-core#assetAddTags', config: { tags: [] } },
        { method: 'third-party#faces', config: {} },
        { method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['IMAGE'] }, enabled: false },
      ],
    } as never);
    expect(result).toMatchObject({
      count: 1,
      exampleAssetIds: [video.id],
      partial: false,
      steps: [
        { method: 'frameleaf-plugin-core#assetTypeFilter', result: 'filtered', remaining: 1 },
        { method: 'frameleaf-plugin-core#assetAddTags', result: 'skipped', remaining: 1 },
        { method: 'third-party#faces', result: 'unchecked', remaining: 1 },
        { method: 'frameleaf-plugin-core#assetTypeFilter', result: 'disabled', remaining: null },
      ],
    });
    expect(mocks.workflow.previewSource).not.toHaveBeenCalled();
    expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
  });

  it('says the count is a lower bound when there are more matches than it checks', async () => {
    const { sut, mocks } = setup();
    mocks.workflow.previewAssets.mockResolvedValue(
      Array.from({ length: 10_001 }, () => previewAsset('VIDEO')) as never,
    );
    const result = await sut.preview(factory.auth(), {
      trigger: 'AssetCreate',
      source: { filter: {} },
      steps: [{ method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['VIDEO'] } }],
    } as never);
    expect(mocks.workflow.previewAssets).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      undefined,
      expect.any(Boolean),
      10_001,
    );
    expect(result).toMatchObject({ count: 10_000, partial: true });
    expect(result.exampleAssetIds).toHaveLength(12);
  });

  it('does not run a regular-expression filter on the server, and says it cannot check it', async () => {
    const { sut, mocks } = setup();
    mocks.plugin.getForValidation.mockResolvedValue([coreMethod('assetFileFilter'), coreMethod('assetTypeFilter')]);
    const video = previewAsset('VIDEO');
    mocks.workflow.previewAssets.mockResolvedValue([previewAsset('IMAGE'), video] as never);
    const result = await sut.preview(factory.auth(), {
      trigger: 'AssetCreate',
      source: { filter: {} },
      steps: [
        { method: 'frameleaf-plugin-core#assetFileFilter', config: { pattern: '(a+)+$', matchType: 'regex' } },
        { method: 'frameleaf-plugin-core#assetTypeFilter', config: { allowedTypes: ['VIDEO'] } },
      ],
    } as never);
    expect(result).toMatchObject({
      count: 1,
      exampleAssetIds: [video.id],
      steps: [
        { method: 'frameleaf-plugin-core#assetFileFilter', result: 'unchecked', remaining: 2 },
        { method: 'frameleaf-plugin-core#assetTypeFilter', result: 'filtered', remaining: 1 },
      ],
    });
  });

  it('keeps the plain count when no built-in filter is enabled', async () => {
    const { sut, mocks } = setup();
    mocks.workflow.previewSource.mockResolvedValue({ count: 80, exampleAssetIds: [] });
    const result = await sut.preview(factory.auth(), {
      trigger: 'AssetCreate',
      source: { filter: {} },
      steps: [{ method: 'frameleaf-plugin-core#assetAddTags', config: { tags: [] } }],
    } as never);
    expect(result).toMatchObject({
      count: 80,
      partial: false,
      steps: [{ method: 'frameleaf-plugin-core#assetAddTags', result: 'skipped', remaining: null }],
    });
    expect(mocks.workflow.previewAssets).not.toHaveBeenCalled();
  });
});

describe('Frameleaf event workflows (FL-819)', () => {
  const eventMethods = [{ ...methods[1], types: [WorkflowType.AssetV1, WorkflowType.EventV1] }, methods[0]];
  const setup = () => {
    const { sut, mocks } = newTestService(WorkflowService);
    mocks.plugin.getForValidation.mockResolvedValue(eventMethods as never);
    mocks.workflow.create.mockImplementation((dto, definition) =>
      Promise.resolve({
        id: newUuid(),
        name: null,
        description: null,
        createdAt: new Date('2026-11-10T00:00:00Z'),
        updatedAt: new Date('2026-11-10T00:00:00Z'),
        steps: [],
        enabled: false,
        logging: true,
        ...dto,
        definition,
      } as never),
    );
    return { sut, mocks };
  };
  const backupAlert = {
    trigger: WorkflowTrigger.CloudBackupFailed,
    enabled: true,
    steps: [{ method: 'frameleaf-plugin-core#webhook', config: { url: 'https://example.com/hook', secret: 'shh' } }],
  };

  it('lets an administrator send an event to a web address, keeping the signing secret', async () => {
    const { sut, mocks } = setup();
    const response = await sut.create(factory.auth({ user: { isAdmin: true } }), backupAlert as never);
    expect(response.issues).toEqual([]);
    expect(response.trigger).toBe(WorkflowTrigger.CloudBackupFailed);
    expect(mocks.workflow.create).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: WorkflowTrigger.CloudBackupFailed }),
      expect.anything(),
      [expect.objectContaining({ pluginMethodId: eventMethods[0].id })],
    );
    expect(JSON.stringify(response)).not.toContain('shh');
  });

  describe('signing secret (FL-1631 TM-7)', () => {
    const signing = {
      ...eventMethods[0],
      schema: { ...webhookSchema, properties: { ...webhookSchema.properties, secret: { type: 'string' } } },
    };
    const admin = factory.auth({ user: { isAdmin: true } });
    const unsigned = {
      ...backupAlert,
      steps: [{ method: backupAlert.steps[0].method, config: { url: 'https://example.com/hook' } }],
    };
    const signed = () => {
      const { sut, mocks } = setup();
      mocks.plugin.getForValidation.mockResolvedValue([signing, eventMethods[1]] as never);
      mocks.crypto.randomBytesAsText.mockReturnValue('generated-secret');
      return { sut, mocks };
    };

    it('generates a secret when an event webhook is saved without one, and shows it once', async () => {
      const { sut, mocks } = signed();
      const response = await sut.create(admin, unsigned as never);

      const [, definition, steps] = mocks.workflow.create.mock.calls[0];
      expect(workflowActions(definition.steps)[0]!.config).toEqual({
        url: 'https://example.com/hook',
        secret: 'generated-secret',
      });
      expect(steps[0].config).toEqual({ url: 'https://example.com/hook', secret: 'generated-secret' });
      expect(response.steps[0]).toMatchObject({ generatedSecret: 'generated-secret', storedSecrets: ['secret'] });
      expect(response.steps[0].config).toEqual({ url: 'https://example.com/hook' });

      // read back, it is a stored credential like any other
      mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set([response.id]));
      mocks.workflow.get.mockResolvedValue({
        ...response,
        createdAt: new Date(),
        updatedAt: new Date(),
        steps: [],
        definition,
      } as never);
      expect(JSON.stringify(await sut.get(admin, response.id))).not.toContain('generated-secret');
    });

    it('keeps the secret the administrator typed', async () => {
      const { sut, mocks } = signed();
      const response = await sut.create(admin, backupAlert as never);
      expect(workflowActions(mocks.workflow.create.mock.calls[0][1].steps)[0]!.config).toMatchObject({ secret: 'shh' });
      expect(mocks.crypto.randomBytesAsText).not.toHaveBeenCalled();
      expect(response.steps[0]).not.toHaveProperty('generatedSecret');
    });

    it('leaves a webhook on a photo unsigned unless its owner adds a secret', async () => {
      const { sut, mocks } = signed();
      await sut.create(admin, { ...unsigned, trigger: WorkflowTrigger.AssetCreate } as never);
      expect(workflowActions(mocks.workflow.create.mock.calls[0][1].steps)[0]!.config).toEqual({
        url: 'https://example.com/hook',
      });
    });

    it('gives a stored event webhook its secret when the workflow is only enabled', async () => {
      const { sut, mocks } = signed();
      const id = newUuid();
      const stepId = newUuid();
      const definition = {
        version: 1,
        trigger: WorkflowTrigger.CloudBackupFailed,
        extra: {},
        steps: [
          { id: stepId, method: unsigned.steps[0].method, config: unsigned.steps[0].config, enabled: true, extra: {} },
        ],
      };
      const row = {
        id,
        name: null,
        description: null,
        trigger: WorkflowTrigger.CloudBackupFailed,
        enabled: false,
        logging: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        steps: [],
        definition,
      };
      mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set([id]));
      mocks.workflow.get.mockResolvedValue(row as never);
      mocks.workflow.update.mockImplementation((_, dto, replacement) =>
        Promise.resolve({ ...row, ...dto, definition: replacement?.definition ?? definition } as never),
      );

      const response = await sut.update(admin, id, { enabled: true });

      const replacement = mocks.workflow.update.mock.calls[0][2];
      expect(workflowActions(replacement!.definition.steps)[0]!.config).toMatchObject({ secret: 'generated-secret' });
      expect(replacement!.steps[0].config).toMatchObject({ secret: 'generated-secret' });
      expect(response.steps[0]).toMatchObject({ generatedSecret: 'generated-secret' });
      expect(definition.steps[0].config).not.toHaveProperty('secret');

      // already signed: enabling replaces nothing
      mocks.workflow.update.mockClear();
      mocks.workflow.get.mockResolvedValue({ ...row, definition: replacement!.definition } as never);
      await sut.update(admin, id, { enabled: true });
      expect(mocks.workflow.update.mock.calls[0][2]).toBeUndefined();
    });

    it('gives event webhooks saved before this a secret when the server starts, once', async () => {
      const { sut, mocks } = signed();
      const id = newUuid();
      const stepId = newUuid();
      const definition = {
        version: 1,
        trigger: WorkflowTrigger.CloudBackupFailed,
        extra: {},
        steps: [
          { id: stepId, method: unsigned.steps[0].method, config: unsigned.steps[0].config, enabled: true, extra: {} },
        ],
      };
      mocks.workflow.search.mockImplementation(
        ({ trigger }) =>
          Promise.resolve(
            trigger === WorkflowTrigger.CloudBackupFailed ? [{ id, trigger, steps: [], definition }] : [],
          ) as never,
      );

      await sut.onBootstrap();

      expect(mocks.workflow.update).toHaveBeenCalledTimes(1);
      const [updatedId, dto, replacement, options] = mocks.workflow.update.mock.calls[0];
      expect([updatedId, dto]).toEqual([id, {}]);
      // a save made since the workflow was read is never overwritten
      expect(options).toEqual({ unlessChangedFrom: definition });
      expect(replacement!.definition.steps[0]).toMatchObject({ id: stepId, config: { secret: 'generated-secret' } });
      expect(replacement!.steps[0]).toMatchObject({ id: stepId, config: { secret: 'generated-secret' } });

      mocks.workflow.update.mockClear();
      mocks.workflow.search.mockImplementation(
        ({ trigger }) =>
          Promise.resolve(
            trigger === WorkflowTrigger.CloudBackupFailed
              ? [{ id, trigger, steps: [], definition: replacement!.definition }]
              : [],
          ) as never,
      );
      await sut.onBootstrap();
      expect(mocks.workflow.update).not.toHaveBeenCalled();
    });
  });

  it('refuses an event workflow to an account that is not an administrator', async () => {
    const { sut, mocks } = setup();
    await expect(sut.create(factory.auth(), backupAlert as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.workflow.create).not.toHaveBeenCalled();
  });

  it('refuses a step that cannot run on an event', async () => {
    const { sut } = setup();
    await expect(
      sut.create(factory.auth({ user: { isAdmin: true } }), {
        ...backupAlert,
        steps: [{ method: 'frameleaf-plugin-core#assetTypeFilter', config: {} }],
      } as never),
    ).rejects.toThrow('this method cannot run for this trigger');
  });

  it('does not run an event workflow over the library', async () => {
    const { sut, mocks } = setup();
    const id = newUuid();
    mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set([id]));
    mocks.workflow.get.mockResolvedValue({
      id,
      enabled: true,
      trigger: WorkflowTrigger.CloudBackupFailed,
      steps: [],
      definition: { version: 1, trigger: WorkflowTrigger.CloudBackupFailed, steps: [], extra: {} },
    } as never);
    await expect(sut.runBatch(factory.auth({ user: { isAdmin: true } }), id)).rejects.toThrow(
      'This workflow runs each time its event happens in Frameleaf',
    );
    expect(mocks.workflow.createBatch).not.toHaveBeenCalled();
  });
});

describe('photos not analysed yet in a preview (FL-2078)', () => {
  it.each([
    { enabled: false, nsfw: false, description: true, waits: false },
    { enabled: false, nsfw: true, description: false, waits: false },
    { enabled: true, nsfw: false, description: true, waits: true },
    { enabled: true, nsfw: true, description: false, waits: true },
    { enabled: true, nsfw: false, description: false, waits: false },
  ])(
    'with machine learning $enabled, sensitive check $nsfw and descriptions $description, they are left out: $waits',
    async ({ enabled, nsfw, description, waits }) => {
      const { sut } = newTestService(WorkflowService);
      (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vi.fn().mockResolvedValue({
        machineLearning: { enabled, nsfwDetection: { enabled: nsfw }, imageDescription: { enabled: description } },
      });

      await expect(sut.prepareSource({ filter: {} }, new Date(), newUuid())).resolves.toMatchObject({
        requireEnrichment: waits,
      });
    },
  );
});

describe('the closeness suggested for typed words (FL-1970)', () => {
  const setup = () => {
    const { sut, mocks } = newTestService(WorkflowService);
    mocks.plugin.getForValidation.mockResolvedValue([]);
    mocks.workflow.previewSource.mockResolvedValue({ count: 0, exampleAssetIds: [] });
    mocks.machineLearning.encodeText.mockImplementation((_selection, text) => Promise.resolve(`[${text}]`));
    return { sut, mocks };
  };
  const owner = factory.auth();
  const preview = (sut: WorkflowService, semantic: object) =>
    sut.preview(owner, {
      trigger: 'AssetCreate',
      source: { filter: {}, semantic: { maxDistance: 0.4, ...semantic } },
      steps: [],
    } as never);

  it('is the line search draws: from the nearest photo toward an unrelated one, never as far as nonsense', async () => {
    const { sut, mocks } = setup();
    mocks.search.getNearestSearchDistance.mockImplementation((embedding) =>
      Promise.resolve(embedding === '[receipt]' ? 0.9 : embedding === '[asdf jkl]' ? 0.96 : 0.98),
    );
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

    const result = await preview(sut, { query: 'receipt' });

    expect(result.suggestedMaxDistance).toBeCloseTo(0.93);
    expect(result.loosestMaxDistance).toBe(0.96);
    expect(mocks.search.getUnrelatedSearchDistance).toHaveBeenCalledWith('[receipt]', [expect.any(String)]);
  });

  it('encodes the nonsense words once per model', async () => {
    const { sut, mocks } = setup();
    mocks.search.getNearestSearchDistance.mockResolvedValue(0.9);
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

    await preview(sut, { query: 'receipt' });
    await preview(sut, { query: 'dog' });

    const texts = mocks.machineLearning.encodeText.mock.calls.map(([, text]) => text);
    expect(texts.filter((text) => text === 'asdf jkl')).toHaveLength(1);
    expect(texts).toEqual(expect.arrayContaining(['receipt', 'dog']));
  });

  it('is as far as nonsense gets in a library too small to say what an unrelated photo scores', async () => {
    const { sut, mocks } = setup();
    mocks.search.getNearestSearchDistance.mockImplementation((embedding) =>
      Promise.resolve(embedding === '[receipt]' ? 0.9 : 0.96),
    );
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(null);

    const result = await preview(sut, { query: 'receipt' });

    expect(result.suggestedMaxDistance).toBe(0.96);
    expect(result.loosestMaxDistance).toBe(0.96);
  });

  it('measures nonsense against the library once every few minutes, with the words’ own text settings', async () => {
    const { sut, mocks } = setup();
    mocks.search.getNearestSearchDistance.mockImplementation((embedding) =>
      Promise.resolve(['[receipt]', '[dog]'].includes(embedding) ? 0.9 : 0.96),
    );
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);
    const nonsenseLookups = () =>
      mocks.search.getNearestSearchDistance.mock.calls.filter(([embedding]) => embedding === '[asdf jkl]').length;
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    await preview(sut, { query: 'receipt' });
    await preview(sut, { query: 'dog' });
    expect(nonsenseLookups()).toBe(1);

    now.mockReturnValue(1_000_000 + 6 * 60_000);
    await preview(sut, { query: 'dog' });
    expect(nonsenseLookups()).toBe(2);
    now.mockRestore();

    // the words and the nonsense are encoded alike: same model, default text profile, no language
    const options = mocks.machineLearning.encodeText.mock.calls.map(([, text, options]) => ({ text, options }));
    expect(options.find(({ text }) => text === 'receipt')?.options).toEqual(
      options.find(({ text }) => text === 'asdf jkl')?.options,
    );
  });

  it('is absent when nothing in the library looks closer than nonsense', async () => {
    const { sut, mocks } = setup();
    mocks.search.getNearestSearchDistance.mockResolvedValue(0.97);
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

    const result = await preview(sut, { query: 'giraffe' });

    expect(result.suggestedMaxDistance).toBeUndefined();
    expect(result.loosestMaxDistance).toBeUndefined();
  });

  it('never fails the preview: when it cannot be worked out, the count and examples still come back', async () => {
    const { sut, mocks } = setup();
    const example = newUuid();
    mocks.workflow.previewSource.mockResolvedValue({ count: 3, exampleAssetIds: [example] });
    mocks.search.getNearestSearchDistance.mockRejectedValue(new Error('distance query failed'));
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

    const result = await preview(sut, { query: 'receipt' });

    expect(result.count).toBe(3);
    expect(result.exampleAssetIds).toEqual([example]);
    expect(result.suggestedMaxDistance).toBeUndefined();
    expect(result.loosestMaxDistance).toBeUndefined();
  });

  it('is absent before any photo has been looked at', async () => {
    const { sut, mocks } = setup();
    mocks.search.getNearestSearchDistance.mockResolvedValue(null);
    mocks.search.getUnrelatedSearchDistance.mockResolvedValue(null);

    const result = await preview(sut, { query: 'receipt' });

    expect(result.suggestedMaxDistance).toBeUndefined();
  });

  it('is not asked for a similar-photo source or without one', async () => {
    const { sut, mocks } = setup();
    const auth = factory.auth();
    const reference = newUuid();
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([reference]));
    mocks.workflow.getForAssetV1.mockResolvedValue({ id: reference, ownerId: auth.user.id } as never);
    mocks.workflow.isWorkflowEligible.mockResolvedValue(true);
    mocks.search.getEmbedding.mockResolvedValue({ assetId: reference, embedding: '[1]' } as never);

    const similar = await sut.preview(auth, {
      trigger: 'AssetCreate',
      source: { filter: {}, semantic: { queryAssetId: reference, maxDistance: 0.4 } },
      steps: [],
    } as never);
    const plain = await sut.preview(auth, { trigger: 'AssetCreate', source: { filter: {} }, steps: [] } as never);

    expect(similar.suggestedMaxDistance).toBeUndefined();
    expect(plain.suggestedMaxDistance).toBeUndefined();
    expect(mocks.search.getNearestSearchDistance).not.toHaveBeenCalled();
  });
});

describe('test run (FL-1977)', () => {
  const method = (name: string, pluginName = 'frameleaf-plugin-core') => ({
    id: newUuid(),
    pluginName,
    name,
    types: [WorkflowType.AssetV1],
    schema: null,
  });
  const action = (id: string, name: string) => ({ id, method: name, config: {} });
  const type = (value: string) => ({ filter: { type: { eq: value } } });

  it('counts the photos on each path of a three-way split, and changes nothing', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    mocks.plugin.getForValidation.mockResolvedValue([
      method('assetAddTags'),
      method('assetTypeFilter'),
      method('faces', 'third-party'),
    ]);
    // 100 photos: 10 videos, 25 of the rest are favourites, 65 are neither
    mocks.workflow.countSources.mockImplementation((_owner, _base, also, not) => {
      const key = `${also.map(({ source }) => JSON.stringify(source.filter)).join('&')}!${not.length}`;
      return Promise.resolve(
        { '!0': 100, '{"type":{"eq":"VIDEO"}}!0': 10, '{"isFavorite":{"eq":true}}!1': 25, '!2': 65 }[key] ?? -1,
      );
    });

    const result = await sut.testRun(factory.auth(), {
      trigger: 'AssetCreate',
      source: { filter: {} },
      tree: [
        action('first', 'frameleaf-plugin-core#assetAddTags'),
        {
          id: 'switch',
          kind: 'switch',
          paths: [
            { id: 'videos', source: type('VIDEO'), steps: [action('in-videos', 'third-party#faces')] },
            { id: 'favourites', source: { filter: { isFavorite: { eq: true } } }, steps: [] },
            { id: 'rest', steps: [{ id: 'wait', kind: 'wait', config: { minutes: 5 } }] },
          ],
        },
        action('last', 'frameleaf-plugin-core#assetAddTags'),
      ],
    } as never);

    expect(result.count).toBe(100);
    const byId = Object.fromEntries(result.nodes.map((node) => [node.id, node]));
    expect(byId.switch).toMatchObject({
      reached: 100,
      upTo: false,
      paths: [
        { id: 'videos', count: 10 },
        { id: 'favourites', count: 25 },
        { id: 'rest', count: 65 },
      ],
    });
    expect(byId['in-videos']).toMatchObject({ reached: 10, upTo: false });
    expect(byId.wait).toMatchObject({ reached: 65, wouldWait: true });
    // another plugin's step on one path may stop a photo, so what comes after the paths rejoin is "up to"
    expect(byId.last).toMatchObject({ reached: 100, upTo: true });
    expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });
});

describe('approvals and waiting photos (FL-1976)', () => {
  it('lists the requests nobody answered, without a photo the privacy gate keeps from automations', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    const auth = factory.auth();
    const row = (assetId: string) => ({
      id: newUuid(),
      workflowId: newUuid(),
      workflowName: 'Ask me before sharing',
      assetId,
      createdAt: new Date('2026-12-10T10:00:00.000Z'),
      resumeAt: new Date('2026-12-13T10:00:00.000Z'),
    });
    const [shown, locked] = [row(newUuid()), row(newUuid())];
    mocks.workflow.getApprovals.mockResolvedValue([shown, locked]);
    mocks.workflow.filterWorkflowEligibleAssetIds.mockResolvedValue(new Set([shown.assetId]));

    await expect(sut.getApprovals(auth)).resolves.toEqual([
      {
        id: shown.id,
        workflowId: shown.workflowId,
        workflowName: 'Ask me before sharing',
        assetId: shown.assetId,
        askedAt: '2026-12-10T10:00:00.000Z',
        answerBy: '2026-12-13T10:00:00.000Z',
      },
    ]);
    expect(mocks.workflow.getApprovals).toHaveBeenCalledWith(auth.user.id);
    expect(mocks.workflow.filterWorkflowEligibleAssetIds).toHaveBeenCalledWith([shown.assetId, locked.assetId], {
      requireEnrichment: false,
    });
  });

  it('answers a request once, as its owner', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    const auth = factory.auth();
    const id = newUuid();
    mocks.workflow.answerApproval.mockResolvedValueOnce(true).mockResolvedValue(false);

    await expect(sut.answerApproval(auth, id, 'yes')).resolves.toBeUndefined();
    expect(mocks.workflow.answerApproval).toHaveBeenCalledWith(auth.user.id, id, 'yes');
    await expect(sut.answerApproval(auth, id, 'no')).rejects.toThrow('already answered');
  });

  it('counts and cancels the waiting photos of an automation the user may change', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    const auth = factory.auth();
    const id = newUuid();
    mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set([id]));
    mocks.workflow.countWaiting.mockResolvedValue(12);
    mocks.workflow.cancelWaiting.mockResolvedValue(12);

    await expect(sut.getWaiting(auth, id)).resolves.toEqual({ count: 12 });
    await sut.cancelWaiting(auth, id);
    expect(mocks.workflow.cancelWaiting).toHaveBeenCalledWith(id);

    mocks.access.workflow.checkOwnerAccess.mockResolvedValue(new Set());
    await expect(sut.cancelWaiting(auth, newUuid())).rejects.toThrow();
  });
});

describe('suggestions (FL-1979)', () => {
  const template = (name: string, minimum?: number) => ({
    name,
    title: name,
    description: name,
    trigger: 'AssetCreate',
    steps: [],
    ...(minimum !== undefined && { suggest: { filter: { isFavorite: { eq: name !== 'x' } }, minimum } }),
  });

  it('answers at once, counts in the background, and leaves out set-up, dismissed and small ones', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    const auth = factory.auth();
    const templates = ['a', 'b', 'c', 'd', 'e', 'small'].map((name) => template(name, name === 'small' ? 500 : 1));
    mocks.plugin.search.mockResolvedValue([
      { name: 'frameleaf-plugin-core', templates: [...templates, template('never')] },
    ] as never);
    const counts: Record<string, number> = { a: 10, b: 50, c: 30, d: 40, e: 20, small: 100 };
    let next = 0;
    const order = Object.keys(counts);
    mocks.workflow.countSources.mockImplementation(() => Promise.resolve(counts[order[next++]!]!));
    mocks.workflow.search.mockResolvedValue([
      { trigger: 'AssetCreate', steps: [], definition: { extra: { template: 'frameleaf-plugin-core#b' } } },
    ] as never);
    mocks.user.getMetadata.mockResolvedValue([
      {
        key: UserMetadataKey.Preferences,
        value: { automations: { dismissedSuggestions: ['frameleaf-plugin-core#d'] } },
      },
    ] as never);

    await expect(sut.getSuggestions(auth)).resolves.toEqual([]);
    await vi.waitFor(() => expect(mocks.workflow.countSources).toHaveBeenCalledTimes(6));
    await vi.waitFor(async () =>
      expect(await sut.getSuggestions(auth)).toEqual([
        { templateKey: 'frameleaf-plugin-core#c', count: 30 },
        { templateKey: 'frameleaf-plugin-core#e', count: 20 },
        { templateKey: 'frameleaf-plugin-core#a', count: 10 },
      ]),
    );
    // the fresh counts are reused: nothing is counted again
    expect(mocks.workflow.countSources).toHaveBeenCalledTimes(6);
  });

  it('remembers a dismissed suggestion in the person preferences, once', async () => {
    const { sut, mocks } = newTestService(WorkflowService);
    const auth = factory.auth();
    mocks.user.getMetadata.mockResolvedValue([]);

    await sut.dismissSuggestion(auth, 'frameleaf-plugin-core#a');

    expect(mocks.database.withUserPreferencesLock).toHaveBeenCalledWith(auth.user.id, expect.any(Function));
    expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
      auth.user.id,
      {
        key: UserMetadataKey.Preferences,
        value: expect.objectContaining({ automations: { dismissedSuggestions: ['frameleaf-plugin-core#a'] } }),
      },
      undefined,
    );

    mocks.user.upsertMetadata.mockClear();
    mocks.user.getMetadata.mockResolvedValue([
      {
        key: UserMetadataKey.Preferences,
        value: { automations: { dismissedSuggestions: ['frameleaf-plugin-core#a'] } },
      },
    ] as never);
    await sut.dismissSuggestion(auth, 'frameleaf-plugin-core#a');
    expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
  });
});
