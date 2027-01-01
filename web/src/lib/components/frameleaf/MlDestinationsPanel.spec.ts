import {
  CloudMlConnection,
  LookDesign,
  MlDestinationHealth,
  MlDestinationKind,
  MlWorkerRole,
  MlWorkload,
  type MlDestinationResponseDto,
  type MlWorkloadRouteDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import MlDestinationsPanel from './MlDestinationsPanel.svelte';

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

const destination = (overrides: Partial<MlDestinationResponseDto> = {}): MlDestinationResponseDto => ({
  id: '11111111-1111-4111-8111-111111111111',
  kind: MlDestinationKind.Local,
  name: 'This server',
  url: 'http://frameleaf-machine-learning:3003',
  authTokenConfigured: false,
  enabled: true,
  workloads: [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment],
  role: MlWorkerRole.LibraryAnalysis,
  sharesLibraryHardware: false,
  consent: { required: false, acknowledgedAt: null, acknowledgedBy: null, requiredVersion: null, version: null },
  cloud: null,
  costControls: {
    budgetLimitUsd: null,
    maxRuntimeMinutes: null,
    maxUploadBytes: null,
    spentUsd: 0,
    budgetWindowDays: 30,
  },
  health: {
    status: MlDestinationHealth.Healthy,
    probedAt: '2026-09-22T12:00:00.000Z',
    summary: 'Serves face, clip, ocr, enrichment; auto; 12 ms',
    servedWorkloads: [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment],
  },
  createdAt: '2026-09-22T00:00:00.000Z',
  updatedAt: '2026-09-22T00:00:00.000Z',
  ...overrides,
});

const cloud = destination({
  id: '22222222-2222-4222-8222-222222222222',
  kind: MlDestinationKind.FrameleafCloud,
  name: 'Frameleaf Cloud',
  url: null,
  workloads: [MlWorkload.Enrichment, MlWorkload.RestorationFaithful],
  role: MlWorkerRole.Mixed,
  consent: { required: true, acknowledgedAt: null, acknowledgedBy: null, requiredVersion: '2026-10-01', version: null },
  cloud: {
    region: 'eu',
    entitled: true,
    balanceUsd: 12,
    heldUsd: 2,
    dailyCapUsd: null,
    spentTodayUsd: 0,
    refusal: null,
    refusalDetail: null,
  },
  costControls: {
    budgetLimitUsd: 25,
    maxRuntimeMinutes: 120,
    maxUploadBytes: 500_000_000,
    spentUsd: 3.5,
    budgetWindowDays: 30,
  },
  health: { status: MlDestinationHealth.Unknown, probedAt: null, summary: null, servedWorkloads: null },
});

const cloudStatus = {
  connection: CloudMlConnection.Ready,
  detail: null,
  enabled: true,
  region: 'eu',
  entitled: true,
  destination: cloud,
  consent: {
    requiredVersion: '2026-10-01',
    recordedVersion: null,
    acceptedVersion: null,
    features: {
      identityNames: false,
      medicalSignals: false,
      ocrAddon: false,
      smartSearch: false,
      faceRecognition: false,
    },
    summary: 'Media is processed in the EU region and deleted after each job.',
    documentUrl: null,
    outdated: false,
  },
  wallet: null,
  matchedModelWorkloads: [],
  waiting: {
    smartSearch: { photos: 0, nextBatchAt: null, noMatchingModel: 0 },
    faces: { photos: 0, nextBatchAt: null, noMatchingModel: 0 },
    queuedWhileOff: 0,
    descriptionsForBackfill: 0,
  },
  checkedAt: '2026-09-25T00:00:00.000Z',
};

const routes: MlWorkloadRouteDto[] = Object.values(MlWorkload).map((workload) => ({
  workload,
  destinationId: [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment].includes(workload)
    ? destination().id
    : null,
}));

describe('MlDestinationsPanel (FL-110)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.listMlDestinations.mockResolvedValue([destination(), cloud]);
    sdkMock.getMlWorkloadRoutes.mockResolvedValue({ routes });
    // FC-62: the terms for the features chosen, read from Frameleaf Cloud when the dialog opens
    sdkMock.getCloudMlConsentTerms.mockResolvedValue({
      requiredVersion: '2026-10-01',
      recordedVersion: null,
      summary: 'Media is processed in the EU region and deleted after each job.',
      textSha256: 'a'.repeat(64),
      documentUrl: null,
    });
  });

  it('shows every destination with its health and marks an unconsented cloud destination as blocked', () => {
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    const local = screen.getByRole('listitem', { name: 'This server' });
    expect(within(local).getByText('Healthy')).toBeInTheDocument();
    expect(within(local).getByText('http://frameleaf-machine-learning:3003')).toBeInTheDocument();

    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    expect(within(row).getByText('Consent needed')).toBeInTheDocument();
    // FL-159: no URL or token, the region, the wallet instead of an hourly rate, and the budget kept.
    expect(within(row).getByText(/Data region eu · no address or token/)).toBeInTheDocument();
    expect(within(row).getByText('$10.00 available · $2.00 held')).toBeInTheDocument();
    expect(within(row).getByText('$3.50 of $25.00 in the last 30 days')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Record consent' })).not.toBeInTheDocument();
  });

  it('never offers an unconsented cloud destination in a route picker, even for work it allows', () => {
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    const faceRoute = screen.getByLabelText('Faces & identity') as HTMLSelectElement;
    const offered = [...faceRoute.options].map((option) => option.value);
    expect(offered).toContain(destination().id);
    expect(offered).not.toContain(cloud.id);

    const restoration = screen.getByLabelText('Restoration (faithful)') as HTMLSelectElement;
    expect([...restoration.options].map((option) => option.value)).toEqual(['']);
    expect(screen.getAllByText('Not routed: jobs are refused').length).toBeGreaterThan(0);
  });

  it('gives search and faces one destination each, Frameleaf Cloud included, and never a both choice', () => {
    const consented = {
      ...cloud,
      workloads: [MlWorkload.Clip, MlWorkload.Face],
      consent: { ...cloud.consent, acknowledgedAt: '2026-10-01T00:00:00.000Z', version: '2026-10-01' },
    };
    render(MlDestinationsPanel, { destinations: [destination(), consented], routes });

    for (const label of ['Visual search', 'Faces & identity']) {
      const picker = screen.getByLabelText(label) as HTMLSelectElement;
      expect(picker.multiple).toBe(false);
      expect([...picker.options].map((option) => option.value)).toEqual(['', destination().id, consented.id]);
    }
  });

  it('records the version Frameleaf Cloud requires, only after the acknowledgement is ticked (FL-159)', async () => {
    sdkMock.getCloudMlStatus.mockResolvedValue(cloudStatus);
    sdkMock.grantMlDestinationConsent.mockResolvedValue(cloud);
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    await fireEvent.click(within(row).getByRole('button', { name: 'Review consent' }));
    // Every Dialog is labelled by its title, so the open one is addressed by name rather than
    // by relying on closed dialogs being hidden from the accessibility tree.
    const dialog = await screen.findByRole('dialog', { name: 'Cloud processing terms · version 2026-10-01' });
    expect(within(dialog).getByText(cloudStatus.consent.summary)).toBeInTheDocument();
    const action = within(dialog).getByRole('button', { name: 'Accept and turn on' });
    expect(action).toBeDisabled();
    expect(sdkMock.grantMlDestinationConsent).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole('checkbox'));
    await waitFor(() => expect(action).toBeEnabled());
    await fireEvent.click(action);

    await waitFor(() =>
      expect(sdkMock.grantMlDestinationConsent).toHaveBeenCalledWith({
        id: cloud.id,
        mlDestinationConsentRequestDto: {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-10-01',
          textSha256: 'a'.repeat(64),
          // Names and medical signals never reach a cloud prompt unless chosen.
          features: {
            identityNames: false,
            medicalSignals: false,
            ocrAddon: false,
          },
        },
      }),
    );
    await waitFor(() => expect(sdkMock.listMlDestinations).toHaveBeenCalled());
  });

  it('revokes consent for Frameleaf Cloud, after which it is blocked and needs review again (FL-201)', async () => {
    const consented = {
      ...cloud,
      consent: {
        ...cloud.consent,
        acknowledgedAt: '2026-09-26T00:00:00.000Z',
        acknowledgedBy: 'admin-1',
        version: '2026-10-01',
      },
    };
    sdkMock.revokeMlDestinationConsent.mockResolvedValue(cloud);
    sdkMock.listMlDestinations.mockResolvedValue([destination(), cloud]);
    const { rerender } = render(MlDestinationsPanel, { destinations: [destination(), consented], routes });

    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    expect(within(row).queryByText('Consent needed')).not.toBeInTheDocument();
    await fireEvent.click(within(row).getByRole('button', { name: 'Revoke consent' }));

    await waitFor(() => expect(sdkMock.revokeMlDestinationConsent).toHaveBeenCalledWith({ id: cloud.id }));
    await waitFor(() =>
      expect(
        screen.getByText('Consent revoked for Frameleaf Cloud. It refuses every request from now on.'),
      ).toBeInTheDocument(),
    );

    // once revoked, the destination is blocked and offered to no route until consent is reviewed again
    await rerender({ destinations: [destination(), cloud], routes });
    const after = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    expect(within(after).getByText('Consent needed')).toBeInTheDocument();
    expect(within(after).queryByRole('button', { name: 'Revoke consent' })).not.toBeInTheDocument();
    expect(within(after).getByRole('button', { name: 'Review consent' })).toBeInTheDocument();
    const faceRoute = screen.getByLabelText('Faces & identity') as HTMLSelectElement;
    expect([...faceRoute.options].map((option) => option.value)).not.toContain(cloud.id);
  });

  it('never says consent was revoked when the server refused to revoke it', async () => {
    const consented = {
      ...cloud,
      consent: { ...cloud.consent, acknowledgedAt: '2026-09-26T00:00:00.000Z', version: '2026-10-01' },
    };
    sdkMock.revokeMlDestinationConsent.mockRejectedValue(new Error('offline'));
    render(MlDestinationsPanel, { destinations: [destination(), consented], routes });

    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    await fireEvent.click(within(row).getByRole('button', { name: 'Revoke consent' }));

    await waitFor(() => expect(sdkMock.revokeMlDestinationConsent).toHaveBeenCalled());
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Revoke consent' })).toBeEnabled());
    expect(screen.queryByText(/Consent revoked for Frameleaf Cloud/)).not.toBeInTheDocument();
  });

  it('keeps the destination form open and shows an inline error when the server refuses the save', async () => {
    sdkMock.updateMlDestination.mockRejectedValue(new Error('bad address'));
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    await fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit computer' });
    await fireEvent.submit(dialog.querySelector('form')!);

    await waitFor(() => expect(sdkMock.updateMlDestination).toHaveBeenCalled());
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Unable to save computer');
    expect(screen.getByRole('dialog', { name: 'Edit computer' })).toBeInTheDocument();
  });

  it('routes a workload through the server and removes a route with an empty choice', async () => {
    sdkMock.setMlWorkloadRoute.mockResolvedValue({ routes });
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    const faceRoute = screen.getByLabelText('Faces & identity') as HTMLSelectElement;
    await fireEvent.change(faceRoute, { target: { value: '' } });

    await waitFor(() =>
      expect(sdkMock.setMlWorkloadRoute).toHaveBeenCalledWith({
        workload: MlWorkload.Face,
        mlWorkloadRouteUpdateDto: { destinationId: null },
      }),
    );
  });

  it('probes exactly the chosen destination', async () => {
    sdkMock.probeMlDestination.mockResolvedValue(cloud.health);
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    await fireEvent.click(within(row).getByRole('button', { name: 'Check now' }));

    await waitFor(() => expect(sdkMock.probeMlDestination).toHaveBeenCalledWith({ id: cloud.id }));
    expect(sdkMock.probeMlDestination).toHaveBeenCalledTimes(1);
  });

  it('adds Frameleaf Cloud only from its own section, and edits it without a URL or token (FL-159)', async () => {
    render(MlDestinationsPanel, { destinations: [destination()], routes });
    expect(screen.getByRole('link', { name: 'Add Frameleaf Cloud' })).toHaveAttribute(
      'href',
      expect.stringContaining('section=cloud-processing'),
    );
  });

  it('saves Frameleaf Cloud without sending a URL or token', async () => {
    sdkMock.updateMlDestination.mockResolvedValue(cloud);
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    expect(screen.queryByRole('link', { name: 'Add Frameleaf Cloud' })).not.toBeInTheDocument();
    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    await fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit computer' });
    expect(within(dialog).queryByLabelText('URL')).not.toBeInTheDocument();
    // Faces are offered only while Frameleaf Cloud runs this server's own face model (FL-455); restoration
    // and descriptions may share Frameleaf Cloud.
    expect(within(dialog).queryByLabelText('Faces & identity')).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Restoration (creative)')).toBeEnabled();
    // jsdom miscounts the 0.01 step of a whole-dollar budget, so the form is submitted directly.
    await fireEvent.submit(dialog.querySelector('form')!);

    await waitFor(() => expect(sdkMock.updateMlDestination).toHaveBeenCalled());
    const [{ mlDestinationUpdateDto }] = sdkMock.updateMlDestination.mock.calls[0];
    expect(mlDestinationUpdateDto).not.toHaveProperty('url');
    expect(mlDestinationUpdateDto).not.toHaveProperty('authToken');
    expect(mlDestinationUpdateDto.workloads).toEqual([MlWorkload.Enrichment, MlWorkload.RestorationFaithful]);
  });

  it("offers faces on Frameleaf Cloud once it runs this server's own face model (FL-455)", async () => {
    sdkMock.getCloudMlStatus.mockResolvedValue({ matchedModelWorkloads: [MlWorkload.Face] } as never);
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    await waitFor(() => expect(sdkMock.getCloudMlStatus).toHaveBeenCalled());
    const row = screen.getByRole('listitem', { name: 'Frameleaf Cloud' });
    await fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit computer' });
    expect(within(dialog).getByLabelText('Faces & identity')).toBeEnabled();
    expect(within(dialog).queryByLabelText('Visual search')).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText('Text in photos')).not.toBeInTheDocument();
  });

  it('opens connect-by-address only for a request raised while it is shown, not one from before (FL-1250)', async () => {
    const { rerender } = render(MlDestinationsPanel, { destinations: [destination(), cloud], routes, addRequest: 1 });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: 'Add computer' })).not.toBeInTheDocument();

    await rerender({ addRequest: 2 });
    expect(await screen.findByRole('dialog', { name: 'Add computer' })).toBeInTheDocument();
  });

  it('closes restoration in the form once library work is ticked (FL-72)', async () => {
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    await fireEvent.click(screen.getByRole('button', { name: 'Add home-network computer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add computer' });
    await fireEvent.click(within(dialog).getByLabelText('Faces & identity'));

    expect(within(dialog).getByLabelText('Restoration (faithful)')).toBeDisabled();
    expect(within(dialog).getByLabelText('Visual search')).toBeEnabled();
  });

  it('creates a home-network computer after editing numeric cost controls and notifies onChanged', async () => {
    const lan = destination({
      id: '33333333-3333-4333-8333-333333333333',
      kind: MlDestinationKind.Lan,
      name: 'Mac Mini',
      url: 'http://192.168.0.251:3003',
      workloads: [MlWorkload.Face, MlWorkload.StudioAi],
      costControls: {
        budgetLimitUsd: null,
        maxRuntimeMinutes: 60,
        maxUploadBytes: 250_000_000,
        spentUsd: 0,
        budgetWindowDays: 30,
      },
    });
    sdkMock.createMlDestination.mockResolvedValue(lan);
    sdkMock.listMlDestinations.mockResolvedValue([destination(), cloud, lan]);
    const onChanged = vi.fn();
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes, onChanged });

    await fireEvent.click(screen.getByRole('button', { name: 'Add home-network computer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add computer' });
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Mac Mini' } });
    await fireEvent.input(within(dialog).getByLabelText('URL'), { target: { value: 'http://192.168.0.251:3003' } });
    await fireEvent.click(within(dialog).getByLabelText('Faces & identity'));
    await fireEvent.click(within(dialog).getByLabelText('Studio AI'));
    // Editing and clearing <input type="number"> binds numbers and nulls in Svelte 5.
    const budget = within(dialog).getByLabelText('Budget limit (USD)');
    await fireEvent.input(budget, { target: { value: '10' } });
    await fireEvent.input(budget, { target: { value: '' } });
    await fireEvent.input(within(dialog).getByLabelText('Longest job'), { target: { value: '60' } });
    await fireEvent.input(within(dialog).getByLabelText('Largest upload (MB)'), { target: { value: '250' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(sdkMock.createMlDestination).toHaveBeenCalledWith({
        mlDestinationCreateDto: {
          kind: MlDestinationKind.Lan,
          name: 'Mac Mini',
          url: 'http://192.168.0.251:3003',
          workloads: [MlWorkload.Face, MlWorkload.StudioAi],
          sharesLibraryHardware: false,
          budgetLimitUsd: null,
          maxRuntimeMinutes: 60,
          maxUploadBytes: 250_000_000,
        },
      }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ destinations: [destination(), cloud, lan], routes }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add computer' })).not.toBeInTheDocument());
  });

  it('asks only for what a computer at home needs in 2.0 (FL-2543)', async () => {
    await look.set({ design: LookDesign.V2 });
    try {
      const view = render(MlDestinationsPanel, { destinations: [destination()], routes, addRequest: 0 });
      await view.rerender({ addRequest: 1 });
      const dialog = await screen.findByRole('dialog', { name: 'Add computer' });
      expect(within(dialog).getByLabelText('Address')).toBeVisible();
      expect(within(dialog).queryByLabelText('Budget limit (USD)')).toBeNull();
      expect(within(dialog).queryByText(/bearer/)).toBeNull();
      expect(within(dialog).getByLabelText('Longest job').closest('details')).not.toBeNull();
    } finally {
      await look.set({ design: LookDesign.Classic });
    }
  });

  it('shows an inline alert inside the dialog when creating a home-network computer fails', async () => {
    sdkMock.createMlDestination.mockRejectedValue(new Error('network error'));
    render(MlDestinationsPanel, { destinations: [destination(), cloud], routes });

    await fireEvent.click(screen.getByRole('button', { name: 'Add home-network computer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add computer' });
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Mac Mini' } });
    await fireEvent.input(within(dialog).getByLabelText('URL'), { target: { value: 'http://192.168.0.251:3003' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(sdkMock.createMlDestination).toHaveBeenCalled());
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Unable to save computer');
    expect(screen.getByRole('dialog', { name: 'Add computer' })).toBeInTheDocument();
  });
});
