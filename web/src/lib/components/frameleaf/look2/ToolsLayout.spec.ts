import { LookDesign, LookFeature, LookView, type UserPreferencesResponseDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { USUAL_LOOK_LAYOUTS } from '$lib/frameleaf/look-layout';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../i18n/en.json';
import ToolsLayout from './ToolsLayout.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { search: true, map: true, trash: true } },
}));

const saved = () => authManager.preferences.look!.layouts;
const start = (view: LookView, change: Partial<UserPreferencesResponseDto> = {}) => {
  const preferences = preferencesFactory.build();
  authManager.setPreferences({
    ...preferences,
    memories: { ...preferences.memories, enabled: true },
    people: { ...preferences.people, enabled: true },
    ...change,
    look: { design: LookDesign.V2, view, used: [], layouts: USUAL_LOOK_LAYOUTS },
  });
  render(ToolsLayout, { children: createRawSnippet(() => ({ render: () => '<p>switches</p>' })) });
};
const preview = () => within(screen.getByRole('complementary'));

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  authManager.setUser(userAdminFactory.build());
  sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto: { look, ...rest } }) => {
    const { preferences } = authManager;
    return Promise.resolve({
      ...preferences,
      ...rest,
      look: { ...preferences.look, layouts: { ...preferences.look!.layouts, ...look?.layouts } },
    } as UserPreferencesResponseDto);
  });
});
afterEach(() => authManager.reset());

describe('Tools and Sidebar in Frameleaf 2.0 (FL-2481)', () => {
  it('moves a page in the view that is on, and only there', async () => {
    start(LookView.Everyday);
    await fireEvent.change(screen.getByLabelText('Where Documents appears'), { target: { value: 'main' } });
    await waitFor(() => expect(saved().everyday.lists.main.at(-1)).toBe(LookFeature.Documents));
    expect(saved().everyday.lists.explore).not.toContain(LookFeature.Documents);
    expect(saved().advanced).toEqual(USUAL_LOOK_LAYOUTS.advanced);
    // the page just moved is chosen in the preview, ready for the arrows
    await fireEvent.click(preview().getByRole('button', { name: 'Move Documents up' }));
    await waitFor(() => expect(saved().everyday.lists.main.at(-2)).toBe(LookFeature.Documents));
  });

  it('says the top bar is full, for a choice and for a drop', async () => {
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => undefined as never);
    start(LookView.Everyday);
    for (const name of ['Favorites', 'Best Photos', 'Memories', 'Recently Added', 'Places and Map']) {
      await fireEvent.change(screen.getByLabelText(`Where ${name} appears`), { target: { value: 'bar' } });
    }
    await waitFor(() => expect(saved().everyday.lists.bar).toHaveLength(5));
    const full = within(screen.getByLabelText('Where People and Pets appears')).getByRole('option', {
      name: 'Top Bar (Full)',
    });
    expect(full).toBeDisabled();
    vi.useFakeTimers();
    await fireEvent.dragStart(preview().getByRole('button', { name: 'People and Pets' }).closest('li')!);
    vi.runAllTimers();
    vi.useRealTimers();
    await fireEvent.drop(preview().getByRole('list', { name: 'Top Bar' }));
    expect(warning).toHaveBeenCalledWith('The top bar holds 5 pages. Take one out first.');
    expect(saved().everyday.lists.bar).not.toContain(LookFeature.People);
  });

  it('puts the sections in another order by dragging a heading', async () => {
    start(LookView.Advanced);
    const heading = (name: string) =>
      preview().getByText(name, { selector: 'strong' }).closest<HTMLElement>('[draggable]')!;
    vi.useFakeTimers();
    await fireEvent.dragStart(heading('Shared'));
    vi.runAllTimers();
    vi.useRealTimers();
    await fireEvent.dragOver(heading('Albums'));
    await fireEvent.drop(heading('Albums'));
    await waitFor(() => expect(saved().advanced.sectionOrder[0]).toBe('shared'));
  });

  it('copies the arrangement to the other view and goes back to the usual one', async () => {
    start(LookView.Everyday);
    expect(screen.queryByRole('button', { name: 'Back to the usual layout' })).toBeNull();
    await fireEvent.change(screen.getByLabelText('Where Favorites appears'), { target: { value: 'hidden' } });
    await fireEvent.click(await screen.findByRole('button', { name: 'Use this in Advanced too' }));
    await waitFor(() => expect(saved().advanced.lists.hidden).toContain(LookFeature.Favorites));
    expect(await screen.findByRole('button', { name: 'Advanced matches now' })).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Back to the usual layout' }));
    await waitFor(() => expect(saved().everyday).toEqual(USUAL_LOOK_LAYOUTS.everyday));
  });

  it('offers to turn on a feature that is off', async () => {
    start(LookView.Everyday, { tags: { enabled: false, sidebarWeb: false } });
    expect(screen.queryByLabelText('Where Tags appears')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Turn on: Tags' }));
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
      userPreferencesUpdateDto: { tags: { enabled: true } },
    });
    expect(await screen.findByLabelText('Where Tags appears')).toBeInTheDocument();
  });
});
