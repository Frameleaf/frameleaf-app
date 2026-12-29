import { LookDesign, LookView } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AccountSetupTool from '$lib/components/frameleaf/setup/AccountSetupTool.svelte';
import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
import { createSetup, flowSteps, type SetupFlow, type SetupStepId } from '$lib/frameleaf/first-run-setup';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { look } from '$lib/frameleaf/look.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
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
/** Everything a page says, drawn or read out, and everything it can be asked to do. */
const said = (container: HTMLElement) => {
  const texts = new Set<string>();
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent?.replaceAll(/\s+/g, ' ').trim().toLowerCase();
    if (text) {
      texts.add(text);
    }
  }
  for (const node of container.querySelectorAll('[aria-label]')) {
    texts.add(node.getAttribute('aria-label')!.toLowerCase());
  }
  const controls = [...container.querySelectorAll('input, select, textarea, a[href]')].map((node) =>
    [node.tagName, node.id, node.getAttribute('type'), node.getAttribute('href')].join(' '),
  );
  return { texts, controls };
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

  it.each(EVERY_STEP)('says and asks in the %s flow at %s all that the classic look does', async (flow, id) => {
    if (id === 'ready') {
      // the last button says why it waits until the hardware check has answered
      sdkMock.getHardwareCheck.mockRejectedValue(new Error('unavailable'));
    }
    await wear(LookDesign.Classic);
    const before = draw(flow, id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const classic = said(before.container);
    before.unmount();

    await wear(LookDesign.V2);
    const after = draw(flow, id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.container.querySelector('.su2')).not.toBeNull();
    const two = said(after.container);
    const everything = [...two.texts].join('\n').replaceAll(' and ', ' & ');
    const lost = [...classic.texts].filter((text) => !everything.includes(text.replaceAll(' and ', ' & ')));
    // The welcome's one line became a heading and a sentence of its own, and the bars carry no numbers.
    const reworded = [en.frameleaf_setup_tagline_new, en.frameleaf_setup_tagline_existing].join(' ').toLowerCase();
    expect(lost.filter((text) => !/^\d$/.test(text) && !(id === 'welcome' && reworded.includes(text)))).toEqual([]);
    expect(two.controls).toEqual(expect.arrayContaining(classic.controls));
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

  it('lets a folder that could not be written to be checked again', async () => {
    draw('new', 'library');
    const again = await screen.findByRole('button', { name: en.frameleaf_dupes_check_again });
    sdkMock.getFrameleafSetupStorage.mockResolvedValue({
      path: '/library',
      writable: true,
      freeBytes: 65_000_000_000,
      totalBytes: 270_553_174_016,
    } as never);
    await fireEvent.click(again);
    expect(await screen.findByText('Writable, 65 GB free')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.frameleaf_dupes_check_again })).toBeNull();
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
    const everything = [...two.texts].join('\n').replaceAll(' and ', ' & ');
    // the ring drew "0/5" over the same words
    expect(
      [...classic.texts].filter(
        (text) => !everything.includes(text.replaceAll(' and ', ' & ')) && !/^0\/?5?$/.test(text),
      ),
    ).toEqual([]);
    expect(two.controls).toEqual(expect.arrayContaining(classic.controls));
    expect(screen.getByRole('button', { name: en.copy_link })).toBeInTheDocument();
  });
});
