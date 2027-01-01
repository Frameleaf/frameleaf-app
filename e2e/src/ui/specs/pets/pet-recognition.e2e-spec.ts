import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/**
 * FL-58: pet recognition on the Pets page with fake processing destinations (no real worker, no
 * spending). Only the administrator's routed destination is offered: this server, a computer on
 * the network; Frameleaf Cloud is refused (embeddings stay home) and an unavailable worker shows the server's own reason with the
 * way to fix it. A run is durable on the server: it can be stopped, and a reload shows it as the
 * server left it. A named pet's page asks search for that pet's confirmed photos only.
 */
const userId = '00000000-0000-4000-8000-000000000001';
const petId = '00000000-0000-4000-8000-0000000000a1';

const pet = {
  id: petId,
  name: 'Miso',
  species: 'cat',
  birthDate: null,
  featuredAssetId: null,
  isHidden: false,
  isFavorite: false,
  assetCount: 3,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

type Destination = { kind: 'local' | 'lan' | 'frameleaf-cloud'; name: string } | null;
type Recognition = {
  available: boolean;
  destination: Destination;
  reason: string | null;
  detail: string | null;
  hasConfirmedPhotos: boolean;
  run: Record<string, unknown> | null;
};

const run = (status: string, processedCount: number) => ({
  id: '00000000-0000-4000-8000-0000000000c1',
  status,
  assetCount: 40,
  processedCount,
  proposalCount: 2,
  destinationKind: 'local',
  error: null,
  createdAt: '2026-09-25T10:00:00.000Z',
  finishedAt: status === 'running' ? null : '2026-09-25T10:05:00.000Z',
});

const setup = async (context: BrowserContext, initial: Recognition) => {
  const state = {
    recognition: initial,
    candidates: [] as Record<string, unknown>[],
    calls: [] as string[],
    searches: [] as unknown[],
    buckets: [] as URL[],
  };
  await context.routeWebSocket('**/socket.io/**', () => {
    // This UI fixture has no authenticated socket session.
  });
  await setupBaseMockApiRoutes(context, userId);
  await context.route('**/api/pets**', async (route, request) => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/pets/recognition') {
      state.calls.push(request.method());
      if (request.method() === 'POST') {
        state.recognition = { ...state.recognition, run: run('running', 0) };
      } else if (request.method() === 'DELETE') {
        state.recognition = { ...state.recognition, run: run('cancelled', 12) };
      }
      return route.fulfill({ json: state.recognition });
    }
    if (pathname === '/api/pets/candidates') {
      return route.fulfill({
        json: {
          candidates: state.candidates,
          recognition: state.recognition,
          recognitionAvailable: state.recognition.available,
          recognitionUnavailableReason: state.recognition.detail,
        },
      });
    }
    if (pathname === `/api/pets/${petId}/observations`) {
      return route.fulfill({ json: [] });
    }
    if (pathname === `/api/pets/${petId}`) {
      return route.fulfill({ json: pet });
    }
    if (pathname === '/api/pets') {
      return route.fulfill({ json: [pet] });
    }
    return route.fallback();
  });
  await context.route('**/api/search/metadata', (route, request) => {
    state.searches.push(request.postDataJSON());
    return route.fulfill({
      json: {
        albums: { count: 0, facets: [], items: [], total: 0 },
        assets: { count: 0, facets: [], items: [], nextCursor: null, nextPage: null, total: 0 },
      },
    });
  });
  // The pet page is the Library view scoped to the pet (owner, 2026-11-05): its photos come from the timeline.
  await context.route('**/api/timeline/bucket*', (route, request) => {
    const url = new URL(request.url());
    state.buckets.push(url);
    return route.fulfill({ json: url.pathname.endsWith('/buckets') ? [] : {} });
  });
  await context.route('**/api/jobs/running', (route) =>
    route.fulfill({ json: { operations: [], memoryExports: [], queues: [], canManageQueues: false } }),
  );
  await context.route('**/api/media-operations*', (route) => route.fulfill({ json: { items: [], total: 0 } }));
  return state;
};

const recognitionSection = (page: Page) => page.getByRole('region', { name: 'Recognition' });

const available = (destination: Destination): Recognition => ({
  available: true,
  destination,
  reason: null,
  detail: null,
  hasConfirmedPhotos: true,
  run: null,
});

/** FL-1880: a proposal about the region `box` of a 1536 x 1024 photo. */
const candidate = (id: string, assetId: string, box: [number, number, number, number]) => ({
  id,
  petId,
  assetId,
  assetChecksum: 'c3Vt',
  score: 0.86,
  detectedSpecies: 'cat',
  modelName: 'dinov2-s-reg4',
  modelRevision: 'animal-knn-1',
  boundingBoxX1: box[0],
  boundingBoxY1: box[1],
  boundingBoxX2: box[2],
  boundingBoxY2: box[3],
  imageWidth: 1536,
  imageHeight: 1024,
});

