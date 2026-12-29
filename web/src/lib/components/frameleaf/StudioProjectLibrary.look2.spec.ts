import { StudioProjectAccess, StudioProjectShelf, StudioProjectSort, type StudioProjectDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import StudioProjectLibrary from './StudioProjectLibrary.svelte';

vi.mock('$lib/frameleaf/look.svelte', () => ({ look: { isV2: true, isAdvanced: false } }));
vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  goto: vi.fn().mockResolvedValue(undefined),
}));

const project = (id: string) =>
  ({
    id,
    ownerId: 'me',
    name: `Film ${id}`,
    revision: 1,
    access: StudioProjectAccess.Owner,
    lease: { heldByYou: false, heldByAnother: false, expiresAt: null },
    shelf: StudioProjectShelf.Active,
    createdAt: '2026-09-27T10:00:00.000Z',
    updatedAt: '2026-09-27T10:00:00.000Z',
  }) as StudioProjectDto;

describe('the projects page in Frameleaf 2.0 (FL-2495)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    sdkMock.searchStudioProjects.mockReset();
    sdkMock.searchStudioProjects.mockResolvedValue({ items: ['a', 'b', 'c'].map((id) => project(id)), total: 3 });
  });
  afterEach(() => void vi.unstubAllGlobals());

  it('starts a film on a phone, which has the storyboard', async () => {
    render(StudioProjectLibrary);
    expect(await screen.findByRole('link', { name: 'Film a' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'New project' })).toBeInTheDocument();
    expect(screen.queryByTestId('studio-library-no-editor')).toBeNull();
  });

  it('leads with the last film, and with none of them when they are in order of name', async () => {
    const { container } = render(StudioProjectLibrary);
    await waitFor(() => expect(container.querySelector('.grid')).toHaveClass('has-lead'));
    await fireEvent.click(screen.getByRole('button', { name: 'Sort by: Recently changed' }));
    await fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Name' }));
    await waitFor(() =>
      expect(sdkMock.searchStudioProjects).toHaveBeenLastCalledWith(
        expect.objectContaining({ sort: StudioProjectSort.Name }),
      ),
    );
    await waitFor(() => expect(container.querySelector('.grid')).not.toHaveClass('has-lead'));
  });
});
