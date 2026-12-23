import {
  CloudMlConnection,
  CloudMlSettlementOutcome,
  MlWorkload,
  type AdminConfigDto,
  type CloudMlStatusResponseDto,
  type CloudMlWalletDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import { handleError } from '$lib/utils/handle-error';
import en from '../../../../../../i18n/en.json';
import CloudMlSection from './CloudMlSection.svelte';

const draftRef = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { configFile: false } },
}));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/system-config-draft.svelte')>()),
  getSystemConfigDraft: () => draftRef.current,
}));

const cloudConfig = (enabled = false, modelName?: string) =>
  ({
    ...(modelName && { machineLearning: { imageDescription: { modelName } } }),
    frameleafCloud: {
      cloudMl: {
        enabled,
        routing: {
          descriptions: 'both',
          upscale: 'local',
          restoration: 'local',
          studio: 'local',
          interpolation: 'local',
        },
        startWith: 'local',
        autoDescribe: { enabled: false, dailyBudgetUsd: 2 },
        faces: { enabled: false },
        spenders: [],
      },
    },
  }) as unknown as AdminConfigDto;

const savedTurnedOn = () =>
  (sdkMock.updateAdminConfigWithRevision.mock.calls.at(-1)?.[0].adminConfigRevisionUpdateDto.config as AdminConfigDto)
    .frameleafCloud!.cloudMl;

const useDraft = (enabled = false, modelName?: string) => {
  const store = new SystemConfigDraftStore(
    { config: cloudConfig(enabled, modelName), revision: 'r1' },
    { defaults: cloudConfig(), load: vi.fn(), save: vi.fn() },
  );
  draftRef.current = store;
  return store;
};

const wallet: CloudMlWalletDto = {
  balanceUsd: 12,
  heldUsd: 2,
  availableUsd: 10,
  dailyCapUsd: 20,
  spentTodayUsd: 5,
  autoTopUp: false,
  topUpUrl: null,
  settingsUrl: null,
  updatedAt: '2026-09-25T09:00:00.000Z',
};

const consent = (acceptedVersion: string | null) => ({
  requiredVersion: '2026-10-01',
  recordedVersion: acceptedVersion,
  acceptedVersion,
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
});

const status = (overrides: Partial<CloudMlStatusResponseDto> = {}): CloudMlStatusResponseDto => ({
  connection: CloudMlConnection.Ready,
  detail: null,
  enabled: false,
  region: 'eu',
  entitled: true,
  destination: null,
  consent: consent(null),
  wallet,
  matchedModelWorkloads: [],
  waiting: {
    smartSearch: { photos: 0, nextBatchAt: null, noMatchingModel: 0 },
    faces: { photos: 0, nextBatchAt: null, noMatchingModel: 0 },
    queuedWhileOff: 0,
    descriptionsForBackfill: 0,
  },
  checkedAt: '2026-09-25T09:00:00.000Z',
  ...overrides,
});

