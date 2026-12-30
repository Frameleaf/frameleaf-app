import {
  CloudMlConnection,
  LookDesign,
  LookView,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkerReadiness,
  MlWhenUnavailable,
  MlWorkload,
  WorkerInventorySource,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import en from '../../../../../../i18n/en.json';
import ComputersSection from './ComputersSection.svelte';
import type { ComputersData } from './loaders';

/** FL-2492: choices of who does what that are not saved yet are never lost, whichever view shows them. */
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
const open = async (choice: { design: LookDesign; view?: LookView }, search = '') => {
  await look.set(choice);
  state.url = new SvelteURL(`http://localhost/user-settings?area=processing&section=computers${search}`);
  render(ComputersSection, { data });
};
const leave = async (to: string) => {
  const cancel = vi.fn();
  state.guard!({ cancel, from: { url: state.url }, to: { url: new URL(to, state.url) }, type: 'link' });
  await tick();
  return cancel;
};

describe('Computers in Frameleaf 2.0', () => {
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
  afterEach(() => look.set({ design: LookDesign.Classic, view: LookView.Everyday }));

  it('keeps a choice when the view changes, both ways, with one Save', async () => {
    await open({ design: LookDesign.V2, view: LookView.Everyday });
    await choose();
    await look.set({ view: LookView.Advanced });
    await waitFor(() => expect(screen.getByRole('region', { name: 'Connections' })).toBeInTheDocument());
    expect(await chosen()).toBe('office pc');
    expect(screen.getAllByRole('button', { name: 'Save changes' })).toHaveLength(1);

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_workruns_undo }));
    await look.set({ view: LookView.Everyday });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Connections' })).toBeNull());
    // Undone in one view is undone in the other: nothing old comes back.
    expect(await chosen()).toBe('This server');
  });

  it('follows ?view=advanced in the address, and back', async () => {
    await open({ design: LookDesign.V2, view: LookView.Everyday });
    await choose();
    state.url.searchParams.set('view', 'advanced');
    await waitFor(() => expect(screen.getByRole('region', { name: 'Connections' })).toBeInTheDocument());
    state.url.searchParams.delete('view');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Connections' })).toBeNull());
    expect(await chosen()).toBe('office pc');
  });

  it.each([LookDesign.V2, LookDesign.Classic])('asks before leaving with choices not saved (%s)', async (design) => {
    await open({ design, view: LookView.Everyday });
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
    await open({ design: LookDesign.V2, view: LookView.Everyday });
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
    await open({ design: LookDesign.V2, view: LookView.Everyday });
    await choose();
    expect(await leave('/photos')).not.toHaveBeenCalled();
    expect(state.confirm).not.toHaveBeenCalled();
    // another settings page keeps the server's changes, so only these are asked about
    state.confirm.mockResolvedValue(false);
    expect(await leave('/user-settings?area=storage')).toHaveBeenCalled();
  });

  it.each([LookView.Everyday, LookView.Advanced])(
    "shows what was chosen in the classic Advanced part when the look becomes 2.0's %s",
    async (view) => {
      sdkMock.getMlProcessingOrder.mockResolvedValue({
        order: [MlProcessingSource.Desktops, MlProcessingSource.Local],
        workloads: [],
        sources: [MlProcessingSource.Desktops, MlProcessingSource.Local].map((source) => ({
          source,
          state: 'ready',
          names: [],
        })),
        whenUnavailable: MlWhenUnavailable.Wait,
      } as never);
      await open({ design: LookDesign.Classic, view: LookView.Everyday }, '&view=advanced');
      await fireEvent.click((await screen.findAllByRole('button', { name: /^Move .* up$/ }))[1]);
      expect(await screen.findByRole('button', { name: en.frameleaf_workruns_undo })).toBeInTheDocument();
      await look.set({ design: LookDesign.V2, view });
      state.url.searchParams.delete('view');
      await waitFor(() => expect(screen.getAllByRole('button', { name: en.frameleaf_workruns_undo })).toHaveLength(1));
      await picker();
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_workruns_undo }));
      await waitFor(() => expect(screen.queryByRole('button', { name: en.frameleaf_workruns_undo })).toBeNull());
      expect(await leave('/user-settings?area=storage')).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('lists who does what before each computer in Advanced (read: %s, FL-2499)', async (read) => {
    if (!read) {
      sdkMock.listMlDestinations.mockRejectedValue(new Error('offline'));
    }
    await open({ design: LookDesign.V2, view: LookView.Advanced });
    const first = read
      ? await screen.findByRole('region', { name: 'Where work runs' })
      : await screen.findByText(en.frameleaf_workruns_unread);
    const each = screen.getByRole('region', { name: 'Each computer' });
    expect(first.compareDocumentPosition(each) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
