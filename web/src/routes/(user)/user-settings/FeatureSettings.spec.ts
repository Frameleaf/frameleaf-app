import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRailSections,
  defaultRailCapabilities,
  hiddenRailDestinations,
  SIDEBAR_PLACES,
} from '$lib/frameleaf/navigation';
import en from '../../../../../i18n/en.json';
import FeatureSettings from './FeatureSettings.svelte';

const tools = vi.hoisted(() => ({
  draft: {} as Record<string, unknown>,
  baseline: {} as Record<string, unknown>,
  dirty: false,
  stale: false,
  loading: false,
  saving: false,
  error: null,
  notice: null,
  set: vi.fn(),
  follow: vi.fn(),
  cancel: vi.fn(),
  save: vi.fn(),
  loadLatest: vi.fn(),
}));
const occasions = vi.hoisted(() => ({ getMemoryOccasions: vi.fn(), listPushDevices: vi.fn() }));
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn(), beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/own-preferences-draft', () => ({ createOwnPreferencesDraft: () => tools }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { preferences: {}, user: {} } }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { search: true, map: true, trash: true } },
}));
// FL-522: "Your smart albums" reads the person's albums; none here.
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getMySmartAlbums: vi.fn().mockResolvedValue({ enabled: false, albums: [] }),
  // FL-880: cast until the SDK is regenerated with this endpoint
  getMemoryOccasions: occasions.getMemoryOccasions,
  listPushDevices: occasions.listPushDevices,
}));

const values = (overrides: Record<string, unknown> = {}) => ({
  'folders.enabled': true,
  'folders.sidebarWeb': true,
  'memories.enabled': true,
  'memories.sidebarWeb': false,
  'memories.duration': 5,
  'memories.occasions': true,
  'memories.occasionRegion': 'auto',
  'memories.onThisDayPush': true,
  'memories.pushTime': '09:00',
  'memories.pushTimeZone': '',
  'people.enabled': false,
  'people.sidebarWeb': true,
  'people.minimumFaces': 3,
  'people.includeArchived': false,
  'ratings.enabled': true,
  'sharedLinks.enabled': true,
  'sharedLinks.sidebarWeb': false,
  'tags.enabled': true,
  'tags.sidebarWeb': true,
  'cast.gCastEnabled': false,
  'cast.adminDisabled': false,
  'recentlyAdded.sidebarWeb': false,
  'pets.sidebarWeb': false,
  'bestPhotos.enabled': true,
  'bestPhotos.sidebarWeb': true,
  ...Object.fromEntries(
    [...SIDEBAR_PLACES, 'allAlbums', 'allShared', 'sharedSpaces', 'recentAlbums', 'feed'].map((id) => [
      `sidebar.${id}`,
      !['libraryCare', 'automations'].includes(id),
    ]),
  ),
  'sidebar.recentAlbumsCount': 5,
  'sidebar.albumsCount': 10,
  'sidebar.spacesCount': 5,
  'sidebar.sectionOrder': ['shared', 'explore', 'albums'],
  'topNav.boards': true,
  'topNav.clients': false,
  'topNav.studio': true,
  ...overrides,
});

