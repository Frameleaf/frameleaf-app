import { LookDesign, LookView } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages, locale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AccountSetupTool from '$lib/components/frameleaf/setup/AccountSetupTool.svelte';
import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
import { findCloudBackup } from '$lib/frameleaf/cloud-backup-discovery';
import { createSetup, flowSteps, type SetupFlow, type SetupStepId } from '$lib/frameleaf/first-run-setup';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { cloudManager } from '$lib/managers/cloud-manager.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
vi.mock('$lib/frameleaf/cloud-backup-discovery', () => ({ findCloudBackup: vi.fn() }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    authenticated: true,
    user: { id: 'user-1', name: 'Jamie', email: 'jamie@example.test', isAdmin: false },
    preferences: {
      emailNotifications: { enabled: true, albumInvite: true, albumUpdate: true },
      memories: { enabled: true },
    },
    load: vi.fn(),
    captureSession: () => () => true,
  },
}));

const wear = (design: LookDesign) => look.set({ design, view: LookView.Everyday });
const draw = (flow: SetupFlow, id: SetupStepId, choices = {}, authenticated = id !== 'admin-sign-in') => {
  const state = createSetup(flow);
  const step = flowSteps(flow).findIndex((entry) => entry.id === id);
  return render(FirstRunSetup, {
    initial: { ...state, step, reached: step, choices: { ...state.choices, accountCreated: true, ...choices } },
    authenticated,
  });
};
/** Capitals and "&" are the look's own (names in 2.0 take capitals). */
const plain = (text: string | null) =>
  (text ?? '').replaceAll(/\s+/g, ' ').trim().toLowerCase().replaceAll(' & ', ' and ');
/** Sentences that name a place, which has another name in 2.0; their own test is below. */
const OTHER_PLACES = new Set(
  [
    en.frameleaf_setup_storage_note,
    en.frameleaf_setup_hardware_unknown,
    en.frameleaf_setup_import_google_where,
    en.frameleaf_setup_import_icloud_where,
    en.frameleaf_setup_frameleaf_account_either,
    en.frameleaf_setup_found_restore_body,
    en.frameleaf_setup_restore_next.replace('{server}', 'Cabin'),
  ].map((text) => plain(text)),
);
const desktop = {
  id: 'desktop-1',
  name: 'Studio Mac',
  platform: 'macos',
  ready: false,
  lastSeenAt: new Date().toISOString(),
  hardwareProfile: { gpus: [{ name: 'Apple M3 Max' }] },
};
/** Everything a page says, drawn or read out, and everything it can be asked to do. */
const said = (container: HTMLElement) => {
  const texts = new Set<string>();
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = plain(walker.currentNode.textContent);
    if (text) {
      texts.add(text);
    }
  }
  for (const node of container.querySelectorAll('[aria-label]')) {
    texts.add(plain(node.getAttribute('aria-label')));
  }
  const controls = [...container.querySelectorAll('input, select, textarea, a[href]')].map((node) =>
    [node.tagName, node.id, node.getAttribute('type'), node.getAttribute('href')].join(' '),
  );
  const buttons = [...container.querySelectorAll('button')].map((node) => {
    // by the name that is read out; 2.0 also says which chapters are done
    const read = node.cloneNode(true) as HTMLElement;
    for (const unread of read.querySelectorAll('[aria-hidden="true"], .su2-said')) {
      unread.remove();
    }
    return plain(node.getAttribute('aria-label') ?? read.textContent);
  });
  return { texts, controls, buttons };
};

const EVERY_STEP = (['new', 'existing'] as const).flatMap((flow) =>
  flowSteps(flow).map(({ id }) => [flow, id] as const),
);