describe('CloudMlSection (FL-159, prototype Processing)', () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getCloudMlStatus.mockResolvedValue(status());
    sdkMock.getCloudMlSettlements.mockResolvedValue({ items: [] });
    sdkMock.getMlWorkloadRoutes.mockResolvedValue({ routes: [] });
    sdkMock.getHardwareCheck.mockRejectedValue(new Error('not checked'));
    sdkMock.searchUsersAdmin.mockResolvedValue([]);
    // FC-62: the terms for the features chosen, read from Frameleaf Cloud when the dialog opens
    sdkMock.getCloudMlConsentTerms.mockResolvedValue({
      requiredVersion: '2026-10-01',
      recordedVersion: null,
      summary: 'Media is processed in the EU region and deleted after each job.',
      textSha256: 'a'.repeat(64),
      documentUrl: null,
    });
  });

  it('lets an administrator allow a person to spend the AI Wallet, with an optional monthly limit', async () => {
    sdkMock.searchUsersAdmin.mockResolvedValue([
      { id: 'user-2', name: 'Robin', email: 'robin@example.test', isAdmin: false, deletedAt: null },
      { id: 'admin-1', name: 'Alex', email: 'alex@example.test', isAdmin: true, deletedAt: null },
    ] as never);
    const store = useDraft(true);
    render(CloudMlSection);

    const select = await screen.findByLabelText(/Allow someone else/);
    // administrators always may, so only Robin is offered
    await vi.waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2));
    await fireEvent.change(select, { target: { value: 'user-2' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    expect(store.draft.frameleafCloud!.cloudMl.spenders).toEqual([{ userId: 'user-2', monthlyCapUsd: null }]);

    await fireEvent.change(screen.getByLabelText('Monthly limit for Robin · robin@example.test'), {
      target: { value: '25' },
    });
    expect(store.draft.frameleafCloud!.cloudMl.spenders).toEqual([{ userId: 'user-2', monthlyCapUsd: 25 }]);

    await fireEvent.click(screen.getByRole('button', { name: 'Stop allowing Robin · robin@example.test' }));
    expect(store.draft.frameleafCloud!.cloudMl.spenders).toEqual([]);
  });

  it('asks to link the server first and keeps the toggle off until then', async () => {
    useDraft();
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ connection: CloudMlConnection.NotLinked, consent: null, wallet: null, region: null }),
    );
    render(CloudMlSection);

    // The hero's "Link this server" is the one way on; no plan is offered beside "No plan needed".
    expect(await screen.findByRole('button', { name: en.frameleaf_cp_link_server })).toBeInTheDocument();
    expect(screen.queryByText('Cloud processing is pay as you go')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Get Frameleaf Cloud' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Cloud processing' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset this page' })).not.toBeInTheDocument();
    expect(screen.getAllByText('Not linked').length).toBeGreaterThan(0);
    expect(screen.getByRole('switch', { name: 'Use Frameleaf Cloud for chosen jobs' })).toBeDisabled();
  });

  it('shows the terms before turning on, and records the required version only once they are read', async () => {
    const store = useDraft();
    vi.spyOn(store, 'refresh').mockResolvedValue(true);
    sdkMock.createCloudMlDestination.mockResolvedValue({ id: 'cloud-1' } as never);
    sdkMock.grantMlDestinationConsent.mockResolvedValue({} as never);
    sdkMock.getAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(false), revision: 'r1' });
    sdkMock.updateAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(true), revision: 'r2' });
    render(CloudMlSection);

    const toggle = await screen.findByRole('switch', { name: 'Use Frameleaf Cloud for chosen jobs' });
    await vi.waitFor(() => expect(toggle).toBeEnabled());
    await fireEvent.click(toggle);

    const dialog = await screen.findByRole('dialog', { name: 'Cloud processing terms · version 2026-10-01' });
    expect(store.draft.frameleafCloud!.cloudMl.enabled).toBe(false);
    expect(within(dialog).getByText('eu · your account’s region')).toBeInTheDocument();
    const accept = within(dialog).getByRole('button', { name: 'Accept and turn on' });
    expect(accept).toBeDisabled();
    await fireEvent.click(within(dialog).getByRole('checkbox'));
    await vi.waitFor(() => expect(accept).toBeEnabled());
    await fireEvent.click(accept);

    await vi.waitFor(() => expect(sdkMock.grantMlDestinationConsent).toHaveBeenCalled());
    expect(sdkMock.grantMlDestinationConsent).toHaveBeenCalledWith({
      id: 'cloud-1',
      mlDestinationConsentRequestDto: {
        acknowledgeMediaLeavesNetwork: true,
        version: '2026-10-01',
        textSha256: 'a'.repeat(64),
        features: {
          identityNames: false,
          medicalSignals: false,
          ocrAddon: false,
        },
      },
    });
    // saved at once, with no settings bar
    await vi.waitFor(() => expect(sdkMock.updateAdminConfigWithRevision).toHaveBeenCalled());
    expect(savedTurnedOn().enabled).toBe(true);
    // FL-2354: it is on now, so the notice says so and asks for no Save
    expect(await screen.findByText('Terms 2026-10-01 accepted. Cloud processing is on.')).toBeInTheDocument();
  });

  it('says cloud processing is on only once turning it on was saved (FL-2354)', async () => {
    useDraft();
    sdkMock.createCloudMlDestination.mockResolvedValue({ id: 'cloud-1' } as never);
    sdkMock.grantMlDestinationConsent.mockResolvedValue({} as never);
    sdkMock.getAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(false), revision: 'r1' });
    sdkMock.updateAdminConfigWithRevision.mockRejectedValue(new Error('refused'));
    render(CloudMlSection);

    const toggle = await screen.findByRole('switch', { name: 'Use Frameleaf Cloud for chosen jobs' });
    await vi.waitFor(() => expect(toggle).toBeEnabled());
    await fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog', { name: 'Cloud processing terms · version 2026-10-01' });
    await fireEvent.click(within(dialog).getByRole('checkbox'));
    const accept = within(dialog).getByRole('button', { name: 'Accept and turn on' });
    await vi.waitFor(() => expect(accept).toBeEnabled());
    await fireEvent.click(accept);

    await vi.waitFor(() => expect(handleError).toHaveBeenCalled());
    expect(screen.queryByText(/accepted\. Cloud processing is on\./)).not.toBeInTheDocument();
  });

  it('counts search and faces with the work that may use Frameleaf Cloud, and keeps only text in photos home (FL-2356)', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), destination: { id: 'cloud-1' } as never }),
    );
    sdkMock.reconcileCloudMlUsage.mockResolvedValue({} as never);
    sdkMock.getMlWorkloadRoutes.mockResolvedValue({
      routes: [
        { workload: MlWorkload.Clip, destinationId: 'cloud-1', followsOrder: false, origin: null, revisionId: null },
        { workload: MlWorkload.Face, destinationId: 'local-1', followsOrder: true, origin: null, revisionId: null },
      ],
    });
    render(CloudMlSection);

    const always = (await screen.findByText('Always on this server')).closest('div')!;
    await vi.waitFor(() => expect(within(always).getByText('1 kind of work')).toBeInTheDocument());
    expect(within(always).getByText('Text in photos')).toBeInTheDocument();
    const cloud = screen.getByText('May use Frameleaf’s computers').closest('div')!;
    expect(within(cloud).getByText(/Smart search/)).toBeInTheDocument();
    const home = screen.getByText('Stays on your own computers').closest('div')!;
    expect(within(home).getByText(/Face recognition/)).toBeInTheDocument();
  });

  it('saves Turn on at once when the terms are already agreed, and leaves routes alone', async () => {
    useDraft();
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ consent: consent('2026-10-01'), destination: { id: 'cloud-1', consent: {} } as never }),
    );
    sdkMock.reconcileCloudMlUsage.mockResolvedValue({} as never);
    sdkMock.getAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(false), revision: 'r1' });
    sdkMock.updateAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(true), revision: 'r2' });
    render(CloudMlSection);

    const toggle = await screen.findByRole('switch', { name: 'Use Frameleaf Cloud for chosen jobs' });
    await vi.waitFor(() => expect(toggle).toBeEnabled());
    await fireEvent.click(toggle);

    await vi.waitFor(() => expect(sdkMock.updateAdminConfigWithRevision).toHaveBeenCalledTimes(1));
    expect(savedTurnedOn().enabled).toBe(true);
    expect(savedTurnedOn().routing).toEqual(cloudConfig(false).frameleafCloud!.cloudMl.routing);
  });

  describe('Waiting for Frameleaf Cloud', () => {
    const none = {
      smartSearch: { photos: 0, nextBatchAt: null, noMatchingModel: 0 },
      faces: { photos: 0, nextBatchAt: null, noMatchingModel: 0 },
      queuedWhileOff: 0,
      descriptionsForBackfill: 0,
    };

    it('stays away when nothing is waiting', async () => {
      useDraft(true);
      sdkMock.getCloudMlStatus.mockResolvedValue(
        status({ enabled: true, consent: consent('2026-10-01'), waiting: none }),
      );
      render(CloudMlSection);
      await screen.findByText('What may use the cloud');
      expect(screen.queryByText('Waiting for Frameleaf Cloud')).toBeNull();
    });

    it('shows only the rows that have work, each with a plain sentence', async () => {
      useDraft(true);
      const at = new Date(Date.now() + 8 * 60_000).toISOString();
      sdkMock.getCloudMlStatus.mockResolvedValue(
        status({
          enabled: true,
          consent: consent('2026-10-01'),
          waiting: {
            ...none,
            smartSearch: { photos: 12, nextBatchAt: at, noMatchingModel: 0 },
            faces: { photos: 0, nextBatchAt: null, noMatchingModel: 3 },
            descriptionsForBackfill: 340,
          },
        }),
      );
      render(CloudMlSection);

      expect(await screen.findByText('Waiting for Frameleaf Cloud')).toBeInTheDocument();
      expect(screen.getByText(/12 new photos join the next batch, by about/)).toBeInTheDocument();
      expect(
        screen.getByText(/3 photos are waiting because Frameleaf Cloud doesn’t offer the model/),
      ).toBeInTheDocument();
      expect(screen.getByText(/340 photos are waiting for you/)).toBeInTheDocument();
      expect(screen.queryByText(/turned off\.$/)).toBeNull();
      expect(screen.getByRole('link', { name: 'Choose a model' })).toHaveAttribute(
        'href',
        expect.stringContaining('faces'),
      );
    });

    it('offers Turn on for photos held while Cloud is off', async () => {
      useDraft(false);
      sdkMock.getCloudMlStatus.mockResolvedValue(
        status({ consent: consent('2026-10-01'), waiting: { ...none, queuedWhileOff: 7 } }),
      );
      sdkMock.getAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(false), revision: 'r1' });
      sdkMock.updateAdminConfigWithRevision.mockResolvedValue({ config: cloudConfig(true), revision: 'r2' });
      render(CloudMlSection);

      expect(
        await screen.findByText('7 photos are waiting because Frameleaf Cloud is turned off.'),
      ).toBeInTheDocument();
    });
  });

  it('asks to review new terms when the cloud requires a newer version, and records the new version (FL-201)', async () => {
    useDraft(true);
    const destination = { id: 'cloud-1', consent: { acknowledgedAt: '2026-09-01T00:00:00.000Z' } };
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({
        enabled: true,
        destination: destination as never,
        consent: { ...consent('2026-09-01'), requiredVersion: '2026-10-01', outdated: true },
      }),
    );
    sdkMock.grantMlDestinationConsent.mockResolvedValue({} as never);
    sdkMock.reconcileCloudMlUsage.mockResolvedValue({} as never);
    render(CloudMlSection);

    await vi.waitFor(() => expect(sdkMock.getCloudMlStatus).toHaveBeenCalled());
    await vi.waitFor(() => expect(document.body.textContent).toContain('The processing terms have changed'));
    expect(screen.getByText('Review version 2026-10-01 to keep sending jobs to Frameleaf Cloud.')).toBeInTheDocument();
    // nothing more is sent to the cloud on its own while the terms are outdated
    expect(screen.getByRole('switch', { name: 'Describe new photos automatically' })).toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'Review terms' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cloud processing terms · version 2026-10-01' });
    await fireEvent.click(within(dialog).getByRole('checkbox'));
    const accept = within(dialog)
      .getAllByRole('button')
      .find((button) => (button.textContent ?? '').includes('Accept'))!;
    await vi.waitFor(() => expect(accept).toBeEnabled());
    await fireEvent.click(accept);

    await vi.waitFor(() =>
      expect(sdkMock.grantMlDestinationConsent).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'cloud-1',
          mlDestinationConsentRequestDto: expect.objectContaining({ version: '2026-10-01' }),
        }),
      ),
    );
    expect(sdkMock.createCloudMlDestination).not.toHaveBeenCalled();
  });

  it('opens on the answer, says what leaves this server, and says the limits back (FL-541)', async () => {
    const store = useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(status({ enabled: true, consent: consent('2026-10-01') }));
    render(CloudMlSection);

    expect(await screen.findByRole('heading', { name: 'Cloud processing is on' })).toBeInTheDocument();
    expect(await screen.findByText('$10.00 of AI credit to spend. $5.00 spent today.')).toBeInTheDocument();
    expect(screen.getByText('What leaves this server')).toBeInTheDocument();
    expect(screen.getByText(/Never your originals, faces, or the names you gave people/)).toBeInTheDocument();
    expect(
      screen.getByText('Frameleaf will spend at most $20.00 a day in total. Nothing is ever charged automatically.'),
    ).toBeInTheDocument();

    store.draft.frameleafCloud!.cloudMl.autoDescribe.enabled = true;
    expect(
      await screen.findByText(/Up to \$2\.00 of that can go on describing new photos automatically\./),
    ).toBeInTheDocument();
  });

  it('says the credit is almost gone, and that cloud processing is off', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), wallet: { ...wallet, balanceUsd: 2.5, heldUsd: 2 } }),
    );
    const first = render(CloudMlSection);
    expect(await screen.findByRole('heading', { name: 'AI credit is almost gone' })).toBeInTheDocument();
    first.unmount();

    useDraft(false);
    sdkMock.getCloudMlStatus.mockResolvedValue(status({ consent: consent('2026-10-01') }));
    render(CloudMlSection);
    expect(await screen.findByRole('heading', { name: 'Cloud processing is off' })).toBeInTheDocument();
  });

  it('shows the AI Wallet in US dollars and saves a lower daily cap', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(status({ enabled: true, consent: consent('2026-10-01') }));
    sdkMock.updateCloudMlWallet.mockResolvedValue({ ...wallet, dailyCapUsd: 15 });
    render(CloudMlSection);

    // Spending › AI credit says what can be spent, what is set aside and the balance
    expect(
      await screen.findByText(/\$10\.00 to spend\. \$2\.00 is set aside .* Balance \$12\.00\./),
    ).toBeInTheDocument();
    // the hero says today's spending against the daily limit
    expect(screen.getByText('Daily limit $20.00')).toBeInTheDocument();
    const cap = screen.getByLabelText('Daily limit');
    await fireEvent.input(cap, { target: { value: '15' } });
    await fireEvent.change(cap);
    await vi.waitFor(() =>
      expect(sdkMock.updateCloudMlWallet).toHaveBeenCalledWith({ cloudMlWalletUpdateDto: { dailyCapUsd: 15 } }),
    );
  });

  it('sends raising the cap and turning on automatic top-up to the Frameleaf account (FL-177)', async () => {
    useDraft(true);
    const settingsUrl = 'https://frameleaf.cloud/wallet';
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), wallet: { ...wallet, settingsUrl } }),
    );
    render(CloudMlSection);

    const cap = await screen.findByLabelText('Daily limit');
    await fireEvent.input(cap, { target: { value: '30' } });
    await fireEvent.change(cap);
    expect(await screen.findByText(/happen in your Frameleaf account/)).toBeInTheDocument();
    expect(sdkMock.updateCloudMlWallet).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: /Raise the limit in your Frameleaf account/ })).toHaveAttribute(
      'href',
      settingsUrl,
    );
    expect(screen.getByRole('link', { name: /Turn it on in your Frameleaf account/ })).toHaveAttribute(
      'href',
      settingsUrl,
    );
    expect(screen.getByRole('switch', { name: 'Top up automatically' })).toBeDisabled();
  });

  it('treats any other 403 as a failure, not as a step-up (FL-177 review)', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), wallet: { ...wallet, dailyCapUsd: null } }),
    );
    sdkMock.isHttpError.mockReturnValueOnce(true);
    sdkMock.updateCloudMlWallet.mockRejectedValueOnce({ status: 403, data: { message: 'Forbidden' } });
    render(CloudMlSection);

    const cap = await screen.findByLabelText('Daily limit');
    await fireEvent.input(cap, { target: { value: '40' } });
    await fireEvent.change(cap);
    await vi.waitFor(() => expect(handleError).toHaveBeenCalled());
    expect(screen.queryByText(/happen in your Frameleaf account/)).toBeNull();
    expect(sdkMock.getCloudMlWallet).not.toHaveBeenCalled();
  });

  it('turns automatic top-up off from this server', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), wallet: { ...wallet, autoTopUp: true } }),
    );
    sdkMock.updateCloudMlWallet.mockResolvedValue({ ...wallet, autoTopUp: false });
    render(CloudMlSection);

    await fireEvent.click(await screen.findByRole('switch', { name: 'Top up automatically' }));
    await vi.waitFor(() =>
      expect(sdkMock.updateCloudMlWallet).toHaveBeenCalledWith({ cloudMlWalletUpdateDto: { autoTopUp: false } }),
    );
  });

  it('explains a step-up refusal from Frameleaf Cloud instead of failing', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), wallet: { ...wallet, dailyCapUsd: null } }),
    );
    sdkMock.isHttpError.mockReturnValueOnce(true);
    sdkMock.updateCloudMlWallet.mockRejectedValueOnce({
      status: 403,
      data: { message: 'step-up', code: 'step-up-required' },
    });
    sdkMock.getCloudMlWallet.mockResolvedValue({ ...wallet, dailyCapUsd: null });
    render(CloudMlSection);

    const cap = await screen.findByLabelText('Daily limit');
    await fireEvent.input(cap, { target: { value: '40' } });
    await fireEvent.change(cap);
    expect(await screen.findByText(/happen in your Frameleaf account/)).toBeInTheDocument();
    expect(sdkMock.getCloudMlWallet).toHaveBeenCalled();
  });

  it('checks out on frameleaf.cloud only when the cloud returned a top-up address', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({
        enabled: true,
        consent: consent('2026-10-01'),
        wallet: { ...wallet, topUpUrl: 'https://frameleaf.cloud/wallet/top-up' },
      }),
    );
    render(CloudMlSection);

    // the hero and Spending › AI credit both open the same dialog
    const add = await screen.findAllByRole('button', { name: 'Add credit' });
    expect(add).toHaveLength(2);
    await fireEvent.click(add[0]);
    const dialog = await screen.findByRole('dialog', { name: 'Add AI credit' });
    await fireEvent.click(within(dialog).getByRole('radio', { name: /\$50\.00/ }));
    expect(within(dialog).getByRole('link', { name: /Continue on frameleaf\.cloud/ })).toHaveAttribute(
      'href',
      'https://frameleaf.cloud/wallet/top-up?amount=50',
    );
  });

  it('estimates a job and says whether it could start now', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(status({ enabled: true, consent: consent('2026-10-01') }));
    render(CloudMlSection);

    expect(await screen.findByText(/This job could start now\./)).toBeInTheDocument();
    expect(screen.getByText(/^Likely \$0\.\d+, at most about \$0\.\d+/)).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText(/Quantity/), { target: { value: '100000' } });
    expect(await screen.findByText(/Would be refused: Add AI credit/)).toBeInTheDocument();
  });

  it('links to the page of each kind of work instead of holding its sliders', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(status({ enabled: true, consent: consent('2026-10-01') }));
    render(CloudMlSection);

    expect(await screen.findByRole('link', { name: en.frameleaf_cp_model_row_search_open })).toHaveAttribute(
      'href',
      expect.stringContaining('smart-search'),
    );
    expect(screen.getByRole('link', { name: en.frameleaf_cp_model_row_descriptions_open })).toHaveAttribute(
      'href',
      expect.stringContaining('descriptions'),
    );
    expect(screen.getByRole('link', { name: en.frameleaf_cp_model_row_restoration_open })).toHaveAttribute(
      'href',
      expect.stringContaining('restoration'),
    );
    expect(screen.getByRole('link', { name: en.frameleaf_cp_model_row_studio_open })).toHaveAttribute(
      'href',
      expect.stringContaining('studio'),
    );
    expect(screen.queryByRole('group', { name: 'Descriptions & tags' })).toBeNull();
    expect(sdkMock.getCloudMlCatalog).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Quantity/)).toBeInTheDocument();
  });

  it('lists recent cloud jobs with GPU time, workers, estimate and settled cost', async () => {
    useDraft(true);
    sdkMock.getCloudMlSettlements.mockResolvedValue({
      items: [
        {
          cloudJobId: 'job-1',
          workload: MlWorkload.RestorationFaithful,
          modelSku: 'realbasicvsr@1',
          modelName: null,
          computeSku: null,
          succeeded: true,
          outcome: CloudMlSettlementOutcome.Succeeded,
          settled: true,
          costUsd: 2.21,
          estimateUsd: 2.26,
          gpuSeconds: 540,
          workers: 5,
          credits: null,
          jobName: null,
          finishedAt: '2026-09-25T08:00:00.000Z',
        },
      ],
    });
    render(CloudMlSection);

    const recent = await screen.findByRole('region', { name: 'Recent cloud work' });
    const row = within(recent).getAllByRole('listitem')[0];
    expect(within(row).getByText(/estimated \$2\.26/)).toBeInTheDocument();
    expect(within(row).getByText(/9 min GPU time · 5 computers/)).toBeInTheDocument();
    expect(within(row).getByText('$2.21')).toBeInTheDocument();
  });

  it('says a cancelled job was not charged, lists one still to settle, and opens Activity (FL-2360)', async () => {
    useDraft(true);
    const job = {
      workload: MlWorkload.Upscale,
      modelSku: 'ms_enhance',
      modelName: 'Enhance · Standard',
      computeSku: null,
      succeeded: false,
      outcome: CloudMlSettlementOutcome.Cancelled,
      costUsd: 0,
      estimateUsd: 0.12,
      gpuSeconds: null,
      workers: null,
      credits: null,
      jobName: 'cloud_ml_job',
    };
    sdkMock.getCloudMlSettlements.mockResolvedValue({
      items: [
        { ...job, cloudJobId: 'job-2', settled: false, finishedAt: '2026-12-23T03:36:00.000Z' },
        { ...job, cloudJobId: 'job-1', settled: true, finishedAt: '2026-12-23T03:29:00.000Z' },
      ],
    });
    render(CloudMlSection);

    const recent = await screen.findByRole('region', { name: 'Recent cloud work' });
    const [unsettled, settled] = within(recent).getAllByRole('listitem');
    expect(within(unsettled).getByText('Cancelled')).toBeInTheDocument();
    expect(within(settled).getByText('Not charged')).toBeInTheDocument();
    expect(within(settled).queryByText('$0.00')).not.toBeInTheDocument();
    expect(within(settled).getByText(/Enhance · Standard · estimated \$0\.12/)).toBeInTheDocument();
    expect(within(recent).getByRole('link', { name: 'Open Activity' })).toHaveAttribute('href', '/activity');
  });

  it('applies settled charges with the explicit usage refresh before listing them', async () => {
    useDraft(true);
    sdkMock.getCloudMlStatus.mockResolvedValue(
      status({ enabled: true, consent: consent('2026-10-01'), destination: { id: 'cloud-1' } as never }),
    );
    sdkMock.reconcileCloudMlUsage.mockResolvedValue(undefined as never);
    render(CloudMlSection);

    await vi.waitFor(() => expect(sdkMock.getCloudMlSettlements).toHaveBeenCalled());
    expect(sdkMock.reconcileCloudMlUsage).toHaveBeenCalledTimes(1);
    expect(sdkMock.reconcileCloudMlUsage.mock.invocationCallOrder[0]).toBeLessThan(
      sdkMock.getCloudMlSettlements.mock.invocationCallOrder[0],
    );
  });
});
