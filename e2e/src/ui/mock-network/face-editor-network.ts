import { type BrowserContext, type Route } from '@playwright/test';
import { randomThumbnail } from 'src/ui/generators/timeline.js';

// Minimal single-frame 8x8 H.264 MP4 fixture for browser video decoding tests.
const SAMPLE_MP4_CHUNKS = [
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAr9tZGF0AAACoAYF//+c',
  '3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDEyNSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMg',
  'LSBDb3B5bGVmdCAyMDAzLTIwMTIgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwg',
  'LSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMg',
  'bWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5n',
  'ZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEg',
  'ZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz02IGxvb2thaGVhZF90aHJl',
  'YWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJh',
  'eV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2Fk',
  'YXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtl',
  'eWludD0yNTAga2V5aW50X21pbj0yNCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9v',
  'a2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBt',
  'YXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAA9liIQAV/0TAAYdeBTX',
  'zg8AAALvbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACoAAQAAAQAAAAAAAAAAAAAAAAEAAAAA',
  'AAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAA',
  'Ahl0cmFrAAAAXHRraGQAAAAPAAAAAAAAAAAAAAABAAAAAAAAACoAAAAAAAAAAAAAAAAAAAAAAAEAAAAA',
  'AAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAgAAAAIAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAA',
  'AAEAAAAqAAAAAAABAAAAAAGRbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAwAAAAAgBVxAAAAAAA',
  'LWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABPG1pbmYAAAAUdm1oZAAA',
  'AAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAPxzdGJsAAAAmHN0',
  'c2QAAAAAAAAAAQAAAIhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAgACABIAAAASAAAAAAAAAAB',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAMmF2Y0MBZAAK/+EAGWdkAAqs',
  '2V+WXAWyAAADAAIAAAMAYB4kSywBAAZo6+PLIsAAAAAYc3R0cwAAAAAAAAABAAAAAQAAAgAAAAAcc3Rz',
  'YwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAACtwAAAAEAAAAUc3RjbwAAAAAAAAABAAAA',
  'MAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWls',
  'c3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNTQuNjMuMTA0',
];

export const MINIMAL_MP4_BUFFER = Buffer.from(SAMPLE_MP4_CHUNKS.join(''), 'base64');

const MOCK_PERSON_NAMES = [
  'Alice Johnson',
  'Bob Smith',
  'Charlie Brown',
  'Diana Prince',
  'Eve Adams',
  'Frank Castle',
  'Grace Lee',
  'Hank Pym',
  'Iris West',
  'Jack Ryan',
] as const;

const FIXTURE_UPDATED_AT = '2025-01-01T00:00:00.000Z';

export type MockPerson = {
  id: string;
  name: string;
  birthDate: string | null;
  isHidden: boolean;
  thumbnailPath: string;
  updatedAt: string;
};

export type FaceCreateCapture = {
  requests: Array<{
    assetId: string;
    personId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    imageWidth: number;
    imageHeight: number;
  }>;
  people: Array<{ name: string }>;
};

export type MockFace = {
  id: string;
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
  sourceType: 'machine-learning' | 'manual';
  revision: string;
  correctedAt: string | null;
  hiddenAt: string | null;
  person: MockPerson | null;
};

export type FaceTaggerMockState = {
  faces: MockFace[];
  sourceRevision: string;
  sourceRevisionAfterConflict?: string;
  conflictOnCorrect?: boolean;
  conflictOnCreate?: boolean;
  corrections: Array<{ id: string; body: Record<string, unknown> }>;
  deletes: Array<{ id: string; body: Record<string, unknown> }>;
  faceReads: number;
};

export const createMockPeople = (count: number): MockPerson[] =>
  Array.from({ length: count }, (_, idx) => ({
    id: `person-${idx}`,
    name: MOCK_PERSON_NAMES[idx % MOCK_PERSON_NAMES.length],
    birthDate: null,
    isHidden: false,
    thumbnailPath: `/upload/thumbs/person-${idx}.jpeg`,
    updatedAt: FIXTURE_UPDATED_AT,
  }));

