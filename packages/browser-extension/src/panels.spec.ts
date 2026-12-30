// @vitest-environment happy-dom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Capture from './Capture.svelte';
import type { QueueItem } from './platform';
import { enqueueCapture } from './queue';
import QueuePanel from './QueuePanel.svelte';
import SettingsPanel from './SettingsPanel.svelte';

vi.mock('./queue', async (original) => ({
  ...(await original<typeof import('./queue')>()),
  enqueueCapture: vi.fn(),
}));

const connection = {
  status: 'connected' as const,
  method: 'sign-in' as const,
  binding: {
    origin: 'https://photos.example.com',
    serverId: 'server',
    userId: 'user',
    credentialId: 'credential',
    userName: 'Ann',
  },
  catalog: {
    albums: [{ id: 'album', albumName: 'Ideas', parentId: null }],
    tags: [],
  },
};
let answers: Record<string, unknown>;
let sent: Record<string, unknown>[];
let page: ReturnType<typeof mount> | undefined;
const listener = { addListener: vi.fn(), removeListener: vi.fn() };
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (node) => node.textContent!.trim() === name,
  )!;

beforeEach(() => {
  sent = [];
  answers = {};
  document.body.innerHTML = '';
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: async (message: { type: string }) => {
        sent.push(message);
        return answers[message.type] ?? { ok: true, connection };
      },
    },
    commands: { getAll: async () => [] },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        setAccessLevel: async () => {},
      },
      onChanged: listener,
    },
    permissions: {
      contains: async () => false,
      onAdded: listener,
      onRemoved: listener,
    },
  });
});
afterEach(async () => {
  if (page) await unmount(page);
  page = undefined;
  vi.unstubAllGlobals();
});

it('a failed sign-out puts the keyboard on what went wrong, not on signing out of this browser', async () => {
  answers.disconnect = { ok: false, error: 'Your server did not answer.' };
  page = mount(SettingsPanel, {
    target: document.body,
    props: { connection: connection as never, onSwitch: () => {} },
  });
  button('Sign out').click();
  await vi.waitFor(() =>
    expect(document.activeElement?.textContent).toContain(
      'Your server did not answer.',
    ),
  );
  expect(button('Sign out of this browser only')).toBeTruthy();
  expect(document.activeElement?.tagName).toBe('DIV');
  expect(sent.filter(({ type }) => type === 'disconnect')).toEqual([
    { type: 'disconnect' },
  ]);
});

it('a retry that happens by itself stays in Saving; only what needs the person is in Needs You', async () => {
  const item = (id: string, state: string, more = {}): QueueItem => ({
    id,
    label: id,
    state: state as QueueItem['state'],
    offset: 0,
    kind: 'image',
    albumId: 'album',
    updatedAt: Date.now(),
    cancelling: false,
    canRetry: false,
    canCancel: true,
    ...more,
  });
  answers.queue = {
    ok: true,
    connection,
    queue: {
      items: [
        item('again', 'queued', { retryAt: Date.now() + 60_000 }),
        item('moving', 'uploading'),
        item('stuck', 'needs-attention'),
        item('refused', 'failed'),
        item('there', 'saved'),
      ],
      unfinished: 3,
      hasMore: false,
    },
  };
  page = mount(QueuePanel, { target: document.body });
  await vi.waitFor(() =>
    expect(document.querySelectorAll('.queue-group')).toHaveLength(3),
  );
  const groups = [...document.querySelectorAll('.queue-group')].map((group) => [
    document.getElementById(group.getAttribute('aria-labelledby')!)
      ?.textContent,
    [...group.querySelectorAll('.queue-name')].map((node) => node.textContent),
  ]);
  expect(groups).toEqual([
    ['Needs You', ['stuck', 'refused']],
    ['Saving', ['again', 'moving']],
    ['Done', ['there']],
  ]);
});

it('saving a link without a collection sends nothing and says so', async () => {
  answers.preview = {
    ok: true,
    connection,
    preview: {
      id: 'preview',
      binding: connection.binding,
      createdAt: Date.now(),
      discovery: {
        pageUrl: 'https://example.com/',
        pageTitle: 'Example',
        bookmarkUrl: 'https://example.com/',
        candidates: [],
      },
    },
  };
  history.replaceState(null, '', '?id=preview');
  page = mount(Capture, { target: document.body });
  await vi.waitFor(() => expect(button('Save link')).toBeTruthy());
  const before = sent.length;
  button('Save link').click();
  flushSync();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'Choose a collection first.',
  );
  expect(enqueueCapture).not.toHaveBeenCalled();
  expect(sent.slice(before).filter(({ type }) => type !== 'queue')).toEqual([]);
});
