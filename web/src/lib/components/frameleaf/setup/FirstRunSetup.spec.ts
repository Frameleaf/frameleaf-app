import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
import { createSetup, flowSteps } from '$lib/frameleaf/first-run-setup';
import { cloudManager } from '$lib/managers/cloud-manager.svelte';

const webAuthnMock = vi.hoisted(() => ({
  startRegistration: vi.fn(),
  cancelCeremony: vi.fn(),
}));
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: webAuthnMock.startRegistration,
  WebAuthnAbortService: { cancelCeremony: webAuthnMock.cancelCeremony },
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));

/**
 * FL-647: setup reads the server config the root layout already loaded (`serverConfigManager`)
 * instead of requesting it again. Each test sets what that load returned; unset, the manager is
 * not initialized and reading it throws, as it does before the root layout ran.
 */
const serverConfigState = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: {
    get value() {
      if (!serverConfigState.value) {
        throw new Error('Server config manager must be initialized first');
      }
      return serverConfigState.value;
    },
    init: vi.fn(),
    loadServerConfig: vi.fn(),
  },
}));

const setServerConfig = (config: unknown) => {
  serverConfigState.value = config;
};

describe('FirstRunSetup (FL-176)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    setServerConfig(undefined);
  });

  it('runs on the dark stage and opens with the logo intro', async () => {
    const { container } = render(FirstRunSetup, { initial: createSetup('new'), authenticated: false });
    const root = container.querySelector<HTMLElement>('section.frs-root');
    expect(root?.dataset.theme).toBe('dark');
    // the welcome line under the kit's own icon and wordmark, which fade in (nothing redrawn)
    const hero = screen.getByRole('heading', { level: 1, name: 'Your photos, beautifully kept. On your own server.' });
    expect(hero).toHaveClass('frs-tagline');
    expect(container.querySelector(':scope .frs-logo img.fl-logo-arrive')).toHaveAttribute('alt', 'Frameleaf');
    expect(container.querySelector('.frs-logo-stroke')).toBeNull();
    // Continue is live once the short arrival has settled
    await waitFor(() => expect(screen.getByRole('button', { name: /Continue setup/ })).not.toHaveAttribute('inert'));
    // Item 1: the one welcome also offers "Restore from a backup" (it had its own page before)
    expect(screen.getByRole('button', { name: 'Restore from a backup' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /Continue setup/ }));
    // FL-708 item 20: no "How you'll sign in" choice; the local administrator comes first
    expect(await screen.findByRole('heading', { name: 'Create your admin account' })).toBeInTheDocument();
    expect(screen.queryByText("How you'll sign in")).toBeNull();
    expect(root?.dataset.theme).toBe('dark');
    // the chapter rail marks Welcome done and Account current; the counter counts its chapters (item 2)
    expect(screen.getByRole('button', { name: /Account/, current: 'step' })).toBeInTheDocument();
    expect(screen.getByText('Account · 2 of 5')).toBeInTheDocument();
    expect(screen.getByText('Required')).toBeInTheDocument();
  });

  it('keeps the admin on the account step until it is complete, without saving the password', async () => {
    const state = createSetup('new');
    const account = flowSteps('new').findIndex((entry) => entry.id === 'account');
    render(FirstRunSetup, {
      initial: { ...state, step: account, reached: account },
      authenticated: false,
    });
    expect(screen.getByRole('heading', { name: 'Create your admin account' })).toBeInTheDocument();
    // item 19: one rule (length), then a hint; no character-class rules
    expect(screen.getByText('At least 8 characters')).toBeInTheDocument();
    expect(screen.queryByText('An uppercase letter')).toBeNull();
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'Correct-Horse-9' } });
    await fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    expect(await screen.findByText('Enter your name.')).toBeInTheDocument();
    expect(sdkMock.signUpAdmin).not.toHaveBeenCalled();
    expect(localStorage.getItem('frameleaf:setup:v1')).not.toContain('Correct-Horse-9');
  });

  it('keeps focus in the admin form while typing', async () => {
    const state = createSetup('new');
    const account = flowSteps('new').findIndex((entry) => entry.id === 'account');
    render(FirstRunSetup, {
      initial: { ...state, step: account, reached: account },
      authenticated: false,
    });
    const name = screen.getByLabelText('Name');
    name.focus();
    await fireEvent.input(name, { target: { value: 'A' } });
    await fireEvent.input(name, { target: { value: 'Al' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(name).toHaveFocus();
    expect(name).toHaveValue('Al');
  });

  it('submits the admin form on Enter, starts with the name and focuses the first problem', async () => {
    const state = createSetup('new');
    const account = flowSteps('new').findIndex((entry) => entry.id === 'account');
    const { container } = render(FirstRunSetup, {
      initial: { ...state, step: account, reached: account },
      authenticated: false,
    });
    const form = container.querySelector<HTMLFormElement>('form#frs-account-form')!;
    const fields = [...form.querySelectorAll('input')].map((input) => input.id);
    expect(fields).not.toContain('frs-setup-code');
    expect(fields[0]).toBe('frs-name');
    // Continue is the form's own submit button, so Enter and the button take the same path
    expect(screen.getByRole('button', { name: /Continue/ })).toHaveAttribute('form', 'frs-account-form');
    await fireEvent.submit(form);
    expect(await screen.findByText('Enter your name.')).toBeInTheDocument();
    // one announcement for the whole form; each message is tied to its field
    expect(within(form).getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-describedby', 'frs-name-error');
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveFocus());
    expect(sdkMock.signUpAdmin).not.toHaveBeenCalled();
  });

  it('does not call a library healthy when the check has no data, and links nowhere during setup', async () => {
    sdkMock.getFrameleafSetupLibrary.mockResolvedValue({ items: 1200, people: 4, albums: 9, bytes: 5e11 } as never);
    sdkMock.getSummary.mockRejectedValue(new Error('unavailable'));
    const state = createSetup('existing');
    const check = flowSteps('existing').findIndex((entry) => entry.id === 'library-check');
    render(FirstRunSetup, { initial: { ...state, step: check, reached: check }, authenticated: true });
    expect(await screen.findByText('We could not check the file records just now')).toBeInTheDocument();
    expect(screen.queryByText(/look healthy/)).toBeNull();
    expect(screen.queryByRole('link', { name: /Library care/ })).toBeNull();
  });

  it('shows the library location check without waiting for the hardware benchmark, in the unit that fits', async () => {
    sdkMock.getHardwareCheck.mockReturnValue(new Promise(() => {}) as never);
    sdkMock.getFrameleafSetupStorage.mockResolvedValue({
      path: '/library',
      writable: true,
      freeBytes: 18_644_967_424,
      totalBytes: 270_553_174_016,
    } as never);
    const state = createSetup('new');
    const library = flowSteps('new').findIndex((entry) => entry.id === 'library');
    const { container } = render(FirstRunSetup, {
      initial: { ...state, step: library, reached: library },
      authenticated: true,
    });
    expect(await screen.findByText('Writable, 19 GB free')).toBeInTheDocument();
    expect(screen.queryByText(/0\.0 TB/)).toBeNull();
    // item 4: the location is read-only text, not a field, and the step carries no "Required"
    expect(container.querySelector(':scope .frs-location code')).toHaveTextContent('/library');
    expect(container.querySelector('#frs-storage')).toBeNull();
    expect(screen.queryByText('Required')).toBeNull();
  });

  it('always says Continue, and sums up the library and privacy in words (items 3 and 5)', async () => {
    sdkMock.getHardwareCheck.mockReturnValue(new Promise(() => {}) as never);
    sdkMock.getFrameleafSetupStorage.mockResolvedValue({
      path: '/library',
      writable: true,
      freeBytes: 65_000_000_000,
      totalBytes: 270_553_174_016,
    } as never);
    const state = createSetup('new');
    const ready = flowSteps('new').findIndex((entry) => entry.id === 'ready');
    const privacy = flowSteps('new').findIndex((entry) => entry.id === 'privacy');
    const created = { ...state.choices, accountCreated: true, map: false };
    const { unmount } = render(FirstRunSetup, {
      initial: { ...state, step: privacy, reached: privacy, choices: created },
      authenticated: true,
    });
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
    expect(screen.queryByText('Use recommended')).toBeNull();
    unmount();
    render(FirstRunSetup, {
      initial: { ...state, step: ready, reached: ready, choices: created },
      authenticated: true,
    });
    expect(await screen.findByText('65 GB free · Year / Month')).toBeInTheDocument();
    expect(screen.getByText('Update checks on · Map tiles off')).toBeInTheDocument();
    expect(screen.queryByText(/\{\{|library\/admin/)).toBeNull();
  });

  describe('the welcome figures after an Immich import', () => {
    const welcome = () => {
      const state = createSetup('existing');
      const step = flowSteps('existing').findIndex((entry) => entry.id === 'welcome');
      return { ...state, step, reached: step };
    };
    const imported = { items: 80, people: 0, albums: 4, bytes: 306e6 } as never;
    // what is on screen: a counting figure's visible digits, or the plain figure
    const shown = (container: HTMLElement) =>
      [...container.querySelectorAll(':scope .frs-stats strong')].map(
        (figure) => (figure.querySelector(':scope [aria-hidden="true"]') ?? figure).textContent,
      );

    beforeEach(() => {
      // Right after an import the hardware check (a live benchmark) and the Library care summary
      // take seconds; the welcome figures must not wait for them.
      sdkMock.getHardwareCheck.mockReturnValue(new Promise(() => {}) as never);
      sdkMock.getSummary.mockReturnValue(new Promise(() => {}) as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
    });

    it('shows the real totals while slower checks are still out', async () => {
      sdkMock.getFrameleafSetupLibrary.mockResolvedValue(imported);
      const { container } = render(FirstRunSetup, { initial: welcome(), authenticated: true });
      await waitFor(() => expect(shown(container)).toEqual(['80', '0', '4', '306 MB']));
    });

    it('shows totals that land after the intro at once, never counting up from 0', async () => {
      let land!: (value: never) => void;
      sdkMock.getFrameleafSetupLibrary.mockReturnValue(new Promise((resolve) => (land = resolve)) as never);
      const { container } = render(FirstRunSetup, { initial: welcome(), authenticated: true });
      await waitFor(() => expect(screen.getByRole('button', { name: /Continue setup/ })).not.toHaveAttribute('inert'));
      land(imported);
      // one macrotask: the request settles and redraws, before any count-up frame could run
      await new Promise((resolve) => setTimeout(resolve, 0));
      await tick();
      expect(shown(container)).toEqual(['80', '0', '4', '306 MB']);
    });
  });

  it('asks the existing library admin to sign in once', () => {
    render(FirstRunSetup, { initial: createSetup('existing'), authenticated: false });
    expect(screen.getByRole('heading', { name: 'Sign in to finish setting up' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in and continue' })).toBeInTheDocument();
  });

  describe('Add a Frameleaf account (FL-708 item 20)', () => {
    const accountStep = (choices: Partial<ReturnType<typeof createSetup>['choices']> = {}) => {
      const state = createSetup('new');
      const step = flowSteps('new').findIndex((entry) => entry.id === 'frameleaf-account');
      return {
        ...state,
        step,
        reached: step,
        choices: {
          ...state.choices,
          accountCreated: true,
          adminName: 'Ada',
          adminEmail: 'ada@example.com',
          ...choices,
        },
      };
    };
    const cloud = (status: object) => {
      sdkMock.getCloudStatus.mockResolvedValue({ configured: true, pending: null, ...status } as never);
      sdkMock.getLicenseStatus.mockResolvedValue({} as never);
      sdkMock.getLicenseProducts.mockResolvedValue({} as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
    };
    /** The cloud manager is shared: load this test's status before rendering, not an earlier test's link. */
    const cloudNow = async (status: object) => {
      cloud(status);
      await cloudManager.refresh();
    };
    const consents = {
      tos: { version: '2026-10-01.1', text: 'I agree to the Frameleaf Terms of Use.' },
      privacy: { version: '2026-10-01.2', text: 'I have read the Frameleaf privacy notice.' },
    };
    const linkedStatus = {
      state: 'linked',
      configured: true,
      pending: null,
      account: { id: 'account-1', label: 'Ada' },
    };
    const answer = (outcome: string, extra: object = {}) => ({
      outcome,
      challenge: null,
      refusal: null,
      message: null,
      attemptsLeft: null,
      retryAfterSeconds: null,
      status: { state: 'unlinked', configured: true, pending: null },
      ...extra,
    });

    it('fills the name and email from the admin, sends them with the password, and links after the emailed code', async () => {
      cloud({ state: 'unlinked' });
      sdkMock.getCloudAccountLinkConsents.mockResolvedValue(consents as never);
      sdkMock.linkCloudWithAccount.mockResolvedValue(
        answer('code-needed', {
          challenge: { challengeId: 'challenge-1', kind: 'email-code', expiresAt: '2026-10-31T12:10:00.000Z' },
        }) as never,
      );
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      expect(await screen.findByRole('heading', { name: 'Add a Frameleaf account' })).toBeInTheDocument();
      expect(screen.getByText('Account · 2 of 5')).toBeInTheDocument();
      expect(screen.queryByText('Required')).toBeNull();
      expect(screen.getByLabelText('Name')).toHaveValue('Ada');
      expect(screen.getByLabelText('Email')).toHaveValue('ada@example.com');
      expect(screen.getByRole('link', { name: 'Terms of Use' })).toHaveAttribute('href', 'https://frameleaf.app/legal');
      // FC-222: the statements Frameleaf Cloud records as shown
      expect(await screen.findByText('I agree to the Frameleaf Terms of Use.')).toBeInTheDocument();
      expect(screen.getByText('I have read the Frameleaf privacy notice.')).toBeInTheDocument();
      // "Skip for now" sits where Continue does
      expect(screen.getByRole('button', { name: /Skip for now/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Continue/ })).toBeNull();

      const create = screen.getByRole('button', { name: 'Create account and link' });
      await fireEvent.input(screen.getByLabelText('Frameleaf password'), { target: { value: 'sevench' } });
      await fireEvent.click(create);
      expect(await screen.findByText('Use at least 8 characters.')).toBeInTheDocument();
      expect(sdkMock.linkCloudWithAccount).not.toHaveBeenCalled();

      await fireEvent.input(screen.getByLabelText('Frameleaf password'), { target: { value: 'a long passphrase' } });
      await fireEvent.click(create);
      await waitFor(() =>
        expect(sdkMock.linkCloudWithAccount).toHaveBeenCalledWith({
          cloudAccountLinkDto: {
            mode: 'create',
            email: 'ada@example.com',
            password: 'a long passphrase',
            name: 'Ada',
            consent: { tos: '2026-10-01.1', privacy: '2026-10-01.2' },
          },
        }),
      );
      // no approval code: the emailed code links it
      expect(sdkMock.startCloudLink).not.toHaveBeenCalled();
      expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
      expect(screen.getByText(/Enter the 6-digit code Frameleaf sent to ada@example.com/)).toBeInTheDocument();
      expect(localStorage.getItem('frameleaf:setup:v1')).not.toContain('a long passphrase');

      sdkMock.verifyCloudAccountLink.mockResolvedValueOnce(
        answer('refused', { refusal: 'code-invalid', attemptsLeft: 4 }) as never,
      );
      await fireEvent.input(screen.getByLabelText('Code'), { target: { value: '000000' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Verify and link' }));
      expect(await screen.findByText("That code isn't right. 4 tries left.")).toBeInTheDocument();

      // a wait keeps the code step open: the same code can be tried again
      sdkMock.verifyCloudAccountLink.mockResolvedValueOnce(
        answer('refused', { refusal: 'rate-limited', retryAfterSeconds: 120 }) as never,
      );
      await fireEvent.click(screen.getByRole('button', { name: 'Verify and link' }));
      expect(await screen.findByText('Too many attempts. Try again in 2 minutes.')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Check your email' })).toBeInTheDocument();

      sdkMock.verifyCloudAccountLink.mockImplementationOnce(() => {
        sdkMock.getCloudStatus.mockResolvedValue(linkedStatus as never);
        return Promise.resolve(answer('linked', { status: linkedStatus }) as never);
      });
      await fireEvent.input(screen.getByLabelText('Code'), { target: { value: '123456' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Verify and link' }));
      await waitFor(() =>
        expect(sdkMock.verifyCloudAccountLink).toHaveBeenLastCalledWith({
          cloudAccountLinkVerifyDto: { challengeId: 'challenge-1', code: '123456' },
        }),
      );
      expect(await screen.findByRole('heading', { name: 'Your Frameleaf account' })).toBeInTheDocument();
    });

    it('signs in to an existing account and says plainly why it did not link', async () => {
      await cloudNow({ state: 'unlinked' });
      sdkMock.getCloudAccountLinkConsents.mockResolvedValue(consents as never);
      sdkMock.linkCloudWithAccount.mockResolvedValue(answer('refused', { refusal: 'invalid-credentials' }) as never);
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      await fireEvent.click(await screen.findByRole('button', { name: 'I already have a Frameleaf account' }));
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'x' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in and link' }));
      await waitFor(() =>
        expect(sdkMock.linkCloudWithAccount).toHaveBeenCalledWith({
          cloudAccountLinkDto: { mode: 'sign-in', email: 'ada@example.com', password: 'x' },
        }),
      );
      expect(await screen.findByText(/That email and password don't match a Frameleaf account/)).toBeInTheDocument();
      // the password is cleared after it was sent
      expect(screen.getByLabelText('Password')).toHaveValue('');
    });

    it('says a breached password under the password field', async () => {
      await cloudNow({ state: 'unlinked' });
      sdkMock.getCloudAccountLinkConsents.mockResolvedValue(consents as never);
      sdkMock.linkCloudWithAccount.mockResolvedValueOnce(answer('refused', { refusal: 'password-breached' }) as never);
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      await fireEvent.input(await screen.findByLabelText('Frameleaf password'), {
        target: { value: 'a long passphrase' },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Create account and link' }));
      const error = await screen.findByText(/This password has appeared in a data breach/);
      expect(error.closest('p')).toHaveAttribute('id', 'frs-fl-password-error');
      expect(screen.getByLabelText('Frameleaf password')).toHaveAttribute('aria-invalid', 'true');
    });

    it('offers, never assumes, linking in the region the account keeps its data in (FC-18)', async () => {
      await cloudNow({ state: 'unlinked' });
      sdkMock.getCloudAccountLinkConsents.mockResolvedValue(consents as never);
      sdkMock.linkCloudWithAccount.mockResolvedValueOnce(
        answer('refused', { refusal: 'region-mismatch', accountRegion: 'eu' }) as never,
      );
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      await fireEvent.click(await screen.findByRole('button', { name: 'I already have a Frameleaf account' }));
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'x' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in and link' }));
      // a choice, not a failure: it reads as information
      expect((await screen.findByText(/This account keeps its data in the EU/)).closest('p')).toHaveClass('auth-info');
      expect(sdkMock.linkCloudWithAccount).toHaveBeenCalledTimes(1);

      await fireEvent.click(screen.getByRole('button', { name: 'Link in the EU' }));
      expect(screen.getByText(/cloud data will live in the EU/)).toBeInTheDocument();
      sdkMock.linkCloudWithAccount.mockResolvedValueOnce(answer('refused', { refusal: 'rate-limited' }) as never);
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'x' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in and link' }));
      await waitFor(() =>
        expect(sdkMock.linkCloudWithAccount).toHaveBeenLastCalledWith({
          cloudAccountLinkDto: { mode: 'sign-in', email: 'ada@example.com', password: 'x', dataRegion: 'eu' },
        }),
      );
    });

    it('switches to signing in to an existing account', async () => {
      cloud({ state: 'unlinked' });
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      await fireEvent.click(await screen.findByRole('button', { name: 'I already have a Frameleaf account' }));
      expect(screen.queryByLabelText('Name')).toBeNull();
      expect(screen.getByLabelText('Email')).toHaveValue('ada@example.com');
      expect(screen.getByRole('button', { name: 'Sign in and link' })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Create a new account instead' }));
      expect(screen.getByRole('button', { name: 'Create account and link' })).toBeInTheDocument();
    });

    it('can be skipped, and moves on to the household step', async () => {
      cloud({ state: 'unlinked' });
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      await fireEvent.click(await screen.findByRole('button', { name: /Skip for now/ }));
      expect(await screen.findByRole('heading', { name: 'Your household' })).toBeInTheDocument();
      expect(sdkMock.linkCloudWithAccount).not.toHaveBeenCalled();
    });

    it('says when Frameleaf Cloud is not set up here, and can still be skipped', async () => {
      cloud({ state: 'not-configured', configured: false });
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      expect(await screen.findByText("Frameleaf Cloud isn't reachable yet")).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Skip for now/ })).toBeInTheDocument();
    });

    it('records the linked-server tour as covered by setup when the link lands (FL-196)', async () => {
      cloud({ state: 'linked', account: { id: 'account-1', label: 'ada@example.com' } });
      sdkMock.markCloudTourSeen.mockResolvedValue({} as never);
      render(FirstRunSetup, { initial: accountStep(), authenticated: true });
      await waitFor(() =>
        expect(sdkMock.markCloudTourSeen).toHaveBeenCalledWith({ cloudTourSeenDto: { ending: 'setup' } }),
      );
      expect(await screen.findByRole('heading', { name: 'Your Frameleaf account' })).toBeInTheDocument();
      expect(
        screen.getByText(/Sign in here with your admin password\. To offer Sign in with Frameleaf at home too/),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Continue/ })).toBeInTheDocument();
    });
  });

  it('offers a way out to a signed-in admin, but not at the sign-in gate', () => {
    const state = createSetup('existing');
    const { unmount } = render(FirstRunSetup, { initial: { ...state, step: 2, reached: 2 }, authenticated: true });
    expect(screen.getByRole('link', { name: 'Sign out' })).toHaveAttribute('href', '/auth/logout');
    unmount();
    render(FirstRunSetup, { initial: state, authenticated: false });
    expect(screen.queryByRole('link', { name: 'Sign out' })).toBeNull();
  });

  describe('Frameleaf Desktop step (FL-2378)', () => {
    const at = (flow: 'new' | 'existing', id: string) => flowSteps(flow).findIndex((entry) => entry.id === id);
    const onStep = (flow: 'new' | 'existing', id: string, choices: object = {}) => {
      const state = createSetup(flow);
      const step = at(flow, id);
      return {
        ...state,
        step,
        reached: step,
        choices: { ...state.choices, accountCreated: true, signedIn: true, ...choices },
      };
    };
    const studio = {
      id: 'desktop-1',
      name: 'Studio Mac',
      platform: 'macos',
      ready: false,
      lastSeenAt: new Date().toISOString(),
      hardwareProfile: { gpus: [{ name: 'Apple M3 Max' }] },
    };

    beforeEach(() => {
      sdkMock.getHardwareCheck.mockReturnValue(new Promise(() => {}) as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
    });

    it('comes before Processing, compares the scan, and waits for a Desktop to sign in', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [] } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop'), authenticated: true });
      expect(screen.getByRole('heading', { level: 1, name: 'Add your computer before the first scan' })).toBeVisible();
      const compare = screen.getByRole('group', { name: 'The first scan of every 10,000 photos' });
      expect(within(compare).getByText('This server alone')).toBeInTheDocument();
      expect(within(compare).getByText('With Frameleaf Desktop')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Download for Mac' })).toHaveAttribute(
        'href',
        'https://frameleaf.app/desktop',
      );
      expect(screen.getByText(location.origin)).toBeInTheDocument();
      expect(screen.getByText('Waiting for Frameleaf Desktop to sign in…')).toBeInTheDocument();
      // the way on without Desktop is a second, explicit choice, not the primary button
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      expect(screen.queryByRole('radiogroup')).toBeNull();
      await waitFor(() => expect(sdkMock.getWorkerInventory).toHaveBeenCalled());
    });

    it('moves on by itself when a Desktop signs in, and Processing then offers "Your computer"', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [studio] } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop'), authenticated: true });
      // no Continue: the waiting page goes to Processing as soon as the Desktop is seen
      const computer = await screen.findByRole('radio', { name: /Your computer/ });
      expect(computer).toBeChecked();
      expect(screen.getByText('GPU ready on Studio Mac')).toBeInTheDocument();
      expect(screen.getByText("Studio Mac's GPU does the work. Nothing leaves your network.")).toBeInTheDocument();
      await waitFor(() =>
        expect(sdkMock.updateFrameleafSetup).toHaveBeenLastCalledWith(
          expect.objectContaining({
            frameleafSetupUpdateDto: expect.objectContaining({
              progress: expect.objectContaining({
                choices: expect.objectContaining({ desktop: 'connected', processing: 'desktop' }),
              }),
            }),
          }),
        ),
      );
    });

    const connected = { desktop: 'connected', processing: 'desktop' } as const;

    it('going back shows the computer that signed in, without moving on again', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [studio] } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop', connected), authenticated: true });
      expect(await screen.findByText('Studio Mac is signed in')).toBeInTheDocument();
      expect(screen.getByText('Apple M3 Max · ready to scan your library')).toBeInTheDocument();
      expect(screen.queryByText('Waiting for Frameleaf Desktop to sign in…')).toBeNull();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
    });

    it('FL-2380: shows server processor/memory, uses measured rates, and labels rough guides', async () => {
      sdkMock.getHardwareCheck.mockResolvedValue({
        server: {
          reachable: true,
          vendor: null,
          model: null,
          vramGb: null,
          integrated: null,
          driver: null,
          backend: 'CPU',
          test: null,
          gpu: { present: false, visible: false, usable: false },
          cpuModel: 'Intel Celeron J4125',
          memoryGb: 8,
        },
        ml: {
          reachable: true,
          vendor: null,
          model: null,
          vramGb: null,
          integrated: null,
          driver: null,
          backend: 'CPU',
          test: { kind: 'embedding', ok: true, gpu: false, value: 900, error: null },
          gpu: { present: false, visible: false, usable: false },
        },
        benchmark: null,
      } as never);
      sdkMock.getWorkerInventory.mockResolvedValue({
        desktopHelpers: [{ ...studio, perHour: 18_000 }],
      } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop', connected), authenticated: true });
      expect(await screen.findByText('Intel Celeron J4125 · 8 GB · No GPU')).toBeInTheDocument();
      expect(screen.getByText('Studio Mac · Apple M3 Max')).toBeInTheDocument();
      // Both sides are measured: no rough-guide label
      expect(screen.queryByText('Rough guide')).toBeNull();
    });

    it('does not claim a GPU the Desktop has not reported', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({
        desktopHelpers: [{ ...studio, hardwareProfile: null }],
      } as never);
      render(FirstRunSetup, { initial: onStep('new', 'processing', connected), authenticated: true });
      expect(await screen.findByText('Studio Mac is signed in')).toBeInTheDocument();
      expect(screen.queryByText('GPU ready on Studio Mac')).toBeNull();
    });

    it('ignores an older answer that arrives after a newer one', async () => {
      // a connected setup on this step checks twice at once: on load and when the step shows
      let answerOlder!: (value: never) => void;
      sdkMock.getWorkerInventory
        .mockReturnValueOnce(new Promise((resolve) => (answerOlder = resolve)) as never)
        .mockResolvedValue({ desktopHelpers: [studio] } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop', connected), authenticated: true });
      expect(await screen.findByText('Studio Mac is signed in')).toBeInTheDocument();
      answerOlder({ desktopHelpers: [] } as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByText('Studio Mac is signed in')).toBeInTheDocument();
      expect(screen.queryByText('Waiting for Frameleaf Desktop to sign in…')).toBeNull();
    });

    it('"Use another computer" passes the connected one over and waits again', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [studio] } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop', connected), authenticated: true });
      await fireEvent.click(await screen.findByRole('button', { name: 'Use another computer' }));
      expect(screen.getByText('Waiting for Frameleaf Desktop to sign in…')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Continue without Desktop' })).toBeInTheDocument();
    });

    it('going on without Desktop holds the scan by default, or scans on this server', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [] } as never);
      render(FirstRunSetup, { initial: onStep('new', 'desktop'), authenticated: true });
      await fireEvent.click(screen.getByRole('button', { name: 'Continue without Desktop' }));
      const hold = screen.getByRole('radio', { name: /Hold the scan until Desktop signs in/ });
      expect(hold).toBeChecked();
      // still waiting: a Desktop that signs in now is taken
      expect(screen.getByText('Waiting for Frameleaf Desktop to sign in…')).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(
        await screen.findByText(
          'The first scan waits for Frameleaf Desktop to sign in. Photos you add show up right away.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole('radio', { name: /Your computer/ })).toBeNull();
      await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await fireEvent.click(await screen.findByRole('radio', { name: /Scan on this server anyway/ }));
      await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      await screen.findByRole('radio', { name: /Local only/ });
      expect(screen.queryByText(/The first scan waits/)).toBeNull();
    });

    it('says on Ready that a held scan starts when Desktop signs in', async () => {
      render(FirstRunSetup, { initial: onStep('new', 'ready', { desktop: 'hold' }), authenticated: true });
      expect(await screen.findByText('Starts when Frameleaf Desktop signs in')).toBeInTheDocument();
      expect(screen.getByText(/waits for Frameleaf Desktop/)).toBeInTheDocument();
    });

    it('waits again when the Desktop a saved setup named is gone', async () => {
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [] } as never);
      render(FirstRunSetup, {
        initial: onStep('existing', 'processing', { desktop: 'connected', processing: 'desktop' }),
        authenticated: true,
      });
      await waitFor(() => expect(screen.queryByRole('radio', { name: /Your computer/ })).toBeNull());
      expect(screen.getByRole('radio', { name: /On this server/ })).toBeChecked();
    });
  });

  describe('admin second sign-in step (FL-2381)', () => {
    const accountStep = (overrides: Record<string, unknown> = {}) => {
      const state = createSetup('new');
      const step = flowSteps('new').findIndex((entry) => entry.id === 'account');
      return { ...state, step, reached: step, choices: { ...state.choices, ...overrides } };
    };

    const fillAdminForm = async () => {
      await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Ada Lovelace' } });
      await fireEvent.input(screen.getByLabelText('Email'), { target: { value: 'ada@example.test' } });
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'Correct-Horse-9' } });
      await fireEvent.input(screen.getByLabelText('Confirm password'), { target: { value: 'Correct-Horse-9' } });
    };

    it('preselects authenticator app and disables passkey when WebAuthn is unavailable', async () => {
      vi.stubGlobal('PublicKeyCredential', undefined);
      try {
        render(FirstRunSetup, { initial: accountStep(), authenticated: false });
        await waitFor(() => {
          expect(screen.getByRole('radio', { name: /^Passkey/ })).toBeDisabled();
        });
        expect(screen.getByRole('radio', { name: /^Authenticator app/ })).toBeChecked();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('creates and signs in the admin first, then registers a passkey when Passkey is selected', async () => {
      vi.stubGlobal('PublicKeyCredential', class {});
      sdkMock.signUpAdmin.mockResolvedValue({} as never);
      sdkMock.login.mockResolvedValue({ isAdmin: true } as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
      sdkMock.getPasskeyRegistrationOptions.mockResolvedValue({
        passkeysAvailable: true,
        reason: null,
        options: { challenge: 'abc' },
      } as never);
      webAuthnMock.startRegistration.mockResolvedValue({ id: 'cred-1', rawId: 'cred-1', response: {} });
      sdkMock.registerPasskey.mockResolvedValue({ id: 'pk-1', name: 'Chrome on Mac' } as never);
      try {
        render(FirstRunSetup, { initial: accountStep(), authenticated: false });
        expect(screen.getByRole('radio', { name: /^Passkey/ })).toBeChecked();
        await fillAdminForm();
        await fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }));

        await waitFor(() => {
          expect(screen.getByText('Passkey added on this device.')).toBeInTheDocument();
        });
        expect(sdkMock.signUpAdmin).toHaveBeenCalledTimes(1);
        expect(sdkMock.login).toHaveBeenCalledTimes(1);
        expect(sdkMock.getPasskeyRegistrationOptions).toHaveBeenCalledWith({
          passkeyRegistrationOptionsDto: { password: 'Correct-Horse-9' },
        });
        expect(sdkMock.registerPasskey).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem('frameleaf:setup:v1')).not.toContain('Correct-Horse-9');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('creates the admin, sets up an authenticator app via two-factor endpoints, and offers recovery codes', async () => {
      sdkMock.signUpAdmin.mockResolvedValue({} as never);
      sdkMock.login.mockResolvedValue({ isAdmin: true } as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
      sdkMock.setupTwoFactor.mockResolvedValue({
        secret: 'JBSWY3DPEHPK3PXP',
        otpauthUri: 'otpauth://totp/Frameleaf:ada%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Frameleaf',
      } as never);
      sdkMock.enableTwoFactor.mockResolvedValue({
        recoveryCodes: ['AAAA-BBBB', 'CCCC-DDDD'],
      } as never);

      render(FirstRunSetup, { initial: accountStep({ adminSecurity: 'authenticator' }), authenticated: false });
      await fillAdminForm();
      await fireEvent.click(screen.getByRole('button', { name: 'Set up authenticator app' }));

      const codeInput = await screen.findByLabelText('Scan the code, then enter the 6 digits your app shows');
      expect(sdkMock.signUpAdmin).toHaveBeenCalledTimes(1);
      expect(sdkMock.login).toHaveBeenCalledTimes(1);
      expect(sdkMock.setupTwoFactor).toHaveBeenCalledWith({
        twoFactorPasswordDto: { password: 'Correct-Horse-9' },
      });

      await fireEvent.input(codeInput, { target: { value: '123456' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Verify code' }));

      await waitFor(() => {
        expect(screen.getByText('Authenticator app added.')).toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: 'Download recovery codes' })).toBeInTheDocument();
      expect(sdkMock.enableTwoFactor).toHaveBeenCalledWith({ twoFactorCodeDto: { code: '123456' } });
      const saved = localStorage.getItem('frameleaf:setup:v1') ?? '';
      expect(saved).not.toContain('123456');
      expect(saved).not.toContain('JBSWY3DPEHPK3PXP');
      expect(saved).not.toContain('AAAA-BBBB');
    });

    it('advances directly when Not now is chosen', async () => {
      sdkMock.signUpAdmin.mockResolvedValue({} as never);
      sdkMock.login.mockResolvedValue({ isAdmin: true } as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);

      render(FirstRunSetup, { initial: accountStep(), authenticated: false });
      await fireEvent.click(screen.getByRole('radio', { name: /^Not now/ }));
      await fillAdminForm();
      await fireEvent.click(screen.getByRole('button', { name: /Continue/ }));

      await waitFor(() => {
        expect(sdkMock.signUpAdmin).toHaveBeenCalledTimes(1);
        expect(sdkMock.login).toHaveBeenCalledTimes(1);
      });
      expect(sdkMock.getPasskeyRegistrationOptions).not.toHaveBeenCalled();
      expect(sdkMock.setupTwoFactor).not.toHaveBeenCalled();
    });

    it('shows the chosen second sign-in step on the Ready summary', async () => {
      const state = createSetup('new');
      const ready = flowSteps('new').findIndex((entry) => entry.id === 'ready');
      render(FirstRunSetup, {
        initial: {
          ...state,
          step: ready,
          reached: ready,
          choices: { ...state.choices, accountCreated: true, adminSecurity: 'passkey' },
        },
        authenticated: true,
      });
      expect(await screen.findByText('Local admin account · passkey')).toBeInTheDocument();
    });
  });

  describe('Your household step and Ready setup links (FL-2382)', () => {
    const onStep = (flow: 'new' | 'existing', id: string, extra = {}) => {
      const state = createSetup(flow);
      const step = flowSteps(flow).findIndex((entry) => entry.id === id);
      return { ...state, step, reached: step, choices: { ...state.choices, accountCreated: true, ...extra } };
    };

    beforeEach(() => {
      sdkMock.getConfig.mockResolvedValue({
        storageTemplate: { enabled: false, template: '' },
        machineLearning: { clip: { modelName: 'ViT-B-16-SigLIP-384__webli' } },
      } as never);
      sdkMock.getFrameleafSetupStorage.mockResolvedValue({
        path: '/library',
        writable: true,
        freeBytes: 1e12,
        totalBytes: 2e12,
      } as never);
      sdkMock.getHardwareCheck.mockResolvedValue(null as never);
      sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [] } as never);
      sdkMock.searchUsersAdmin.mockResolvedValue([] as never);
      sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
    });

    it('lets the admin skip, add up to 8 people, validate rows, and sends nothing from the step', async () => {
      render(FirstRunSetup, { initial: onStep('new', 'household'), authenticated: true });
      expect(screen.getByRole('heading', { name: 'Your household' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Skip for now/ })).toBeInTheDocument();

      await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Jamie' } });
      expect(screen.getByRole('button', { name: /Continue/ })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
      expect(
        await screen.findByText('Give each person a name and a valid email, or remove the row.'),
      ).toBeInTheDocument();
      expect(sdkMock.createUserAdmin).not.toHaveBeenCalled();

      await fireEvent.input(screen.getByLabelText('Email'), { target: { value: 'jamie@example.test' } });
      await fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
      expect(await screen.findByRole('heading', { name: 'Where your library lives' })).toBeInTheDocument();
      expect(sdkMock.createUserAdmin).not.toHaveBeenCalled();
    });

    it('creates each person on Ready with returnPasswordLink and copies their single-use link', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });
      sdkMock.createUserAdmin.mockResolvedValue({
        id: 'user-jamie',
        name: 'Jamie',
        email: 'jamie@example.test',
        passwordLink: '/auth/choose-password#secret-token',
      } as never);

      render(FirstRunSetup, {
        initial: onStep('new', 'ready', {
          household: [{ name: 'Jamie', email: 'jamie@example.test' }],
        }),
        authenticated: true,
      });

      expect(await screen.findByText('1 person invited')).toBeInTheDocument();
      expect(screen.getByText('Setup links for your household')).toBeInTheDocument();
      await waitFor(() =>
        expect(sdkMock.createUserAdmin).toHaveBeenCalledWith({
          userAdminCreateDto: {
            name: 'Jamie',
            email: 'jamie@example.test',
            password: '',
            returnPasswordLink: true,
          },
        }),
      );

      const copyButton = await screen.findByRole('button', { name: 'Copy setup link' });
      await fireEvent.click(copyButton);
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(`${location.origin}/auth/choose-password#secret-token`),
      );
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    });

    it('mints a fresh setup link via createUserSetupLinkAdmin when an account already exists on reload', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });
      sdkMock.searchUsersAdmin.mockResolvedValue([
        { id: 'user-jamie', name: 'Jamie', email: 'jamie@example.test' },
      ] as never);
      sdkMock.createUserSetupLinkAdmin.mockResolvedValue({
        link: '/auth/choose-password#fresh-token',
        expiresAt: '2027-01-06T00:00:00.000Z',
      } as never);

      render(FirstRunSetup, {
        initial: onStep('new', 'ready', {
          household: [{ name: 'Jamie', email: 'jamie@example.test' }],
        }),
        authenticated: true,
      });

      const copyButton = await screen.findByRole('button', { name: 'Copy setup link' });
      await fireEvent.click(copyButton);
      await waitFor(() => expect(sdkMock.createUserSetupLinkAdmin).toHaveBeenCalledWith({ id: 'user-jamie' }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(`${location.origin}/auth/choose-password#fresh-token`),
      );
      expect(sdkMock.createUserAdmin).not.toHaveBeenCalled();
    });
  });
});
