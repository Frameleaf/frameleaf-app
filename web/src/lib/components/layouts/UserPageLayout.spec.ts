import { fireEvent, render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { get } from 'svelte/store';
import { sidebarCollapsed, sidebarWidth } from '$lib/stores/preferences.store';
import { sidebarStore } from '$lib/stores/sidebar.svelte';
import UserPageLayout from './UserPageLayout.svelte';
import { insidePageMain } from './user-shell.svelte';

vi.mock('$lib/components/shared-components/side-bar/UserSidebar.svelte', async () => ({
  default: (await import('@test-data/components/MockText.svelte')).default,
}));

beforeEach(() => {
  sidebarCollapsed.set(false);
  sidebarWidth.set(300);
  sidebarStore.reset();
});

it.each(['release', 'close'])('ends an active resize on %s', async (change) => {
  const view = render(UserPageLayout, { hideNavbar: true });
  await fireEvent.pointerDown(view.getByRole('separator', { hidden: true }), { pointerId: 1, clientX: 300 });
  expect(sidebarStore.isResizing).toBe(true);
  if (change === 'close') {
    view.unmount();
  } else {
    // Pointer events bubble from the document to the window, where the drag listens.
    await fireEvent.pointerUp(document, { pointerId: 1 });
  }
  expect(sidebarStore.isResizing).toBe(false);
  const width = get(sidebarWidth);
  await fireEvent.pointerMove(document, { pointerId: 1, clientX: 450 });
  expect(get(sidebarWidth)).toBe(width);
});

it('replaces a prior drag and clears its listeners when the layout closes', async () => {
  const view = render(UserPageLayout, { hideNavbar: true });
  const separator = view.getByRole('separator', { hidden: true });
  await fireEvent.pointerDown(separator, { pointerId: 1 });
  await fireEvent.pointerDown(separator, { pointerId: 2 });
  view.unmount();
  expect(sidebarStore.isResizing).toBe(false);
  await fireEvent.pointerMove(document, { clientX: 450 });
  expect(get(sidebarWidth)).toBe(300);
});

describe('one main landmark per page (FL-2258)', () => {
  const routes = import.meta.glob('/src/routes/**/+page.svelte', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const components = import.meta.glob('/src/lib/components/**/*.svelte', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const layout = '/src/lib/components/layouts/UserPageLayout.svelte';

  const nestedMains = Object.entries(routes)
    .filter(([, source]) => source.includes("layouts/UserPageLayout.svelte'"))
    .flatMap(([route, source]) => {
      const imported = [...source.matchAll(/from '\$lib\/components\/([^']+\.svelte)'/g)]
        .map(([, path]) => `/src/lib/components/${path}`)
        .filter((path) => path !== layout);
      return [[route, source], ...imported.map((path) => [path, components[path] ?? ''])]
        .filter(([, text]) => /<main[\s>]/.test(text))
        .map(([file]) => `${route} -> ${file}`);
    });

  it('tells the content inside it that the page already has its main', () => {
    let inside: boolean | undefined;
    render(UserPageLayout, {
      hideNavbar: true,
      children: createRawSnippet(() => {
        inside = insidePageMain();
        return { render: () => '<p>content</p>' };
      }),
    });
    expect(inside).toBe(true);
    expect(document.querySelectorAll('main')).toHaveLength(1);
  });

  it('draws no second <main> inside the layout', () => {
    expect(routes).not.toEqual({});
    expect(nestedMains).toEqual([]);
  });
});
