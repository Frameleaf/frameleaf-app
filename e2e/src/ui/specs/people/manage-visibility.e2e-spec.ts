import type { PeopleListItemDto } from '@frameleaf/sdk';
import { expect, test } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

test('hides the people ticked, says who could not be hidden, and hides them on a second try', async ({
  context,
  page,
}) => {
  // This UI fixture has no authenticated socket session; keep unrelated live events local.
  await context.routeWebSocket('**/socket.io/**', () => {
    // The visibility flow uses the mocked HTTP responses below.
  });
  await setupBaseMockApiRoutes(context, '00000000-0000-4000-8000-000000000001');
  const people: PeopleListItemDto[] = [
    {
      id: '00000000-0000-4000-8000-000000000002',
      name: 'Alex',
      isHidden: false,
      birthDate: null,
      thumbnailPath: '',
      assetCount: 3,
      lastSeenAt: null,
    },
    {
      id: '00000000-0000-4000-8000-000000000003',
      name: '',
      isHidden: false,
      birthDate: null,
      thumbnailPath: '',
      assetCount: 3,
      lastSeenAt: null,
    },
  ];
  const changes: unknown[] = [];
  await context.route('**/api/people/*/thumbnail*', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="teal"/></svg>',
    }),
  );
  await context.route('**/api/people*', async (route, request) => {
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      changes.push(body);
      const results = body.people.map(({ id, isHidden }: { id: string; isHidden: boolean }) => {
        const success = changes.length > 1 || id === people[0].id;
        if (success) {
          people.find((person) => person.id === id)!.isHidden = isHidden;
        }
        return { id, success };
      });
      return route.fulfill({ json: results });
    }
    return route.fulfill({
      json: {
        people,
        total: people.length,
        hidden: people.filter((person) => person.isHidden).length,
        hasNextPage: false,
      },
    });
  });
  await context.route('**/api/albums*', (route) => route.fulfill({ json: [] }));
  await context.route('**/api/notifications*', (route) => route.fulfill({ json: [] }));
  // An elevated status the session privacy guard can verify: a PIN expiry and the server's clock.
  await context.route('**/api/auth/status', (route) =>
    route.fulfill({
      headers: { date: new Date().toUTCString() },
      json: {
        isElevated: true,
        password: true,
        pinCode: true,
        pinExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    }),
  );
  await context.route('**/api/albums/tree', (route) =>
    route.fulfill({ json: { collections: [], albums: [], spaces: [] } }),
  );
  await context.route('**/api/albums/hierarchy*', (route) => route.fulfill({ json: { roots: [] } }));
  await context.route('**/api/jobs/running', (route) =>
    route.fulfill({ json: { operations: [], memoryExports: [], queues: [], canManageQueues: false } }),
  );
  await context.route('**/api/media-operations*', (route) => route.fulfill({ json: { items: [], total: 0 } }));
  await context.route('**/api/people/resets', (route) =>
    route.fulfill({ json: { mergeLimit: 20, merged: [], resets: [] } }),
  );
  await context.route('**/api/people/split-suggestions', (route) => route.fulfill({ json: { suggestions: [] } }));
  await context.route('**/api/people/merge-suggestions', (route) => route.fulfill({ json: { suggestions: [] } }));
  await page.goto('/people/manage');
  const shown = page.getByRole('button', { name: /on the People page$/ });
  await expect(shown).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('sidebar-parent')).toHaveCSS('width', '0px');
  await page.getByRole('checkbox', { name: 'Select everyone in this list' }).check();
  await page.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(page.getByText('1 person could not be hidden.')).toBeVisible();
  expect(people.map(({ isHidden }) => isHidden)).toEqual([true, false]);
  await expect(page.getByRole('button', { name: 'Show Alex on the People page' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await page.getByRole('button', { name: 'Show Unnamed person on the People page' }).click();
  await expect(page.getByRole('button', { name: /^Hidden 2$/ })).toBeVisible();
  expect(changes).toEqual([
    { people: people.map(({ id }) => ({ id, isHidden: true })) },
    { people: [{ id: people[1].id, isHidden: true }] },
  ]);
});

// FL-2385: selecting everyone covers people on every page, and Undo puts them back.
test('selecting everyone covers every page, and Undo shows them again', async ({ context, page }) => {
  await context.routeWebSocket('**/socket.io/**', () => {
    // This UI fixture has no authenticated socket session.
  });
  await setupBaseMockApiRoutes(context, '00000000-0000-4000-8000-000000000001');
  const first: PeopleListItemDto = {
    id: '00000000-0000-4000-8000-000000000012',
    name: 'Alex',
    isHidden: false,
    birthDate: null,
    thumbnailPath: '',
    assetCount: 3,
    lastSeenAt: null,
  };
  const second: PeopleListItemDto = {
    id: '00000000-0000-4000-8000-000000000013',
    name: '',
    isHidden: false,
    birthDate: null,
    thumbnailPath: '',
    assetCount: 3,
    lastSeenAt: null,
  };
  const saved: unknown[] = [];
  await context.route('**/api/people/*/thumbnail*', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="teal"/></svg>',
    }),
  );
  await context.route('**/api/people*', async (route, request) => {
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      saved.push(body);
      return route.fulfill({ json: body.people.map(({ id }: { id: string }) => ({ id, success: true })) });
    }
    const pageNumber = Number(new URL(request.url()).searchParams.get('page') ?? 1);
    return route.fulfill({
      json: { people: [pageNumber === 1 ? first : second], total: 2, hidden: 0, hasNextPage: pageNumber === 1 },
    });
  });
  await context.route('**/api/people/resets', (route) =>
    route.fulfill({ json: { mergeLimit: 20, merged: [], resets: [] } }),
  );
  await context.route('**/api/people/split-suggestions', (route) => route.fulfill({ json: { suggestions: [] } }));
  await context.route('**/api/people/merge-suggestions', (route) => route.fulfill({ json: { suggestions: [] } }));
  await context.route('**/api/albums*', (route) => route.fulfill({ json: [] }));
  await context.route('**/api/notifications*', (route) => route.fulfill({ json: [] }));
  await context.route('**/api/albums/tree', (route) =>
    route.fulfill({ json: { collections: [], albums: [], spaces: [] } }),
  );
  await context.route('**/api/albums/hierarchy*', (route) => route.fulfill({ json: { roots: [] } }));
  await context.route('**/api/jobs/running', (route) =>
    route.fulfill({ json: { operations: [], memoryExports: [], queues: [], canManageQueues: false } }),
  );
  await context.route('**/api/media-operations*', (route) => route.fulfill({ json: { items: [], total: 0 } }));

  await page.goto('/people/manage');
  const everyone = page.getByRole('checkbox', { name: 'Select everyone in this list' });
  await expect(everyone).toBeEnabled();
  await everyone.check();
  await expect(page.getByText('2 people selected')).toBeVisible();
  await page.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Hidden 2$/ })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Hidden 0$/ })).toBeVisible();
  expect(saved).toEqual([
    {
      people: [
        { id: first.id, isHidden: true },
        { id: second.id, isHidden: true },
      ],
    },
    {
      people: [
        { id: first.id, isHidden: false },
        { id: second.id, isHidden: false },
      ],
    },
  ]);
});
