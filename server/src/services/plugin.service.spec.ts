import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { PluginService } from 'src/services/plugin.service.js';
import { newTestService } from 'test/utils.js';

it('keeps new automation templates out of the legacy closed-enum endpoint', async () => {
  const { sut, mocks } = newTestService(PluginService);
  mocks.plugin.search.mockResolvedValue([
    {
      name: 'sample',
      templates: Object.values(WorkflowTrigger).map((trigger) => ({
        name: trigger,
        title: trigger,
        description: '',
        trigger,
        steps: [],
      })),
    },
  ] as never);
  expect((await sut.searchTemplates()).map(({ trigger }) => trigger)).toEqual([
    WorkflowTrigger.AssetCreate,
    WorkflowTrigger.AssetMetadataExtraction,
    WorkflowTrigger.AssetTagged,
  ]);
});

it('passes a template icon, categories, photos, schedule, blanks and suggestion through, and leaves them out when unset', async () => {
  const { sut, mocks } = newTestService(PluginService);
  const extras = {
    icon: 'mdiImageAlbum',
    categories: ['travel'],
    source: { filter: { isPanorama: { eq: true } } },
    schedule: { cron: '0 9 * * 0' },
    blanks: [{ key: 'album', kind: 'album', label: 'Which album', path: 'steps.0.config.albumIds' }],
    suggest: { filter: { isPanorama: { eq: true } }, minimum: 10 },
  };
  const base = { title: 'T', description: 'D', trigger: WorkflowTrigger.AssetCreate, steps: [], uiHints: [] };
  mocks.plugin.search.mockResolvedValue([
    {
      name: 'sample',
      templates: [
        { ...base, name: 'full', ...extras },
        { ...base, name: 'plain' },
        // FL-1979: an app that knows no blocks would see only its actions, so this endpoint leaves it out
        { ...base, name: 'advanced', tree: [{ kind: 'ask', config: {}, paths: [] }] },
      ],
    },
  ] as never);
  const [full, plain, ...others] = await sut.searchTemplates();
  expect(others).toEqual([]);
  expect(full).toMatchObject({ key: 'sample#full', ...extras });
  for (const field of Object.keys(extras)) {
    expect(plain).not.toHaveProperty(field);
  }
});
