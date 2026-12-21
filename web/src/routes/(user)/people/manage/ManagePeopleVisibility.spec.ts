import { render, waitFor } from '@testing-library/svelte';
import userEventLib from '@testing-library/user-event';
import type { ComponentProps as SvelteComponentProps } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { getIntersectionObserverMock as createObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import type ManagePeoplePageComponent from './+page.svelte';
import ManagePeopleWrapper from './ManagePeopleVisibility.test-wrapper.svelte';

// Aliases and route/layout stubs
const userEvent = userEventLib;
const getIntersectionObserverMock = createObserverMock;
async function createNavigationMock() {
  const nav = await vi.importActual<typeof import('$app/navigation')>('$app/navigation');
  return { ...nav, goto: vi.fn() };
}
vi.mock('$app/navigation', createNavigationMock);
vi.mock(import('$lib/managers/feature-flags-manager.svelte'), () => ({
  featureFlagsManager: { init: vi.fn(), loadFeatureFlags: vi.fn(), value: {} } as never,
}));
vi.mock('$lib/components/layouts/UserPageLayout.svelte', () => import('@test-data/mocks/UserPageLayout.mock.svelte'));
type ManagePageData = SvelteComponentProps<typeof ManagePeoplePageComponent>['data'];
type PersonRecord = ReturnType<typeof peopleListItemFactory.build>;
const makePageData = (entries: PersonRecord[], morePages = false): ManagePageData => {
  const hiddenCount = entries.filter((item) => item.isHidden).length;
  const pagePayload = { people: entries, total: entries.length, hidden: hiddenCount, hasNextPage: morePages };
  return { error: undefined, meta: { title: 'Manage people visibility' }, asset: undefined, people: pagePayload };
};
// Session/auth boundary helper for security specs
function triggerSecurityBoundary(boundary: 'restricted' | 'account' | 'logout' | 'dispose', unmountView: () => void) {
  switch (boundary) {
    case 'dispose': {
      unmountView();
      break;
    }
    case 'restricted': {
      eventManager.emit('SessionAccessChanged', { isElevated: false });
      break;
    }
    case 'logout': {
      eventManager.emit('AuthLogout');
      break;
    }
    case 'account': {
      eventManager.emit('AuthUserLoaded', userAdminFactory.build({ id: 'different-account' }));
      break;
    }
  }
}
const getVisibilityToggles = (root: HTMLElement) => Array.from(root.querySelectorAll('button[aria-pressed]'));
async function verifyPreservedTogglesAcrossAppends() {
  const alice = peopleListItemFactory.build({ id: 'a', name: 'Alice', isHidden: false });
  const bruno = peopleListItemFactory.build({ id: 'b', name: 'Bruno', isHidden: false });
  const carmen = peopleListItemFactory.build({ id: 'c', name: 'Carmen', isHidden: true });
  const view = render(ManagePeopleWrapper, { data: makePageData([alice, bruno], true) });
  const actor = userEvent.setup();
  const initialToggles = getVisibilityToggles(view.container);
  expect(initialToggles).toHaveLength(2);
  expect(initialToggles[0].getAttribute('aria-pressed')).toBe('true');
  await actor.click(initialToggles[0]);
  expect(initialToggles[0].getAttribute('aria-pressed')).toBe('false');
  await view.rerender({ data: makePageData([alice, bruno, carmen], false) });
  const updatedToggles = getVisibilityToggles(view.container);
  expect(updatedToggles).toHaveLength(3);
  expect(updatedToggles.map((btn) => btn.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
}
async function verifyAppendedHiddenState() {
  const alice = peopleListItemFactory.build({ id: 'a', name: 'Alice', isHidden: false });
  const bruno = peopleListItemFactory.build({ id: 'b', name: 'Bruno', isHidden: false });
  const carmen = peopleListItemFactory.build({ id: 'c', name: 'Carmen', isHidden: true });
  const view = render(ManagePeopleWrapper, { data: makePageData([alice, bruno], true) });
  await view.rerender({ data: makePageData([alice, bruno, carmen], false) });
  const toggles = getVisibilityToggles(view.container);
  expect(toggles).toHaveLength(3);
  expect(toggles[2].getAttribute('aria-pressed')).toBe('false');
}
function paginationAndToggleSuite() {
  beforeEach(() => vi.stubGlobal('IntersectionObserver', createObserverMock()));
  it('preserves pending visibility toggles across incremental page appends', verifyPreservedTogglesAcrossAppends);
  it('renders appended hidden entries with unpressed state', verifyAppendedHiddenState);
}
describe('ManagePeoplePage pagination and toggle preservation', paginationAndToggleSuite);

describe('ManagePeoplePage save recovery and session safety', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    vi.mocked(goto).mockClear();
    sdkMock.updatePeople.mockReset();
  });

  it('requires confirmation before discarding unsaved visibility changes', async () => {
    const record = peopleListItemFactory.build({ isHidden: false });
    const view = render(ManagePeopleWrapper, { data: makePageData([record]) });
    const actor = userEvent.setup();

    await actor.click(view.container.querySelector('button[aria-pressed]')!);
    await actor.click(view.getByRole('button', { name: 'cancel' }));
    expect(view.getByRole('dialog')).toBeInTheDocument();
    expect(goto).not.toHaveBeenCalled();

    await actor.click(view.getByRole('button', { name: 'frameleaf_settings_draft_keep_editing' }));
    expect(view.container.querySelector('button[aria-pressed]')).toHaveAttribute('aria-pressed', 'false');

    await actor.click(view.getByRole('button', { name: 'cancel' }));
    await actor.click(view.getByRole('button', { name: 'frameleaf_settings_draft_discard' }));
    expect(goto).toHaveBeenCalledWith('/people');
    expect(sdkMock.updatePeople).not.toHaveBeenCalled();
    expect(record.isHidden).toBe(false);
  });

  it('retries only failed updates after a partial save', async () => {
    const first = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const second = peopleListItemFactory.build({ id: 'b', name: '', isHidden: false });
    sdkMock.updatePeople
      .mockResolvedValueOnce([
        { id: first.id, success: true },
        { id: second.id, success: false },
      ])
      .mockResolvedValueOnce([{ id: second.id, success: true }]);

    const view = render(ManagePeopleWrapper, { data: makePageData([first, second]) });
    const actor = userEvent.setup();

    const cards = view.container.querySelectorAll('button[aria-pressed]');
    await actor.click(cards[0]);
    await actor.click(cards[1]);
    await actor.click(view.getByRole('button', { name: 'frameleaf_people_save_changes_count' }));

    await waitFor(() => expect(sdkMock.updatePeople).toHaveBeenCalledOnce());
    expect(goto).not.toHaveBeenCalled();
    expect(first.isHidden).toBe(true);
    expect(second.isHidden).toBe(false);
    expect(view.getByRole('alert')).toBeInTheDocument();

    await actor.click(view.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(sdkMock.updatePeople).toHaveBeenCalledTimes(2));
    expect(sdkMock.updatePeople.mock.calls[1][0]).toEqual({
      peopleUpdateDto: { people: [{ id: second.id, isHidden: true }] },
    });
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/people'));
  });

  it.each(['restricted', 'account', 'logout', 'dispose'] as const)(
    'aborts pending bulk save and blocks navigation when %s occurs',
    async (boundary) => {
      const record = peopleListItemFactory.build({ isHidden: false });
      let resolveSave!: (result: { id: string; success: boolean }[]) => void;
      sdkMock.updatePeople.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
      );

      const view = render(ManagePeopleWrapper, { data: makePageData([record]) });
      const actor = userEvent.setup();

      await actor.click(view.container.querySelector('button[aria-pressed]')!);
      await actor.click(view.getByRole('button', { name: 'frameleaf_people_save_changes_count' }));

      triggerSecurityBoundary(boundary, () => view.unmount());
      resolveSave([{ id: record.id, success: true }]);

      await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(0));
      expect(record.isHidden).toBe(false);
      expect(goto).not.toHaveBeenCalled();
      expect(sdkMock.updatePeople.mock.calls[0][1]?.signal?.aborted).toBe(true);
    },
  );

  it.each(['restricted', 'account', 'logout', 'dispose'] as const)(
    'cancels in-flight page fetch on %s and deduplicates observer triggers',
    async (boundary) => {
      const first = peopleListItemFactory.build({ id: 'a' });
      const second = peopleListItemFactory.build({ id: 'b' });

      let notifyIntersection!: IntersectionObserverCallback;
      let observedTarget!: Element;
      const disconnectSpy = vi.fn();

      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(cb: IntersectionObserverCallback) {
            notifyIntersection = cb;
          }
          observe(target: Element) {
            observedTarget = target;
          }
          disconnect = disconnectSpy;
        },
      );

      let resolvePage!: (value: ManagePageData['people']) => void;
      sdkMock.getAllPeople.mockReset().mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePage = resolve;
        }),
      );

      const view = render(ManagePeopleWrapper, { data: makePageData([first], true) });
      const fireIntersection = () =>
        notifyIntersection(
          [{ target: observedTarget, isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );

      fireIntersection();
      fireIntersection();
      expect(sdkMock.getAllPeople).toHaveBeenCalledTimes(1);

      triggerSecurityBoundary(boundary, () => view.unmount());
      resolvePage(makePageData([second]).people);

      await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(0));
      expect(sdkMock.getAllPeople.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(disconnectSpy).toHaveBeenCalled();
    },
  );

  it('disables controls while saving and retains drafts after elevation', async () => {
    const record = peopleListItemFactory.build({ isHidden: false });
    let resolveSave!: (result: { id: string; success: boolean }[]) => void;
    sdkMock.updatePeople.mockReset().mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );

    const view = render(ManagePeopleWrapper, { data: makePageData([record]) });
    const actor = userEvent.setup();
    const button = view.container.querySelector('button[aria-pressed]')!;

    await actor.click(button);
    eventManager.emit('SessionAccessChanged', { isElevated: true });
    expect(button).toHaveAttribute('aria-pressed', 'false');

    await actor.click(view.getByRole('button', { name: 'frameleaf_people_save_changes_count' }));
    expect(button).toBeDisabled();
    expect(view.getByRole('button', { name: 'reset_people_visibility' })).toBeDisabled();

    resolveSave([]);
    await waitFor(() => expect(button).not.toBeDisabled());
    expect(view.getByRole('alert')).toBeInTheDocument();
    expect(record.isHidden).toBe(false);
  });

  it('recovers from a failed page request without losing drafts or creating duplicates', async () => {
    const first = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const second = peopleListItemFactory.build({ id: 'b', name: '', isHidden: true });

    let notifyIntersection!: IntersectionObserverCallback;
    let observedTarget!: Element;

    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: IntersectionObserverCallback) {
          notifyIntersection = cb;
        }
        observe(target: Element) {
          observedTarget = target;
        }
        disconnect() {}
      },
    );

    sdkMock.getAllPeople
      .mockReset()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(makePageData([first, second]).people);

    const view = render(ManagePeopleWrapper, { data: makePageData([first], true) });
    const actor = userEvent.setup();

    await actor.click(view.container.querySelector('button[aria-pressed]')!);
    notifyIntersection(
      [{ target: observedTarget, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await waitFor(() => expect(view.getByRole('alert')).toBeInTheDocument());
    await actor.click(view.getByRole('button', { name: 'retry' }));

    await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(2));
    const cards = view.container.querySelectorAll('button[aria-pressed]');
    expect(cards[0]).toHaveAttribute('aria-pressed', 'false');
    expect(cards[1]).toHaveAttribute('aria-pressed', 'false');
    expect(first.isHidden).toBe(false);
    expect(sdkMock.getAllPeople.mock.calls.map(([req]) => req?.page)).toEqual([2, 2]);
  });
});