test.describe('pet recognition', () => {
  test('runs on this server only, can be stopped, and a reload shows the stopped run', async ({ context, page }) => {
    const state = await setup(context, available({ kind: 'local', name: 'This server' }));
    await page.goto('/pets');

    const section = recognitionSection(page);
    await expect(section.getByText('Recognition runs on this server.')).toBeVisible();
    await expect(section.getByText(/Frameleaf Cloud/)).toHaveCount(0);

    await section.getByRole('button', { name: 'Look for pets' }).click();
    await expect(section.getByRole('progressbar', { name: 'Pet recognition progress' })).toBeVisible();
    await expect(section.getByText('Looking through 0 of 40 photos', { exact: false })).toBeVisible();

    await section.getByRole('button', { name: 'Stop looking' }).click();
    await expect(section.getByText('Stopped after 12 of 40 photos.')).toBeVisible();
    expect(state.calls).toEqual(['POST', 'DELETE']);

    // the run lives on the server: a reload shows it as it was left, with no second start
    await page.reload();
    await expect(recognitionSection(page).getByText('Stopped after 12 of 40 photos.')).toBeVisible();
    await expect(recognitionSection(page).getByRole('button', { name: 'Look for pets' })).toBeVisible();
    expect(state.calls).toEqual(['POST', 'DELETE']);
  });

  test('refuses Frameleaf Cloud, which never runs pet recognition, and sends nothing there', async ({
    context,
    page,
  }) => {
    // Pet recognition compares smart-search embeddings, which stay on this network (FL-146, FL-159):
    // a cloud-only route is answered as not allowed, never as a destination that runs it.
    const state = await setup(context, {
      available: false,
      destination: { kind: 'frameleaf-cloud', name: 'Frameleaf Cloud' },
      reason: 'workload-not-allowed',
      detail: null,
      hasConfirmedPhotos: true,
      run: null,
    });
    await page.goto('/pets');

    const status = recognitionSection(page).getByTestId('pet-recognition-unavailable');
    await expect(status).toContainText('the computer chosen to run it isn’t allowed to do pet recognition.');
    await expect(recognitionSection(page).getByText(/Recognition runs on/)).toHaveCount(0);
    await expect(recognitionSection(page).getByTestId('pet-recognition-never-cloud')).toContainText(
      'Pet recognition always runs on your own server, never on Frameleaf Cloud.',
    );
    await expect(recognitionSection(page).getByRole('button', { name: 'Look for pets' })).toHaveCount(0);
    expect(state.calls).toEqual([]);
  });

  test('names a computer on the network', async ({ context, page }) => {
    await setup(context, available({ kind: 'lan', name: 'Studio Mac' }));
    await page.goto('/pets');

    await expect(
      recognitionSection(page).getByText('Recognition runs on Studio Mac, a computer on your network.'),
    ).toBeVisible();
  });

  for (const [reason, sentence] of [
    ['workload-not-served', 'the computer that runs it can’t do pet recognition.'],
    ['insufficient-memory', 'the computer that runs it doesn’t have enough memory.'],
  ] as const) {
    test(`explains an unavailable worker (${reason}) and offers no start`, async ({ context, page }) => {
      await setup(context, {
        available: false,
        destination: null,
        reason,
        detail: sentence,
        hasConfirmedPhotos: true,
        run: null,
      });
      await page.goto('/pets');

      const status = recognitionSection(page).getByTestId('pet-recognition-unavailable');
      // DISCOVERY-P7: a calm notice, its title, what still works, then the reason
      await expect(status).toContainText('Pet recognition is off');
      await expect(status).toContainText('You can still name your pets and mark them in photos.');
      await expect(status).toContainText(`It’s off because ${sentence}`);
      // the base fixture signs in an administrator, who is sent to the destination settings
      await expect(status.getByRole('link', { name: 'Choose where work runs' })).toBeVisible();
      await expect(recognitionSection(page).getByRole('button', { name: 'Look for pets' })).toHaveCount(0);
    });
  }

  test("a named pet's page asks for that pet's confirmed photos", async ({ context, page }) => {
    const state = await setup(context, available({ kind: 'local', name: 'This server' }));
    await page.goto(`/pets/${petId}`);

    await expect(page.getByRole('heading', { name: 'Miso' }).first()).toBeVisible();
    await expect.poll(() => state.buckets.length).toBeGreaterThan(0);
    expect(state.buckets[0].searchParams.get('petId')).toBe(petId);
    expect(state.buckets[0].searchParams.get('visibility')).toBe('timeline');
  });

  test('a suggestion shows each animal on its own, outlined on the photo it was found in (FL-1880)', async ({
    context,
    page,
  }) => {
    const state = await setup(context, available({ kind: 'local', name: 'This server' }));
    const together = '00000000-0000-4000-8000-0000000000d1';
    state.candidates = [
      candidate('00000000-0000-4000-8000-0000000000e1', together, [100, 300, 700, 1000]),
      candidate('00000000-0000-4000-8000-0000000000e2', together, [540, 300, 1100, 1024]),
      // a whole-photo reading (a species the detector does not know): no outline, no crop
      candidate('00000000-0000-4000-8000-0000000000e3', '00000000-0000-4000-8000-0000000000d2', [0, 0, 1536, 1024]),
    ];
    const pixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    );
    await context.route('**/api/assets/*/thumbnail*', (route) =>
      route.fulfill({ contentType: 'image/png', body: pixel }),
    );
    await page.goto('/pets');

    const review = page.getByRole('region', { name: 'Suggestions' });
    await expect(review.getByText('Is this Miso?')).toHaveCount(3);
    const photos = review.locator('.group');
    await expect(photos).toHaveCount(2);
    await expect(photos.nth(0).locator('.source i')).toHaveCount(2);
    await expect(photos.nth(0).locator('.crop')).toHaveCount(2);
    await expect(photos.nth(0).locator('.source')).toHaveCSS('background-image', /size=preview/);
    // the region is in the pixels of the unedited preview, so that is the picture asked for
    await expect(photos.nth(0).locator('.source')).toHaveCSS('background-image', /edited=false/);
    await expect(photos.nth(1).locator('.source, .crop')).toHaveCount(0);
  });
});
