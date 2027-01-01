import {
  CloudMlConnection,
  MlDestinationKind,
  MlWorkerReadiness,
  MlWorkload,
  WorkerInventorySource,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../i18n/en.json';
import ComputersSection from './ComputersSection.svelte';
import type { ComputersData } from './loaders';

/** FL-2492: choices of who does what that are not saved yet are never lost without being asked about. */
const state = vi.hoisted(() => ({
  url: new URL('http://localhost/user-settings'),
  goto: vi.fn(),
  guard: undefined as undefined | ((navigation: object) => void),
  confirm: vi.fn(),
  serverDraft: undefined as unknown,
}));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
    state: {},
  },
}));
vi.mock('$app/navigation', () => ({
  goto: state.goto,
  replaceState: vi.fn(),
  beforeNavigate: (guard: (navigation: object) => void) => (state.guard = guard),
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { configFile: false } },
}));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/frameleaf/system-config-draft.svelte')>()),
  getSystemConfigDraft: () => state.serverDraft,
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: state.confirm }));
// The operator managers have specs of their own.
vi.mock('$lib/components/frameleaf/MlDestinationsPanel.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/WorkerInventoryPanel.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('./RenderWorkersSection.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));

const WORK = [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment, MlWorkload.PetRecognition];
const destinations = [
  { id: 'srv', name: 'This server', kind: MlDestinationKind.Local, enabled: true, workloads: WORK },
  { id: 'office', name: 'office pc', kind: MlDestinationKind.Lan, enabled: true, workloads: [MlWorkload.Enrichment] },
];
const entry = (id: string, name: string, kind: string) => ({
  id,
  name,
  kind,
  source: WorkerInventorySource.MlDestination,
  enabled: true,
  readiness: MlWorkerReadiness.Cpu,
  gpus: [],
  routedWorkloads: [],
  renderKinds: [],
});
const inventory = {
  entries: [entry('srv', 'This server', 'local'), entry('office', 'office pc', 'lan')],
  machineLearningEnabled: true,
  desktopHelpers: [],
};
const data = {
  processing: { destinations: [], routes: [], inventory },
  render: { workers: [], limits: { instance: {}, users: [] }, audit: [], users: [] },
} as unknown as ComputersData;

const picker = () => screen.findByRole('radiogroup', { name: 'Where Descriptions & tags runs' });
const chosen = async () =>
  within(await picker())
    .getAllByRole('radio')
    .find((radio) => radio.getAttribute('aria-checked') === 'true')
    ?.textContent?.trim();
const choose = async () => fireEvent.click(within(await picker()).getByRole('radio', { name: 'office pc' }));
const open = () => {
  state.url = new SvelteURL('http://localhost/user-settings?area=processing&section=computers');
  render(ComputersSection, { data });
};
const leave = async (to: string) => {
  const cancel = vi.fn();
  state.guard!({ cancel, from: { url: state.url }, to: { url: new URL(to, state.url) }, type: 'link' });
  await tick();
  return cancel;
};

describe('Computers with choices not saved', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    state.goto.mockReset();
    state.serverDraft = undefined;
    sdkMock.listMlDestinations.mockResolvedValue(destinations as never);
    sdkMock.getMlWorkloadRoutes.mockResolvedValue({
      routes: WORK.map((workload) => ({ workload, destinationId: 'srv' })),
    } as never);
    sdkMock.getWorkerInventory.mockResolvedValue(inventory as never);
    sdkMock.getRenderWorkerCompatibility.mockResolvedValue({ qualified: [], unavailable: [] });
    sdkMock.getHardwareCheck.mockResolvedValue({
      ml: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      server: { reachable: true, backend: 'CPU', model: null, vramGb: null },
    } as never);
    sdkMock.getCloudMlStatus.mockResolvedValue({ connection: CloudMlConnection.NotLinked } as never);
  });

  it('asks before leaving with choices not saved', async () => {
    open();
    await picker();
    expect(await leave('/user-settings?area=storage')).not.toHaveBeenCalled();

    await choose();
    state.confirm.mockResolvedValue(false);
    expect(await leave('/user-settings?area=processing&section=computers&view=advanced')).not.toHaveBeenCalled();
    expect(await leave('/user-settings?area=storage')).toHaveBeenCalled();
    expect(state.confirm).toHaveBeenCalledTimes(1);
    await tick();
    expect(state.goto).not.toHaveBeenCalled();
    expect(await chosen()).toBe('office pc');

    state.confirm.mockResolvedValue(true);
    await leave('/user-settings?area=storage');
    await waitFor(() => expect(state.goto).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect(await chosen()).toBe('This server'));
  });

  it('keeps the choices until the navigation really goes through', async () => {
    open();
    await choose();
    state.confirm.mockResolvedValue(true);
    let arrive = () => {};
    state.goto.mockReturnValue(new Promise<void>((resolve) => (arrive = resolve)));
    await leave('/user-settings?area=storage');
    await waitFor(() => expect(state.goto).toHaveBeenCalledTimes(1));
    expect(await chosen()).toBe('office pc');
    // the navigation the answer started is not asked about again
    expect(await leave('/user-settings?area=storage')).not.toHaveBeenCalled();
    arrive();
    await waitFor(async () => expect(await chosen()).toBe('This server'));
  });

  it('leaves the question to the settings bar when server settings are unsaved too', async () => {
    state.serverDraft = { dirty: true, changes: [], draft: {}, baseline: {} };
    open();
    await choose();
    expect(await leave('/photos')).not.toHaveBeenCalled();
    expect(state.confirm).not.toHaveBeenCalled();
    // another settings page keeps the server's changes, so only these are asked about
    state.confirm.mockResolvedValue(false);
    expect(await leave('/user-settings?area=storage')).toHaveBeenCalled();
  });
});