describe('ManagePeoplePage full-library shortcuts and search', () => {
  const buildPagedSlice = (items: PersonRecord[], hasNextPage = false) => ({
    people: items,
    total: 3,
    hidden: 1,
    hasNextPage,
  });

  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    vi.mocked(goto).mockClear();
    sdkMock.getAllPeople.mockReset();
    sdkMock.updatePeople.mockReset();
  });

  it('fetches remaining pages before hiding everyone and omits unchanged entries on save', async () => {
    const alex = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const bruno = peopleListItemFactory.build({ id: 'b', name: 'Bruno', isHidden: false });
    const unnamed = peopleListItemFactory.build({ id: 'c', name: '', isHidden: true });

    sdkMock.getAllPeople
      .mockResolvedValueOnce(buildPagedSlice([bruno], true))
      .mockResolvedValueOnce(buildPagedSlice([unnamed]));
    sdkMock.updatePeople.mockResolvedValueOnce([
      { id: 'a', success: true },
      { id: 'b', success: true },
    ]);

    const view = render(ManagePeopleWrapper, {
      data: { ...makePageData([alex], true), people: buildPagedSlice([alex], true) },
    });
    const actor = userEvent.setup();

    await actor.click(view.getByRole('button', { name: 'frameleaf_people_hide_all' }));

    await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(3));
    expect(sdkMock.getAllPeople.mock.calls.map(([req]) => req?.page)).toEqual([2, 3]);
    for (const card of view.container.querySelectorAll('button[aria-pressed]')) {
      expect(card).toHaveAttribute('aria-pressed', 'false');
    }
    expect(view.container.querySelector('.pm-pending')?.textContent).toBe('frameleaf_people_hidden_draft');

    await actor.click(view.getByRole('button', { name: 'frameleaf_people_save_changes_count' }));
    await waitFor(() => expect(sdkMock.updatePeople).toHaveBeenCalledOnce());
    expect(sdkMock.updatePeople.mock.calls[0][0]).toEqual({
      peopleUpdateDto: {
        people: [
          { id: 'a', isHidden: true },
          { id: 'b', isHidden: true },
        ],
      },
    });
  });

  it('hides unnamed people on later pages while keeping earlier manual drafts', async () => {
    const alex = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const unnamed = peopleListItemFactory.build({ id: 'b', name: '', isHidden: false });
    sdkMock.getAllPeople.mockResolvedValueOnce(buildPagedSlice([unnamed]));

    const view = render(ManagePeopleWrapper, {
      data: { ...makePageData([alex], true), people: buildPagedSlice([alex], true) },
    });
    const actor = userEvent.setup();

    await actor.click(view.container.querySelector('button[aria-pressed]')!);
    await actor.click(view.getByRole('button', { name: 'frameleaf_people_hide_unnamed' }));

    await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(2));
    const cards = view.container.querySelectorAll('button[aria-pressed]');
    expect(cards[0]).toHaveAttribute('aria-pressed', 'false');
    expect(cards[1]).toHaveAttribute('aria-pressed', 'false');
    expect(view.getByRole('button', { name: 'frameleaf_people_save_changes_count' })).not.toBeDisabled();
  });

  it('aborts bulk drafting if a page fails and allows retry', async () => {
    const alex = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const bruno = peopleListItemFactory.build({ id: 'b', name: 'Bruno', isHidden: false });
    sdkMock.getAllPeople.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(buildPagedSlice([bruno]));

    const view = render(ManagePeopleWrapper, {
      data: { ...makePageData([alex], true), people: buildPagedSlice([alex], true) },
    });
    const actor = userEvent.setup();

    await actor.click(view.getByRole('button', { name: 'frameleaf_people_hide_all' }));

    await waitFor(() => expect(view.getByRole('alert')).toBeInTheDocument());
    expect(view.container.querySelector('button[aria-pressed]')).toHaveAttribute('aria-pressed', 'true');
    expect(view.getByRole('button', { name: 'frameleaf_settings_draft_save' })).toBeDisabled();

    await actor.click(view.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(2));

    await actor.click(view.getByRole('button', { name: 'frameleaf_people_hide_all' }));
    await waitFor(() =>
      expect(
        [...view.container.querySelectorAll('button[aria-pressed]')].map((el) => el.getAttribute('aria-pressed')),
      ).toEqual(['false', 'false']),
    );
  });

  it('loads remaining pages when searching by name', async () => {
    const alex = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const zora = peopleListItemFactory.build({ id: 'z', name: 'Zora', isHidden: false });
    sdkMock.getAllPeople.mockResolvedValueOnce(buildPagedSlice([zora]));

    const view = render(ManagePeopleWrapper, {
      data: { ...makePageData([alex], true), people: buildPagedSlice([alex], true) },
    });
    const actor = userEvent.setup();

    await actor.type(view.getByRole('searchbox'), 'zor');

    await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(1));
    expect(view.container.querySelector('button[aria-pressed]')?.textContent).toContain('Zora');
    expect(sdkMock.getAllPeople).toHaveBeenCalledOnce();
  });

  it('announces pending visibility state when toggling a single card', async () => {
    const alex = peopleListItemFactory.build({ id: 'a', name: 'Alex', isHidden: false });
    const view = render(ManagePeopleWrapper, { data: makePageData([alex]) });
    const actor = userEvent.setup();

    await actor.click(view.container.querySelector('button[aria-pressed]')!);
    expect(view.container.querySelector('.pm-pending')?.textContent).toBe('frameleaf_people_will_be_hidden');
  });
});

it('displays the empty state when there are no people to manage', () => {
  vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
  const { getByTestId } = render(ManagePeopleWrapper, { data: makePageData([]) });

  const emptyEl = getByTestId('frameleaf-empty-state');
  expect(emptyEl).toHaveTextContent('frameleaf_people_none_to_manage');
  expect(emptyEl.firstElementChild).toHaveClass('icon', 'framed');
});
