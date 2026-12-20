import * as testingLibrary from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SidebarPanel from '$lib/components/sidebar/Sidebar.svelte';
import { sidebarStore as sidebarState } from '$lib/stores/sidebar.svelte';

const { render, screen } = testingLibrary;
function buildSidebarStubs() {
  const mediaQueryManager = { isFullSidebar: false };
  const sidebarStore = { isOpen: false, reset: vi.fn() };
  return { mediaQueryManager, sidebarStore };
}
const hoistedStubs = vi.hoisted(buildSidebarStubs);
vi.mock('$lib/stores/media-query-manager.svelte', () => ({ mediaQueryManager: hoistedStubs.mediaQueryManager }));
vi.mock('$lib/stores/sidebar.svelte', () => ({ sidebarStore: hoistedStubs.sidebarStore }));

const configureSidebarState = (fullSidebar: boolean, open: boolean) => {
  hoistedStubs.mediaQueryManager.isFullSidebar = fullSidebar;
  sidebarState.isOpen = open;
};

const resetSidebarMocks = () => {
  vi.resetAllMocks();
  configureSidebarState(false, false);
};

const INERT_MATRIX = [
  { fullSidebar: false, open: false, inert: true },
  { fullSidebar: false, open: true, inert: false },
  { fullSidebar: true, open: false, inert: false },
  { fullSidebar: true, open: true, inert: false },
] as const;

function verifyInertState({ fullSidebar, open, inert }: { fullSidebar: boolean; open: boolean; inert: boolean }) {
  configureSidebarState(fullSidebar, open);
  render(SidebarPanel);
  expect(screen.getByTestId('sidebar-parent').inert).toBe(inert);
}

function verifyExpandedDrawerClasses() {
  configureSidebarState(false, true);
  render(SidebarPanel);
  const drawerRoot = screen.getByTestId('sidebar-parent');
  expect(drawerRoot.classList).toContain('sidebar:w-(--sidebar-width)'); // width driven by the --sidebar-width CSS var
  expect(Array.from(drawerRoot.classList)).toEqual(expect.arrayContaining(['w-[min(100vw,16rem)]', 'shadow-2xl']));
}

function verifyResetOnInitialMount() {
  configureSidebarState(false, true);
  render(SidebarPanel);
  expect(sidebarState.reset).toHaveBeenCalledTimes(1);
}

function viewportAndDrawerSuite() {
  it.each(INERT_MATRIX)('sets inert=$inert when fullSidebar=$fullSidebar and open=$open', verifyInertState);
  it('applies drawer width and elevation classes when expanded on narrow viewports', verifyExpandedDrawerClasses);
  it('resets an initially open narrow-viewport sidebar on mount', verifyResetOnInitialMount);
}

function sidebarSuite() {
  beforeEach(resetSidebarMocks);
  describe('viewport responsiveness and drawer behavior', viewportAndDrawerSuite);
  // Footer placement outside the scrollable sidebar list
  it('keeps a footer outside the list that scrolls, after it', () => {
    const children = createRawSnippet(() => ({ render: () => '<a href="/photos">Library</a>' }));
    const footer = createRawSnippet(() => ({ render: () => '<a href="/user-settings">Settings</a>' }));

    render(SidebarPanel, { children, footer });
    const list = screen.getByTestId('sidebar-parent').querySelector<HTMLElement>('.fl-sidebar-list')!;
    const settings = screen.getByRole('link', { name: 'Settings' });

    expect(list).toContainElement(screen.getByRole('link', { name: 'Library' }));
    expect(list).not.toContainElement(settings);
    expect(list.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
}

describe('Sidebar', sidebarSuite);