describe('FeatureSettings: Tools & sidebar (ACCOUNT-P4)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    occasions.getMemoryOccasions.mockResolvedValue({ hasParent: true });
    occasions.listPushDevices.mockResolvedValue({ devices: [{ id: 'phone' }] });
    tools.draft = values();
    tools.baseline = values();
  });

  describe('a photo from this day (FL-2019)', () => {
    const daily = () => screen.getByRole('switch', { name: 'Send me a photo from this day' });

    it('chooses the time, and sends this browser’s time zone with it', async () => {
      render(FeatureSettings);
      await fireEvent.click(screen.getByText('Memories options'));
      expect(daily()).toBeChecked();
      const time = screen.getByLabelText('Time of day for the photo');
      expect(time).toHaveValue('09:00');
      expect(screen.getByText(/uses the server’s time zone until you change the time here/)).toBeInTheDocument();

      await fireEvent.change(time, { target: { value: '07:30' } });
      expect(tools.set).toHaveBeenCalledWith('memories.pushTime', '07:30');
      expect(tools.set).toHaveBeenCalledWith(
        'memories.pushTimeZone',
        new Intl.DateTimeFormat().resolvedOptions().timeZone,
      );

      // a cleared field keeps the time there was
      tools.set.mockClear();
      await fireEvent.change(time, { target: { value: '' } });
      expect(tools.set).not.toHaveBeenCalled();
      await fireEvent.click(daily());
      expect(tools.set).toHaveBeenCalledWith('memories.onThisDayPush', false);
    });

    it('has its options under the whole row, not squeezed in beside the row’s switches', () => {
      render(FeatureSettings);
      const options = screen.getByText('Memories options');
      expect(options.closest('[role="rowheader"]')).toBeNull();
      const cells = within(options.closest<HTMLElement>('[role="row"]')!).getAllByRole('cell');
      expect(cells).toHaveLength(3);
      expect(cells[2]).toContainElement(options);
    });

    it('is held off until a phone or tablet can get notifications', async () => {
      occasions.listPushDevices.mockResolvedValue({ devices: [] });
      render(FeatureSettings);
      await fireEvent.click(screen.getByText('Memories options'));
      expect(await screen.findByText(/^No phone or tablet is set up for notifications yet/)).toBeInTheDocument();
      expect(daily()).not.toBeChecked();
      expect(screen.queryByLabelText('Time of day for the photo')).not.toBeInTheDocument();
    });
  });

  describe("Mother's Day and Father's Day (FL-880)", () => {
    const dates = () => screen.getByRole('combobox', { name: "Use the Mother's Day and Father's Day dates for" });

    it('shows the switch and the dates for the region, and saves another region', async () => {
      render(FeatureSettings);
      await fireEvent.click(screen.getByText('Memories options'));

      expect(screen.getByRole('switch', { name: "Mother's Day and Father's Day" })).toBeChecked();
      expect(
        screen.getByText('A memory of your mother or father on the day, from the people you have added as family.'),
      ).toBeInTheDocument();
      expect(dates()).toHaveValue('us-ca');
      expect(
        screen.getByText("Mother's Day: second Sunday of May. Father's Day: third Sunday of June."),
      ).toBeInTheDocument();
      expect(within(dates()).getAllByRole('option')).toHaveLength(8);

      await fireEvent.change(dates(), { target: { value: 'uk-ie' } });
      expect(tools.set).toHaveBeenCalledWith('memories.occasionRegion', 'uk-ie');
    });

    it('shows the days of a chosen region', async () => {
      tools.draft = values({ 'memories.occasionRegion': 'uk-ie' });
      render(FeatureSettings);
      await fireEvent.click(screen.getByText('Memories options'));

      expect(dates()).toHaveValue('uk-ie');
      expect(
        screen.getByText(
          "Mother's Day: Mothering Sunday, three weeks before Easter Sunday. Father's Day: third Sunday of June.",
        ),
      ).toBeInTheDocument();
    });

    it('hides the dates while the switch is off', async () => {
      tools.draft = values({ 'memories.occasions': false });
      render(FeatureSettings);
      await fireEvent.click(screen.getByText('Memories options'));

      expect(screen.getByRole('switch', { name: "Mother's Day and Father's Day" })).not.toBeChecked();
      expect(screen.queryByRole('combobox', { name: "Use the Mother's Day and Father's Day dates for" })).toBeNull();
    });

    it('holds the switch off with nobody added as a mother or father', async () => {
      occasions.getMemoryOccasions.mockResolvedValue({ hasParent: false });
      render(FeatureSettings);
      await fireEvent.click(screen.getByText('Memories options'));

      expect(
        await screen.findByText("Needs a mother or father. Add one under Family on a person's page."),
      ).toBeVisible();
      const held = screen.getByRole('switch', { name: "Mother's Day and Father's Day" });
      expect(held).toBeDisabled();
      expect(held).not.toBeChecked();
      expect(screen.queryByRole('combobox', { name: "Use the Mother's Day and Father's Day dates for" })).toBeNull();
    });
  });

  it('says back the sidebar the Library shows: the rail itself, with the tools in it and turned on', () => {
    render(FeatureSettings);

    const preview = screen.getByRole('complementary', { name: 'Your sidebar' });
    const items = within(preview)
      .getAllByRole('listitem')
      .map((item) => item.textContent?.trim());
    // People is in the sidebar but turned off, and Pets is out of it, so People & pets is not there
    const rail = buildRailSections(
      {
        ...defaultRailCapabilities(),
        search: true,
        map: true,
        trash: true,
        tags: true,
        folders: true,
      },
      hiddenRailDestinations(undefined),
    )
      .filter(({ destinations }) => destinations.length > 0)
      .flatMap(({ destinations }) => destinations.map((d) => (en as unknown as Record<string, string>)[d.labelKey]));
    // One line stands for the person's pinned albums, recent albums, own albums and shared spaces (FL-1886)
    const own = ['Pinned albums', 'Recent albums', 'Shared spaces', 'Your first 10 albums'];
    expect(items.filter((item) => !own.includes(item!))).toEqual(rail);
    expect(items).toEqual(expect.arrayContaining(own));
    expect(items).not.toContain('People & pets');
    expect(items).not.toContain('Import');
    // The explore group runs in the rail's order, not the switches'
    expect(items.indexOf('Tags')).toBeLessThan(items.indexOf('Folders'));
    expect(within(preview).getByText(`${items.length} items. Library and Settings are always there.`)).toBeVisible();
    // Only Library and Settings are marked as always there
    const row = (name: string) => within(preview).getByText(name, { selector: 'li' });
    expect(row('Library')).toHaveClass('is-fixed');
    expect(row('Settings')).toHaveClass('is-fixed');
    expect(row('Favorites')).not.toHaveClass('is-fixed');
  });

  it('takes a place, Best Photos and the album entries out of the sidebar, and puts the usual sidebar back (FL-1886)', async () => {
    tools.draft = values({
      'sidebar.favorites': false,
      'sidebar.support': false,
      'sidebar.recentAlbums': false,
      'sidebar.allAlbums': false,
      'sidebar.sharedSpaces': false,
      'bestPhotos.enabled': false,
    });
    render(FeatureSettings);

    const preview = screen.getByRole('complementary', { name: 'Your sidebar' });
    const items = within(preview)
      .getAllByRole('listitem')
      .map((item) => item.textContent?.trim());
    for (const gone of [
      'Favorites',
      'Best Photos',
      'Support Frameleaf',
      'Recent albums',
      'All albums',
      'Shared spaces',
    ]) {
      expect(items).not.toContain(gone);
    }
    expect(items).toEqual(expect.arrayContaining(['Library', 'Archive', 'Pinned albums', 'All shared', 'Settings']));
    // Best Photos is off, so its sidebar switch is held; Recent albums reads None
    expect(screen.getByRole('switch', { name: 'Show Best Photos in sidebar' })).toBeDisabled();
    expect(
      within(screen.getByRole('group', { name: 'How many recent albums' })).getByRole('button', { name: 'None' }),
    ).toHaveAttribute('aria-pressed', 'true');

    await fireEvent.click(screen.getByRole('button', { name: 'Back to the usual sidebar' }));
    for (const key of ['sidebar.favorites', 'sidebar.support', 'sidebar.recentAlbums', 'sidebar.allAlbums']) {
      expect(tools.set).toHaveBeenCalledWith(key, true);
    }
    expect(tools.set).toHaveBeenCalledWith('sidebar.recentAlbumsCount', 5);
    // FL-2069: the usual sidebar leaves Library care and Automations in Settings
    expect(tools.set).toHaveBeenCalledWith('sidebar.libraryCare', false);
    expect(tools.set).toHaveBeenCalledWith('sidebar.sectionOrder', ['shared', 'explore', 'albums']);
    // The tools are not part of the usual sidebar's switches
    expect(tools.set).not.toHaveBeenCalledWith('bestPhotos.enabled', expect.anything());
  });

  it('sets how many albums and spaces are listed and the order of the sections (FL-2069)', async () => {
    tools.draft = values({ 'sidebar.sharedSpaces': false, 'sidebar.albumsCount': -1 });
    render(FeatureSettings);
    const preview = screen.getByRole('complementary', { name: 'Your sidebar' });
    expect(within(preview).getByText('Every one of your albums')).toBeInTheDocument();
    const group = (name: string) => within(screen.getByRole('group', { name }));
    expect(group('How many of your albums').getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await fireEvent.click(group('How many of your albums').getByRole('button', { name: '25' }));
    expect(tools.set).toHaveBeenCalledWith('sidebar.albumsCount', 25);
    await fireEvent.click(group('How many shared spaces').getByRole('button', { name: 'All' }));
    expect(tools.set).toHaveBeenCalledWith('sidebar.sharedSpaces', true);
    expect(tools.set).toHaveBeenCalledWith('sidebar.spacesCount', -1);
    await fireEvent.click(group('How many recent albums').getByRole('button', { name: 'None' }));
    expect(tools.set).toHaveBeenCalledWith('sidebar.recentAlbums', false);

    expect(screen.getByRole('button', { name: 'Move Shared up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Albums down' })).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Move Albums up' }));
    expect(tools.set).toHaveBeenCalledWith('sidebar.sectionOrder', ['shared', 'albums', 'explore']);
  });

  it('keeps People & pets in the sidebar, as added, while Pets alone is in it', () => {
    tools.draft = values({ 'pets.sidebarWeb': true });
    render(FeatureSettings);

    const preview = screen.getByRole('complementary', { name: 'Your sidebar' });
    expect(within(preview).getByText('People & pets', { selector: 'li' })).toBeVisible();
  });

  it('puts the Memories options under the Memories row while it is on, and none for People while it is off', async () => {
    render(FeatureSettings);

    expect(screen.getByText('Memories options')).toBeInTheDocument();
    expect(screen.queryByText('People options')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: '8 seconds' }));
    expect(tools.set).toHaveBeenCalledWith('memories.duration', 8);
  });

  it('offers to include archived photos in People, off unless chosen (FL-795)', async () => {
    tools.draft = values({ 'people.enabled': true });
    render(FeatureSettings);

    await fireEvent.click(screen.getByText('People options'));
    const archived = screen.getByRole('switch', { name: 'Include archived photos' });
    expect(archived).not.toBeChecked();
    expect(screen.getByText('Show archived photos on person pages and count them in People.')).toBeInTheDocument();
    await fireEvent.click(archived);
    expect(tools.set).toHaveBeenCalledWith('people.includeArchived', true);
  });

  it('offers Top bar switches for Boards, Clients (off by default) and Studio', async () => {
    render(FeatureSettings);

    const topNav = screen.getByRole('region', { name: 'Top bar' });
    const boards = within(topNav).getByRole('switch', { name: 'Show Boards in top bar' });
    const clients = within(topNav).getByRole('switch', { name: 'Show Clients in top bar' });
    const studio = within(topNav).getByRole('switch', { name: 'Show Studio in top bar' });

    expect(boards).toBeChecked();
    expect(clients).not.toBeChecked();
    expect(studio).toBeChecked();

    await fireEvent.click(boards);
    expect(tools.set).toHaveBeenCalledWith('topNav.boards', false);
    await fireEvent.click(clients);
    expect(tools.set).toHaveBeenCalledWith('topNav.clients', true);
    await fireEvent.click(studio);
    expect(tools.set).toHaveBeenCalledWith('topNav.studio', false);
  });
});
