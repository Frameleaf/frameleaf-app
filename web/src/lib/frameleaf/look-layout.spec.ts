import { LookFeature, LookView, LookWorkspace, SidebarSection } from '@frameleaf/sdk';
import { buildPageCommands } from '$lib/frameleaf/command-index';
import {
  barOf,
  dropFeature,
  forView,
  listed,
  LOOK_BAR_MAX,
  LOOK_SPOTS,
  type LookAvailability,
  lookDestinations,
  type LookLayout,
  look2RailSections,
  putFeature,
  spotOf,
  step,
  stepFeature,
  USUAL_LOOK_LAYOUTS,
} from '$lib/frameleaf/look-layout';

const { everyday, advanced } = USUAL_LOOK_LAYOUTS;
const everyFeature = (layout: LookLayout) => LOOK_SPOTS.flatMap(({ id }) => layout.lists[id]).sort();
const all = Object.values(LookFeature).sort();
const available: LookAvailability = {
  search: true,
  map: true,
  trash: true,
  prints: true,
  supporter: false,
  use: { bestPhotos: true, folders: true, memories: true, people: true, sharedLinks: true, tags: true },
};
const pages = lookDestinations(available);

describe('Frameleaf 2.0 layout (FL-2481)', () => {
  it('gives every page one place in both views', () => {
    expect(everyFeature(everyday)).toEqual(all);
    expect(everyFeature(advanced)).toEqual(all);
  });

  it('lets search open every page, since each may be set to Search Only', () => {
    const { use, supporter: _, ...server } = available;
    const commands = (look2: boolean) =>
      buildPageCommands(((key: string) => key) as never, {
        isAdmin: false,
        look2,
        map: server.map,
        capabilities: { ...server, ...use, pets: true, recentlyAdded: true },
      }).map(({ href }) => href?.split('?', 1)[0]);
    expect([...pages.keys()].sort()).toEqual(all);
    for (const { id, href } of pages.values()) {
      expect(commands(true), id).toContain(href.split('?', 1)[0]);
    }
    expect(commands(false)).not.toContain(pages.get(LookFeature.SentOut)!.href);
  });

  it('moves a page, keeps the order and never doubles it', () => {
    const layout = putFeature(everyday, LookFeature.Trash, 'main', LookFeature.Memories);
    expect(layout.lists.main.indexOf(LookFeature.Trash) + 1).toBe(layout.lists.main.indexOf(LookFeature.Memories));
    expect(everyFeature(layout)).toEqual(all);
    expect(step(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b']);
    expect(step(['a', 'b'], 'a', -1)).toEqual(['a', 'b']);
  });

  it('stops the top bar at its limit', () => {
    let layout = everyday;
    for (const id of all) {
      layout = putFeature(layout, id, 'bar');
    }
    expect(layout.lists.bar).toHaveLength(LOOK_BAR_MAX);
    expect(everyFeature(layout)).toEqual(all);
  });

  it('shows a workspace in Everyday once it is used', () => {
    expect(barOf(everyday, pages, [])).toEqual([]);
    expect(barOf(everyday, pages, [LookWorkspace.Studio])).toEqual(['studio']);
    expect(barOf(advanced, pages, [])).toEqual(['boards', 'studio', 'clients']);
  });

  it('leaves out pages that are off, or unavailable, and calls the page Pets with People off', () => {
    const without = lookDestinations({
      ...available,
      prints: false,
      supporter: true,
      use: { ...available.use, memories: false, bestPhotos: false, people: false },
    });
    expect(listed(everyday, without, 'main')).toEqual(['favorites', 'recentlyAdded', 'people', 'places']);
    expect(without.get(LookFeature.People)).toMatchObject({ labelKey: 'frameleaf_pets_title', href: '/pets' });
    expect(['prints', 'support'].some((id) => without.has(id as LookFeature))).toBe(false);
  });

  it('drops a page before or after another, and steps past one that is off', () => {
    expect(dropFeature(advanced, LookFeature.Places, LookFeature.Favorites, 'before').lists.main.slice(0, 2)).toEqual([
      'places',
      'favorites',
    ]);
    const across = dropFeature(advanced, LookFeature.Memories, LookFeature.SharedLinks, 'after');
    expect(across.lists.shared.at(-1)).toBe('memories');
    expect(spotOf(across, LookFeature.Memories)).toBe('shared');
    expect(dropFeature(advanced, LookFeature.Tags, LookFeature.Tags, 'after')).toBe(advanced);
    const without = lookDestinations({ ...available, use: { ...available.use, bestPhotos: false } });
    const { main } = stepFeature(advanced, without, LookFeature.RecentlyAdded, -1).lists;
    expect([main[0], main.at(-1)]).toEqual(['recentlyAdded', 'bestPhotos']);
  });

  it('draws the sections in the order of the account, with Library first and Settings at the foot', () => {
    const layout = {
      ...everyday,
      sectionOrder: [SidebarSection.Explore, SidebarSection.Albums, SidebarSection.Shared],
    };
    const sections = look2RailSections(layout, pages);
    expect(sections.map(({ id }) => id)).toEqual(['library', 'explore', 'albums', 'shared', 'footer']);
    expect(sections[0].destinations[0].id).toBe('library');
    expect(sections.at(-1)!.destinations.map(({ id }) => id)).toEqual(['settings', 'locked', 'archive', 'trash']);
  });

  it('gives Advanced a layout from Everyday without its once-used rule', () => {
    const { lists } = forView(everyday, LookView.Advanced);
    expect(lists.bar).toEqual(['boards', 'studio', 'clients']);
    expect(lists.used).toEqual([]);
    let bar = everyday;
    for (const id of [LookFeature.Tags, LookFeature.Tidy, LookFeature.People, LookFeature.Trash]) {
      bar = putFeature(bar, id, 'bar');
    }
    const full = forView(bar, LookView.Advanced);
    expect(full.lists.hidden).toEqual(['studio', 'clients']);
    expect(everyFeature(full)).toEqual(all);
  });
});
