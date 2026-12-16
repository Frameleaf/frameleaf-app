import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import '$lib/__mocks__/sdk.mock';
import UtilitiesArea from '$lib/components/frameleaf/settings/UtilitiesArea.svelte';
import en from '../../../../../../i18n/en.json';

const state = vi.hoisted(() => ({
  url: new URL('http://localhost/user-settings?area=utilities'),
  user: { id: 'me', isAdmin: false },
  load: vi.fn(),
  goto: vi.fn(),
}));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({ goto: state.goto }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    get user() {
      return state.user;
    },
    params: {},
  },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: {
    value: { trash: true },
  },
}));
vi.mock('$lib/frameleaf/utilities-load', () => ({ loadUtility: state.load }));

describe('Utilities area', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    state.url = new SvelteURL('http://localhost/user-settings?area=utilities');
    state.user = { id: 'me', isAdmin: false };
    state.load.mockReset().mockReturnValue(new Promise(() => {}));
    state.goto.mockReset();
  });
  it('sends the old Tools directory, or a tool that no longer exists, to Library care (FL-1807)', () => {
    render(UtilitiesArea);
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=care', { replaceState: true });
    expect(state.load).not.toHaveBeenCalled();

    state.goto.mockReset();
    state.url.searchParams.set('section', 'nonsense');
    render(UtilitiesArea);
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=care', { replaceState: true });
  });
  it('leads a tool back to its one home: Library care, or Import for the ways photos come in', async () => {
    state.url.searchParams.set('section', 'large-files');
    const { unmount } = render(UtilitiesArea);
    await userEvent.click(screen.getByRole('button', { name: 'Library care' }));
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=care');
    unmount();

    state.url.searchParams.set('section', 'icloud');
    render(UtilitiesArea);
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=backup');
  });
  it('rejects a direct non-admin health tool selection without loading it', () => {
    state.url.searchParams.set('section', 'corrupt-media');
    render(UtilitiesArea);
    expect(screen.getByRole('alert')).toHaveTextContent('Administrator access');
    expect(state.load).not.toHaveBeenCalled();
  });
  it('shows the selected tool breadcrumb while loading and an actionable failure', async () => {
    state.url.searchParams.set('section', 'duplicates');
    state.load.mockRejectedValue(new Error('offline'));
    render(UtilitiesArea);
    expect(screen.getByRole('button', { name: 'Library care' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('This tool could not be loaded'));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(state.load).toHaveBeenCalledTimes(2));
  });
  it('opens an old Workflows link that names an automation or a search on Automations, in its place (FL-1969)', () => {
    state.url.searchParams.set('section', 'workflows');
    state.url.searchParams.set('workflowId', 'abc');
    const { unmount } = render(UtilitiesArea);
    expect(state.goto).toHaveBeenCalledWith('/automations?automation=abc', { replaceState: true });
    unmount();

    state.goto.mockReset();
    state.url = new SvelteURL(
      'http://localhost/user-settings?area=utilities&section=workflows&workflowQuery=%7B%7D&workflowName=Dogs',
    );
    render(UtilitiesArea);
    expect(state.goto).toHaveBeenCalledWith('/automations?automation=new&workflowQuery=%7B%7D&workflowName=Dogs', {
      replaceState: true,
    });
  });
  it('shows a plain old Workflows link that Workflows are now Automations, with a way there', async () => {
    state.url.searchParams.set('section', 'workflows');
    state.load.mockResolvedValue({ tool: 'workflows' });
    render(UtilitiesArea);
    expect(await screen.findByRole('heading', { name: 'Workflows are now Automations' })).toBeInTheDocument();
    expect(state.goto).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Open Automations' }));
    expect(state.goto).toHaveBeenLastCalledWith('/automations');
  });
  it('does not reload the tool when the photo viewer query changes', async () => {
    state.url.searchParams.set('section', 'duplicates');
    render(UtilitiesArea);
    await waitFor(() => expect(state.load).toHaveBeenCalledTimes(1));
    state.url.searchParams.set('assetId', 'photo');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.load).toHaveBeenCalledTimes(1);
  });
  it('renders a multi-page duplicate review without failing to clone reactive figures', async () => {
    state.url.searchParams.set('section', 'duplicates');
    const groups = Array.from({ length: 200 }, (_, index) => ({
      duplicateId: `dup-${index}`,
      assets: [
        {
          id: `a-${index}`,
          type: 'IMAGE',
          originalFileName: `IMG_${index}.JPG`,
          localDateTime: '2026-09-06T16:24:12.000Z',
          exifInfo: { dateTimeOriginal: '2026-09-06T16:24:12.000Z', fileSizeInByte: 2000 },
        },
        {
          id: `b-${index}`,
          type: 'IMAGE',
          originalFileName: `IMG_${index}_copy.JPG`,
          localDateTime: '2026-09-06T16:24:12.000Z',
          exifInfo: { dateTimeOriginal: '2026-09-06T16:24:12.000Z', fileSizeInByte: 1000 },
        },
      ],
      suggestedKeepAssetIds: [`a-${index}`],
      kind: 'duplicates',
      lookAlike: false,
      editable: true,
      blockedReason: null,
      hiddenMemberCount: 0,
      totalBytes: 3000,
      qualities: [],
      albums: [],
    }));
    state.load.mockResolvedValue({
      tool: 'duplicates',
      groups,
      figures: {
        same: { groups: 250, editable: 250 },
        alike: { groups: 0, editable: 0 },
        bestGroups: 250,
        bestCopies: 250,
        bestBytes: 250_000,
      },
      history: { recent: [], active: [] },
    });
    render(UtilitiesArea);
    expect(await screen.findByTestId('frameleaf-duplicate-review')).toBeInTheDocument();
    expect(screen.getByTestId('frameleaf-duplicate-lane-same')).toHaveTextContent('250');
  });
});