describe('setup in Frameleaf 2.0 (FL-2497)', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    sdkMock.getCloudStatus.mockResolvedValue({ state: 'unlinked' } as never);
    // it outlives a test, and a linked one would be recorded in the next
    await cloudManager.refresh();
    vi.mocked(findCloudBackup).mockResolvedValue(null);
    sdkMock.getWorkerInventory.mockResolvedValue({ desktopHelpers: [] } as never);
    sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
    sdkMock.getFrameleafAccountLink.mockResolvedValue({ linked: false, available: true } as never);
    sdkMock.getHardwareCheck.mockReturnValue(new Promise(() => {}) as never);
    sdkMock.getFrameleafSetupStorage.mockResolvedValue({
      path: '/library',
      writable: false,
      freeBytes: 0,
      totalBytes: 270_553_174_016,
    } as never);
    sdkMock.getFrameleafSetupLibrary.mockResolvedValue({ items: 1200, people: 4, albums: 9, bytes: 5e11 } as never);
    await wear(LookDesign.V2);
    await look2Pages.loadSetup();
  });

  /** One step in both looks: what the classic one says and offers that 2.0 does not. */
  const missingIn2 = async (flow: SetupFlow, id: SetupStepId, choices = {}) => {
    await wear(LookDesign.Classic);
    const before = draw(flow, id, choices);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const classic = said(before.container);
    before.unmount();

    await wear(LookDesign.V2);
    const after = draw(flow, id, choices);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.container.querySelector('.su2')).not.toBeNull();
    const two = said(after.container);
    const everything = [...two.texts].join('\n');
    // The welcome's one line became a heading and a sentence of its own, and the bars carry no numbers.
    const reworded = [en.frameleaf_setup_tagline_new, en.frameleaf_setup_tagline_existing].join(' ').toLowerCase();
    return {
      texts: [...classic.texts].filter(
        (text) =>
          !everything.includes(text) &&
          !/^\d$/.test(text) &&
          !(id === 'welcome' && reworded.includes(text)) &&
          !OTHER_PLACES.has(text),
      ),
      controls: classic.controls.filter((control) => !two.controls.includes(control)),
      buttons: classic.buttons.filter((button) => !two.buttons.includes(button)),
    };
  };
  const nothing = { texts: [], controls: [], buttons: [] };

  it.each(EVERY_STEP)('says and asks in the %s flow at %s all that the classic look does', async (flow, id) => {
    if (id === 'ready') {
      // the last button says why it waits until the hardware check has answered
      sdkMock.getHardwareCheck.mockRejectedValue(new Error('unavailable'));
    }
    expect(await missingIn2(flow, id)).toEqual(nothing);
  });

  const connected = { desktop: 'connected', processing: 'desktop' };
  it.each([
    ['with the account linked', 'new', 'frameleaf-account', { linked: true }],
    ['with a backup found', 'new', 'frameleaf-account', { linked: true }],
    ['with a backup to restore at the end', 'new', 'ready', { linked: true, restore: 'restore' }],
    ['with a Desktop signed in', 'new', 'desktop', connected],
    ['with a Desktop doing the work', 'new', 'processing', connected],
    ['with the scan held for a Desktop', 'new', 'processing', { desktop: 'hold' }],
    ['with the scan held at the end', 'existing', 'ready', { desktop: 'hold' }],
  ] as const)('loses nothing %s', async (state, flow, id, choices) => {
    sdkMock.getHardwareCheck.mockRejectedValue(new Error('unavailable'));
    sdkMock.getWorkerInventory.mockResolvedValue({
      desktopHelpers: state.includes('Desktop') ? [desktop] : [],
    } as never);
    if ('linked' in choices) {
      sdkMock.getCloudStatus.mockResolvedValue({
        state: 'linked',
        configured: true,
        pending: null,
        account: { id: 'account-1', label: 'Avery' },
      } as never);
    }
    if (state.includes('backup')) {
      vi.mocked(findCloudBackup).mockResolvedValue({
        server: 'Cabin',
        date: '2026-10-01T10:00:00.000Z',
        items: 1200,
        bytes: 5e11,
        database: null,
      });
    }
    expect(await missingIn2(flow, id, choices)).toEqual(nothing);
    // the state itself is on the page, or this compared two pages without it
    const proof = {
      'with the account linked': /settings › who can sign in › sign in with frameleaf/i,
      'with a backup found': /comes back from settings › backup › restore/i,
      'with a backup to restore at the end': /takes you to settings › backup › cloud backup/i,
      'with a Desktop signed in': /Studio Mac/,
      'with a Desktop doing the work': /Studio Mac/,
    } as Record<string, RegExp>;
    expect(document.body.textContent).toMatch(proof[state] ?? /Desktop/);
  });

  it('calls places what 2.0 calls them', async () => {
    addMessages('en', en);
    await locale.set('en');
    const library = draw('new', 'library');
    expect(await screen.findByText(/later in Settings › Storage and Trash\.$/)).toBeInTheDocument();
    library.unmount();
    const { container } = draw('new', 'imports');
    expect(screen.getByText('Later, in Settings › Import and Export › Google Photos')).toBeInTheDocument();
    expect(screen.getByText('Later, in Settings › Import and Export › iCloud Photos')).toBeInTheDocument();
    expect(container.querySelectorAll('.su2-import-photo')).toHaveLength(6);
    expect(container.querySelector(':scope .frs-import-target .fl2-logo')).not.toBeNull();
    expect(container.querySelector('img[src*="frameleaf-symbol"]')).toBeNull();
    await locale.set('dev');
  });

  it('works in its classic layout when the 2.0 files do not load', async () => {
    const setup = vi.spyOn(look2Pages, 'setup', 'get').mockReturnValue(undefined);
    const { container } = draw('new', 'library');
    expect(container.querySelector('.frs-rail')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
    setup.mockRestore();
  });

  it('says at the field why an administrator cannot go on, and nothing about whether the account exists', async () => {
    draw('existing', 'admin-sign-in', { accountCreated: false }, false);
    await fireEvent.submit(document.querySelector('.frs-gate form')!);
    await waitFor(() => expect(screen.getByLabelText(en.frameleaf_setup_gate_email)).toHaveFocus());
    expect(screen.getByLabelText(en.frameleaf_setup_gate_email)).toHaveAccessibleDescription(
      en.frameleaf_setup_error_email,
    );
    expect(screen.getByText(en.frameleaf_auth_error_password_required)).toBeInTheDocument();
    expect(sdkMock.login).not.toHaveBeenCalled();
  });

  it('forgets what was missing once it is there, so a refused sign-in is all the page says', async () => {
    sdkMock.login.mockRejectedValue(new Error('Incorrect email or password'));
    draw('existing', 'admin-sign-in', { accountCreated: false }, false);
    const form = document.querySelector('.frs-gate form')!;
    const [email, password] = [screen.getByLabelText(en.frameleaf_setup_gate_email), screen.getByLabelText('Password')];
    await fireEvent.submit(form);
    await waitFor(() => expect(email).toHaveFocus());
    await fireEvent.input(email, { target: { value: 'avery@example.test' } });
    expect(email).not.toHaveAttribute('aria-invalid');
    expect(password).toHaveAccessibleDescription(en.frameleaf_auth_error_password_required);
    await fireEvent.input(password, { target: { value: 'made-up-words' } });
    expect(document.querySelector('.auth-field-problem')).toBeNull();
    await fireEvent.submit(form);
    await waitFor(() => expect(document.querySelectorAll('.auth-error')).toHaveLength(1));
    expect(document.querySelector('.auth-field-problem')).toBeNull();
    await waitFor(() => expect(password).toHaveFocus());
    expect(password).not.toHaveAccessibleDescription();
  });

  it('keeps today what the classic look says until the next try', async () => {
    await wear(LookDesign.Classic);
    draw('existing', 'admin-sign-in', { accountCreated: false }, false);
    await fireEvent.submit(document.querySelector('.frs-gate form')!);
    const line = await waitFor(() => document.querySelector('.frs-gate .auth-error')!);
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'made-up-words' } });
    expect(line).toBeInTheDocument();
  });

  it('puts the focus on the other region when the account keeps its data there', async () => {
    sdkMock.getCloudStatus.mockResolvedValue({ state: 'unlinked', configured: true, pending: null } as never);
    sdkMock.getCloudAccountLinkConsents.mockResolvedValue({
      tos: { version: '1', text: 'Terms' },
      privacy: { version: '1', text: 'Privacy' },
    } as never);
    sdkMock.linkCloudWithAccount.mockResolvedValue({
      outcome: 'refused',
      refusal: 'region-mismatch',
      accountRegion: 'eu',
      status: { state: 'unlinked', configured: true, pending: null },
    } as never);
    const { container } = draw('new', 'frameleaf-account', { adminName: 'Avery', adminEmail: 'avery@example.test' });
    const password = await waitFor(() => container.querySelector<HTMLInputElement>('#frs-fl-password')!);
    await screen.findByText('Terms');
    await fireEvent.submit(password.closest('form')!);
    await waitFor(() => expect(password).toHaveAttribute('aria-invalid', 'true'));
    await fireEvent.input(password, { target: { value: 'four made up words' } });
    expect(password).not.toHaveAttribute('aria-invalid');
    await fireEvent.submit(password.closest('form')!);
    await waitFor(() => expect(container.querySelector('.frs-cloud-region')).toHaveFocus());
  });

  it('lets a folder that could not be written to be checked again', async () => {
    draw('new', 'library');
    const again = await screen.findByRole('button', { name: en.frameleaf_dupes_check_again });
    sdkMock.getFrameleafSetupStorage.mockRejectedValue(new Error('unreachable'));
    await fireEvent.click(again);
    expect(await screen.findByText(en.frameleaf_setup_error_generic)).toBeInTheDocument();
    again.focus();
    sdkMock.getFrameleafSetupStorage.mockResolvedValue({
      path: '/library',
      writable: true,
      freeBytes: 65_000_000_000,
      totalBytes: 270_553_174_016,
    } as never);
    await fireEvent.click(again);
    expect(await screen.findByText('Writable, 65 GB free')).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_setup_error_generic)).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus());
    expect(screen.queryByRole('button', { name: en.frameleaf_dupes_check_again })).toBeNull();
  });

  it('says nothing about the folder on another step when the answer comes late', async () => {
    draw('new', 'library');
    const again = await screen.findByRole('button', { name: en.frameleaf_dupes_check_again });
    let refuse!: (error: Error) => void;
    sdkMock.getFrameleafSetupStorage.mockReturnValue(new Promise((_, reject) => (refuse = reject)) as never);
    await fireEvent.click(again);
    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(document.querySelector('.frs-location')).toBeNull());
    refuse(new Error('unreachable'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(en.frameleaf_setup_error_generic)).toBeNull();
  });

  it('offers the view at the end of setup and in account setup, in 2.0 only', async () => {
    const ready = draw('new', 'ready');
    await fireEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(look.view).toBe(LookView.Advanced);
    expect(screen.getByText(en.frameleaf_setup2_view_advanced)).toBeInTheDocument();
    ready.unmount();
    const tool = render(AccountSetupTool);
    expect(await screen.findByText(en.frameleaf_setup2_view)).toBeInTheDocument();
    tool.unmount();
    await wear(LookDesign.Classic);
    render(AccountSetupTool);
    expect(await screen.findByLabelText('0 of 5 done')).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_setup2_view)).toBeNull();
  });

  it('keeps every part of account setup', async () => {
    await wear(LookDesign.Classic);
    const before = render(AccountSetupTool);
    await screen.findByLabelText('0 of 5 done');
    const classic = said(before.container);
    before.unmount();
    await wear(LookDesign.V2);
    const { container } = render(AccountSetupTool);
    await screen.findByText('0 of 5 done');
    const two = said(container);
    const everything = [...two.texts].join('\n');
    // the ring drew "0/5" over the same words
    expect([...classic.texts].filter((text) => !everything.includes(text) && !/^0\/?5?$/.test(text))).toEqual([]);
    expect(two.controls).toEqual(expect.arrayContaining(classic.controls));
    expect(classic.buttons.filter((button) => !two.buttons.includes(button))).toEqual([]);
    expect(screen.getByRole('button', { name: en.copy_link })).toBeInTheDocument();
  });
});
