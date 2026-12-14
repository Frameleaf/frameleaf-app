import type { AdminConfigDto } from '@frameleaf/sdk';
import { render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import SettingsSaveBar from './SettingsSaveBar.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));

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

it('names the People & sharing page for the link expiry everyone starts with (FL-2124)', async () => {
  const config = () => ({ sharedLinks: { defaultExpiryDays: null } }) as unknown as AdminConfigDto;
  const store = new SystemConfigDraftStore(
    { config: config(), revision: 'r1' },
    { defaults: config(), load: vi.fn(), save: vi.fn() },
  );
  store.draft.sharedLinks!.defaultExpiryDays = 30;
  const sections = [{ key: 'sharing', title: 'People & sharing' }] as never;
  const { baseElement } = render(SettingsSaveBar, { store, sections, areaTitles: { sharing: 'Library' } });
  await tick();
  store.requestReview();
  await vi.waitFor(() => expect(baseElement).toHaveTextContent('Library · People & sharing'));
});
