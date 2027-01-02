import {
  CloudMlConnection,
  LookDesign,
  LookView,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkerReadiness,
  MlWorkload,
  WorkerInventorySource,
  WorkerWorkReason,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import type { WorkPageParts } from '$lib/frameleaf/work-page';
import en from '../../../../../../i18n/en.json';
import ServerWork from './ServerWork.svelte';

/** FL-2542: each kind of work sits on the computer that does it, and a move is saved at once, with Undo. */
const state = vi.hoisted(() => ({ url: new URL('http://localhost/user-settings'), undo: vi.fn() }));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
    state: {},
  },
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), replaceState: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/frameleaf/toast', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/toast')>()),
  toastUndo: state.undo,
}));
vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));
vi.mock('./RenderWorkersSection.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));

const WORK = [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment, MlWorkload.PetRecognition];
const takes = (reason: WorkerWorkReason | null = null) =>
  Object.values(MlWorkload).map((workload) => ({
    workload,
    reason: WORK.includes(workload) ? reason : WorkerWorkReason.NotSupported,
  }));
const inventory = (desktopHelpers: object[] = []) => ({
  entries: [
    {
      id: 'srv',
      name: 'This server',
      kind: MlDestinationKind.Local,
      source: WorkerInventorySource.MlDestination,
      enabled: true,
      readiness: MlWorkerReadiness.Cpu,
      gpus: [],
      routedWorkloads: [],
      renderKinds: [],
      canTake: takes(),
    },
  ],
  machineLearningEnabled: true,
  desktopHelpers,
});
const mac = {
  id: 'mac',
  name: 'Studio Mac',
  platform: 'macos',
  household: true,
  ready: true,
  canTake: takes(),
};
const empty = createRawSnippet(() => ({ render: () => '<span></span>' }));
const draw = (everyday = false) =>
  render(ServerWork, {
    parts: { tasks: [], query: '', problems: empty, atOnce: () => 1 },
    kit: { paces: empty, stateOf: () => undefined, canPause: () => false, doneFor: () => 0 },
    everyday,
    summary: null,
    spokenWords: null,
    busy: false,
    start: undefined,
    onFeature: vi.fn(),
    onTask: vi.fn(),
    onSpoken: vi.fn(),
    every: empty,
  } as unknown as WorkPageParts);
const on = async (name: string) =>
  within(await screen.findByRole('list', { name: `Work on ${name}` }))
    .getAllByRole('button')
    .map((button) => button.textContent?.trim());
const place = (name: RegExp) => screen.getByRole('radio', { name });

describe('Computers and Work', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(async () => {
    vi.clearAllMocks();
    state.url = new SvelteURL('http://localhost/user-settings?area=processing&section=queues');
    await look.set({ design: LookDesign.V2, view: LookView.Advanced });
    sdkMock.listMlDestinations.mockResolvedValue([
      { id: 'srv', name: 'This server', kind: MlDestinationKind.Local, enabled: true, workloads: WORK },
    ] as never);
    sdkMock.getMlWorkloadRoutes.mockResolvedValue({
      routes: WORK.map((workload) => ({ workload, destinationId: 'srv', followsOrder: true })),
    } as never);
    sdkMock.getWorkerInventory.mockResolvedValue(inventory() as never);
    sdkMock.getRenderWorkerCompatibility.mockResolvedValue({ qualified: [], unavailable: [] });
    sdkMock.getHardwareCheck.mockResolvedValue({
      ml: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      server: { reachable: true, backend: 'CPU', model: null, vramGb: null },
    } as never);
    sdkMock.getCloudMlStatus.mockResolvedValue({ connection: CloudMlConnection.NotLinked } as never);
    sdkMock.getMlProcessingOrder.mockResolvedValue({
      order: [MlProcessingSource.Local, MlProcessingSource.Desktops],
      workloads: [],
      sources: [],
      desktops: [],
    } as never);
    sdkMock.getStorage.mockResolvedValue({ diskUsagePercentage: 40 } as never);
    sdkMock.setMlPlacements.mockResolvedValue({
      previous: [{ workload: MlWorkload.Clip, sources: null }],
    } as never);
  });
  afterEach(() => look.set({ design: LookDesign.Classic, view: LookView.Everyday }));

  it('says how a Desktop without AI models gets them, and never calls it asleep (FL-2543)', async () => {
    const canTake = takes(WorkerWorkReason.NoModel);
    sdkMock.getWorkerInventory.mockResolvedValue(
      inventory([{ ...mac, ready: false, sleeping: false, canTake }]) as never,
    );
    draw();
    await fireEvent.click(await screen.findByRole('button', { name: /Studio Mac/ }));
    expect(screen.getAllByText('No AI models yet').length).toBeGreaterThan(0);
    expect(screen.getByText(/gets its AI models when you give it work/)).toBeVisible();
    expect(screen.queryByText('Asleep')).toBeNull();
  });

  it('puts the work of a home with one computer on that computer', async () => {
    draw();
    expect(await on('This server')).toEqual(expect.arrayContaining(['Visual search', 'Faces & identity', 'Upkeep']));
    expect(await on('Not Running')).toEqual(expect.arrayContaining(['Enhance & upscale']));
    expect(screen.queryByText('First One Free')).toBeNull();
  });

  it('moves work to one computer in a single save, and puts it back with Undo', async () => {
    sdkMock.getWorkerInventory.mockResolvedValue(inventory([mac]) as never);
    draw();
    expect(await on('First One Free')).toContain('Visual search');
    await fireEvent.click(screen.getByRole('button', { name: 'Visual search' }));
    expect(place(/^First One Free/)).toBeChecked();
    expect(place(/^Frameleaf Cloud/)).toBeDisabled();
    await fireEvent.click(place(/^Studio Mac/));
    const sent = (placements: object[]) => ({ mlPlacementsUpdateDto: { placements } });
    await waitFor(() =>
      expect(sdkMock.setMlPlacements).toHaveBeenCalledExactlyOnceWith(
        sent([{ workload: MlWorkload.Clip, sources: ['desktops'], desktopId: 'mac' }]),
      ),
    );
    await waitFor(() => expect(state.undo).toHaveBeenCalledOnce());
    await waitFor(() => expect(place(/^Studio Mac/)).toBeEnabled());
    await state.undo.mock.calls[0][1]();
    expect(sdkMock.setMlPlacements).toHaveBeenLastCalledWith(sent([{ workload: MlWorkload.Clip, sources: null }]));
  });

  it('says why a computer can’t be chosen, and offers the one change that lets it', async () => {
    sdkMock.getWorkerInventory.mockResolvedValue(inventory([{ ...mac, household: false }]) as never);
    draw();
    await on('First One Free');
    await fireEvent.click(screen.getByRole('button', { name: 'Visual search' }));
    expect(place(/^Studio Mac/)).toBeDisabled();
    expect(place(/^Studio Mac/)).toHaveTextContent('Only works on its owner’s photos');
    await fireEvent.click(screen.getByRole('button', { name: 'Work on everyone’s photos' }));
    await waitFor(() =>
      expect(sdkMock.setDesktopHousehold).toHaveBeenCalledWith({ id: 'mac', desktopHouseholdDto: { enabled: true } }),
    );
  });

  it('leaves everything where it was when a move fails, with no Undo', async () => {
    sdkMock.getWorkerInventory.mockResolvedValue(inventory([mac]) as never);
    sdkMock.setMlPlacements.mockRejectedValue(new Error('offline'));
    draw();
    await on('First One Free');
    await fireEvent.click(screen.getByRole('button', { name: 'Visual search' }));
    await fireEvent.click(place(/^Studio Mac/));
    await waitFor(() => expect(sdkMock.listMlDestinations).toHaveBeenCalledTimes(2));
    expect(place(/^First One Free/)).toBeChecked();
    expect(state.undo).not.toHaveBeenCalled();
  });

  it('still draws this server and its work when the computers could not be read', async () => {
    sdkMock.getWorkerInventory.mockRejectedValue(new Error('offline'));
    draw(true);
    expect(await on('This server')).toContain('Ready to browse');
    expect(screen.getByText(en.frameleaf_workruns_unread)).toBeInTheDocument();
  });

  it('opens the computer an address names', async () => {
    sdkMock.getWorkerInventory.mockResolvedValue(inventory([mac]) as never);
    state.url.searchParams.set('computer', 'studio mac');
    draw();
    await on('First One Free');
    // beside the picture in a wide window, over it in a narrow one, as here
    expect(await screen.findByRole('dialog', { name: 'Studio Mac' })).toBeInTheDocument();
  });
});
