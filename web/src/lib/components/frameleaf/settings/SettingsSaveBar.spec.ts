import type { AdminConfigDto } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { beforeNavigate, goto } from '$app/navigation';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import SettingsSaveBar from './SettingsSaveBar.svelte';
import { askedForAll, ownPreferencesPending } from './own-preferences-pending.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/frameleaf/system-config-draft.svelte')>()),
  getSystemConfigDraft: () => undefined,
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

it('opens the review when a page asks for it, and not again when the bar is drawn anew', async () => {
  const config = () => ({ trash: { days: 30 } }) as unknown as AdminConfigDto;
  const store = new SystemConfigDraftStore(
    { config: config(), revision: 'r1' },
    { defaults: config(), load: vi.fn(), save: vi.fn() },
  );
  store.draft.trash.days = 60;
  const props = { store, sections: [], areaTitles: {} };
  const reviews = () => document.querySelectorAll('dialog[open]').length;

  const first = render(SettingsSaveBar, props);
  await tick();
  expect(reviews()).toBe(0);
  store.requestReview();
  await vi.waitFor(() => expect(reviews()).toBe(1));

  first.unmount();
  render(SettingsSaveBar, props);
  await tick();
  expect(reviews()).toBe(0);
  store.requestReview();
  await vi.waitFor(() => expect(reviews()).toBe(1));
});

it('asks one question for the server settings and the page on screen, and only leaving answers for both', async () => {
  const config = () => ({ trash: { days: 30 } }) as unknown as AdminConfigDto;
  const store = new SystemConfigDraftStore(
    { config: config(), revision: 'r1' },
    { defaults: config(), load: vi.fn(), save: vi.fn() },
  );
  store.draft.trash.days = 60;
  const release = ownPreferencesPending.hold();
  const passes = askedForAll();
  const move = { from: { url: new URL('http://localhost/user-settings') }, to: { url: new URL('http://localhost/x') } };
  render(SettingsSaveBar, { store, sections: [], areaTitles: {} });
  const cancel = vi.fn();
  vi.mocked(beforeNavigate).mock.calls.at(-1)![0]({ ...move, cancel, type: 'link' } as never);
  await tick();
  expect(cancel).toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('frameleaf_account_prefs_own_leave_notice');
  expect(passes(move)).toBe(false);

  let during = false;
  vi.mocked(goto).mockImplementation(() => {
    during = passes(move);
    return Promise.resolve();
  });
  await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_settings_draft_discard_leave' }));
  expect(during).toBe(true);
  await vi.waitFor(() => expect(passes(move)).toBe(false));
  release();
});