export const createMockDetectedFace = (person: MockPerson | null, id = 'detected-face-1'): MockFace => ({
  id,
  imageWidth: 1000,
  imageHeight: 800,
  boundingBoxX1: 100,
  boundingBoxY1: 80,
  boundingBoxX2: 300,
  boundingBoxY2: 280,
  sourceType: 'machine-learning',
  revision: `${id}-rev-1`,
  correctedAt: null,
  hiddenAt: null,
  person,
});

export const createFaceTaggerMockState = (faces: MockFace[] = []): FaceTaggerMockState => ({
  faces,
  sourceRevision: 'source-rev-1',
  corrections: [],
  deletes: [],
  faceReads: 0,
});

const fulfillJson = (route: Route, json: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', json });

const fulfillConflict = (route: Route) =>
  fulfillJson(route, { message: 'This face changed in another view.', statusCode: 409, error: 'Conflict' }, 409);

export const setupFaceTaggerMockApiRoutes = async (
  context: BrowserContext,
  mockPeople: MockPerson[],
  faceCreateCapture: FaceCreateCapture,
  state: FaceTaggerMockState = createFaceTaggerMockState(),
) => {
  await context.route('**/api/people?*', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    return fulfillJson(route, {
      hasNextPage: false,
      hidden: 0,
      people: mockPeople,
      total: mockPeople.length,
    });
  });

  await context.route('**/api/people', (route, req) => {
    if (req.method() !== 'POST') {
      return route.fallback();
    }
    const payload = req.postDataJSON() as { name: string };
    faceCreateCapture.people.push(payload);
    const created: MockPerson = {
      id: `created-person-${faceCreateCapture.people.length}`,
      name: payload.name,
      birthDate: null,
      isHidden: false,
      thumbnailPath: '',
      updatedAt: FIXTURE_UPDATED_AT,
    };
    return fulfillJson(route, created, 201);
  });

  await context.route(/\/api\/faces\?/, (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    state.faceReads += 1;
    return fulfillJson(route, state.faces);
  });

  await context.route(/\/api\/faces\/source\?/, (route) =>
    fulfillJson(route, {
      assetId: new URL(route.request().url()).searchParams.get('id'),
      revision: state.sourceRevision,
    }),
  );

  await context.route(/\/api\/faces$/, (route, req) => {
    if (req.method() !== 'POST') {
      return route.fallback();
    }
    const payload = req.postDataJSON();
    faceCreateCapture.requests.push(payload);

    if (state.conflictOnCreate) {
      state.conflictOnCreate = false;
      state.sourceRevision = state.sourceRevisionAfterConflict ?? state.sourceRevision;
      return fulfillConflict(route);
    }

    const assignedPerson = mockPeople.find((entry) => entry.id === payload.personId) ?? null;
    const createdFace: MockFace = {
      ...createMockDetectedFace(assignedPerson),
      id: `manual-face-${faceCreateCapture.requests.length}`,
      sourceType: 'manual',
    };
    return fulfillJson(route, createdFace, 201);
  });

  await context.route(/\/api\/faces\/[^/?]+$/, (route, req) => {
    const faceId = new URL(req.url()).pathname.split('/').at(-1)!;
    const payload = (req.postDataJSON() ?? {}) as Record<string, unknown>;

    if (req.method() === 'DELETE') {
      state.deletes.push({ id: faceId, body: payload });
      return route.fulfill({ status: 204 });
    }
    if (req.method() !== 'PATCH') {
      return route.fallback();
    }

    state.corrections.push({ id: faceId, body: payload });
    if (state.conflictOnCorrect) {
      state.conflictOnCorrect = false;
      return fulfillConflict(route);
    }

    const base = state.faces.find((entry) => entry.id === faceId) ?? createMockDetectedFace(null, faceId);
    return fulfillJson(route, {
      ...base,
      revision: `${faceId}-rev-2`,
      correctedAt: '2026-09-25T00:00:00.000Z',
    });
  });

  await context.route('**/api/people/*/thumbnail', async (route) => {
    if (!route.request().serviceWorker()) {
      return route.continue();
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
      body: await randomThumbnail('person-thumb', 1),
    });
  });
};
