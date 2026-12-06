import { takeScreenshot } from './capture';
vi.mock('./capture', async (original) => ({
  ...(await original<typeof import('./capture')>()),
  takeScreenshot: vi.fn(),
}));
import { discoverMenuPage } from './context-menus';
vi.mock('./context-menus', async (original) => ({
  ...(await original<typeof import('./context-menus')>()),
  discoverMenuPage: vi.fn(),
}));
import { wakeDelivery, stopDelivery, onDeliverySettled } from './delivery';
import { listCaptures } from './queue';
vi.mock('./delivery', () => ({
  wakeDelivery: vi.fn().mockResolvedValue(undefined),
  stopDelivery: vi.fn(),
  deliveryError: vi.fn().mockReturnValue(null),
  onDeliverySettled: vi.fn(),
}));
vi.mock('./queue', async (original) => ({
  ...(await original<typeof import('./queue')>()),
  listCaptures: vi.fn().mockResolvedValue([]),
  retryCapture: vi.fn(),
  cancelQueuedCapture: vi.fn(),
}));
import { discoverActivePage } from './discovery';
import { clearPreview } from './preview';
vi.mock('./discovery', async (original) => ({
  ...(await original<typeof import('./discovery')>()),
  discoverActivePage: vi.fn(),
}));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { connectServer, getCatalog, createAlbum } from './api';
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  connectServer: vi.fn(),
  createAlbum: vi.fn(),
  getCatalog: vi.fn(),
}));
const binding = {
  serverId: 'server-a',
  userId: '11111111-1111-4111-8111-111111111111',
  origin: 'https://photos.example',
  credentialId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};
const sender = {
  id: 'frameleaf',
  url: 'chrome-extension://frameleaf/options.html',
};
let values: Record<string, unknown>;
let contains: ReturnType<typeof vi.fn>;
beforeEach(() => {
  clearPreview();
  vi.resetModules();
  vi.clearAllMocks();
  values = {};
  contains = vi.fn().mockResolvedValue(true);
  vi.mocked(listCaptures).mockResolvedValue([]);
  const event = () => ({ addListener: vi.fn() });
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'frameleaf',
      openOptionsPage: vi.fn().mockResolvedValue(undefined),
      getURL: (path: string) => `chrome-extension://frameleaf/${path}`,
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
    },
    storage: {
      local: {
        setAccessLevel: vi.fn().mockResolvedValue(undefined),
        get: vi.fn(async (key: string) => ({
          [key]: structuredClone(values[key]),
        })),
        set: vi.fn(async (input: Record<string, unknown>) => {
          Object.assign(values, structuredClone(input));
        }),
        remove: vi.fn(async (key: string) => {
          delete values[key];
        }),
      },
    },
    permissions: { contains, onRemoved: event() },
    tabs: { create: vi.fn().mockResolvedValue({ id: 10 }) },
    contextMenus: {
      removeAll: vi.fn((callback) => callback?.()),
      create: vi.fn((_properties, callback) => {
        callback?.();
        return 'menu';
      }),
      onClicked: event(),
    },
    alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: event() },
    commands: { onCommand: event() },
    action: {
      setBadgeText: vi.fn().mockResolvedValue(undefined),
      setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
      setTitle: vi.fn().mockResolvedValue(undefined),
    },
  });
  vi.mocked(discoverActivePage).mockResolvedValue({
    tabId: 42,
    documentId: 'doc',
    pageUrl: 'https://example.com/',
    title: 'Inspiration',
    candidates: [],
  });
  vi.mocked(discoverMenuPage).mockResolvedValue({
    tabId: 42,
    documentId: 'menu-doc',
    pageUrl: 'https://example.com/',
    title: 'Clicked',
    candidates: [],
  });
  vi.mocked(connectServer).mockResolvedValue(binding);
  vi.mocked(getCatalog).mockResolvedValue({ albums: [], tags: [] });
});

describe('trusted extension operations', () => {
  it('accepts screenshots only from the toolbar and releases transient pixels only for its bound capture page', async () => {
    const { handleMessage } = await import('./background');
    const popup = { ...sender, url: 'chrome-extension://frameleaf/popup.html' };
    expect(
      (await handleMessage({ type: 'screenshot', mode: 'visible' }, sender)).ok,
    ).toBe(false);
    expect(
      (await handleMessage({ type: 'screenshot', mode: 'visible' }, popup)).ok,
    ).toBe(false);
    expect(takeScreenshot).not.toHaveBeenCalled();
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    vi.mocked(takeScreenshot).mockResolvedValue({
      discovery: {
        tabId: 42,
        documentId: 'shot-doc',
        pageUrl: 'https://example.com/',
        title: 'Screenshot page',
        candidates: [],
      },
      screenshot: {
        mode: 'visible',
        dataUrl: 'data:image/png;base64,private-pixels',
        viewport: { width: 100, height: 80 },
      },
    });
    expect(
      (await handleMessage({ type: 'screenshot', mode: 'visible' }, popup)).ok,
    ).toBe(true);
    const id = new URL(
      vi.mocked(chrome.tabs.create).mock.calls.at(-1)![0].url!,
    ).searchParams.get('id')!;
    const capture = {
      ...sender,
      url: 'chrome-extension://frameleaf/capture.html',
    };
    expect(await handleMessage({ type: 'preview', id }, capture)).toMatchObject(
      {
        ok: true,
        preview: {
          screenshot: {
            mode: 'visible',
            dataUrl: 'data:image/png;base64,private-pixels',
          },
        },
      },
    );
    expect(JSON.stringify(values)).not.toContain('private-pixels');
    expect(
      (await handleMessage({ type: 'release-screenshot', id }, sender)).ok,
    ).toBe(false);
    expect(
      (await handleMessage({ type: 'release-screenshot', id }, capture)).ok,
    ).toBe(true);
    expect(await handleMessage({ type: 'preview', id }, capture)).toMatchObject(
      { ok: true, preview: { screenshot: { dataUrl: null } } },
    );
  });
  it('disconnect cancels a pending area selection without waiting behind it or publishing its pixels', async () => {
    const { handleMessage } = await import('./background');
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    let signal: AbortSignal | undefined;
    vi.mocked(takeScreenshot).mockImplementation(async (_mode, current) => {
      signal = current;
      return await new Promise((resolve) =>
        current.addEventListener('abort', () => resolve(null), { once: true }),
      );
    });
    const pending = handleMessage(
      { type: 'screenshot', mode: 'area' },
      { ...sender, url: 'chrome-extension://frameleaf/popup.html' },
    );
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect((await handleMessage({ type: 'disconnect' }, sender)).ok).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect((await pending).ok).toBe(false);
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });
  it('runs the screenshot and page-link shortcuts through the toolbar paths and keeps the badge on the queue (FL-1729)', async () => {
    const { handleCommand, handleMessage } = await import('./background');
    expect(chrome.commands.onCommand.addListener).toHaveBeenCalledOnce();
    await handleCommand('save-page-link');
    expect(chrome.runtime.openOptionsPage).toHaveBeenCalledOnce();
    expect(discoverActivePage).not.toHaveBeenCalled();
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    await handleCommand('save-page-link');
    expect(discoverActivePage).toHaveBeenCalledWith('bookmark');
    const opened = vi.mocked(chrome.tabs.create).mock.calls.at(-1)![0].url!;
    expect(opened).toContain('capture.html?id=');
    vi.mocked(takeScreenshot).mockRejectedValueOnce(new Error('private'));
    await handleCommand('screenshot');
    expect(takeScreenshot).toHaveBeenCalledWith('visible', expect.anything());
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({
      url: 'chrome-extension://frameleaf/capture.html?error=screenshot',
    });
    vi.mocked(discoverActivePage).mockRejectedValueOnce(new Error('private'));
    await handleCommand('save-page-link');
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({
      url: 'chrome-extension://frameleaf/capture.html?error=page',
    });
    const calls = vi.mocked(chrome.tabs.create).mock.calls.length;
    await handleCommand('unknown');
    expect(chrome.tabs.create).toHaveBeenCalledTimes(calls);
    // delivery stopping, and each message, refresh the badge from the queue
    vi.mocked(listCaptures).mockResolvedValue([{ state: 'queued' }] as never);
    vi.mocked(onDeliverySettled).mock.calls[0][0]();
    await vi.waitFor(() =>
      expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({
        text: '1',
      }),
    );
    // an older, slower refresh never overwrites a newer one
    let finishStale: (value: never) => void = () => {};
    vi.mocked(listCaptures)
      .mockReturnValueOnce(new Promise((done) => (finishStale = done)))
      .mockResolvedValueOnce([]);
    const settled = vi.mocked(onDeliverySettled).mock.calls[0][0];
    settled();
    settled();
    await new Promise((done) => setTimeout(done, 10));
    finishStale([{ state: 'queued' }, { state: 'queued' }] as never);
    await vi.waitFor(() =>
      expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' }),
    );
    expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ text: '2' });
  });
  it('routes menu events through the bound preview, shows connection settings when disconnected and exposes only static failure URLs', async () => {
    const { handleMessage } = await import('./background');
    const clicked = vi.mocked(chrome.contextMenus.onClicked.addListener).mock
      .calls[0][0];
    const info = {
      menuItemId: 'frameleaf-save-page',
      pageUrl: 'https://example.com/',
      frameId: 0,
      editable: false,
    };
    const tab = { id: 42, url: info.pageUrl } as chrome.tabs.Tab;
    clicked(info, tab);
    await handleMessage({ type: 'status' }, sender);
    expect(chrome.runtime.openOptionsPage).toHaveBeenCalledOnce();
    expect(discoverMenuPage).not.toHaveBeenCalled();
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    clicked(info, tab);
    await handleMessage({ type: 'status' }, sender);
    expect(discoverMenuPage).toHaveBeenCalledWith(info, tab);
    const opened = vi.mocked(chrome.tabs.create).mock.calls.at(-1)![0].url!;
    const id = new URL(opened).searchParams.get('id')!;
    expect(
      await handleMessage(
        { type: 'preview', id },
        { ...sender, url: 'chrome-extension://frameleaf/capture.html' },
      ),
    ).toMatchObject({
      ok: true,
      preview: { discovery: { documentId: 'menu-doc', title: 'Clicked' } },
    });
    expect(opened).not.toContain('private-key');
    vi.mocked(discoverMenuPage).mockRejectedValue(
      new Error('private diagnostic https://secret.example/?token=value'),
    );
    clicked(info, tab);
    await handleMessage({ type: 'status' }, sender);
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({
      url: 'chrome-extension://frameleaf/capture.html?error=page',
    });
    contains.mockResolvedValue(false);
    const count = vi.mocked(discoverMenuPage).mock.calls.length;
    clicked(info, tab);
    const state = await handleMessage({ type: 'status' }, sender);
    expect(discoverMenuPage).toHaveBeenCalledTimes(count);
    expect(state).toMatchObject({
      ok: true,
      connection: { status: 'needs-attention', catalog: null },
    });
    expect(JSON.stringify(values)).not.toContain('private-key');
  });
  it('creates nested albums only for the current capture preview and visible parent', async () => {
    const { handleMessage } = await import('./background');
    const popup = { ...sender, url: 'chrome-extension://frameleaf/popup.html' };
    const capture = {
      ...sender,
      url: 'chrome-extension://frameleaf/capture.html',
    };
    const parent = {
      id: '22222222-2222-4222-8222-222222222222',
      albumName: 'Campaign',
      parentId: null,
      color: null,
      icon: null,
    };
    const child = {
      id: '33333333-3333-4333-8333-333333333333',
      albumName: 'Packaging',
      parentId: parent.id,
      color: null,
      icon: null,
    };
    vi.mocked(getCatalog).mockResolvedValue({ albums: [parent], tags: [] });
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    await handleMessage({ type: 'discover' }, popup);
    const previewId = new URL(
      vi.mocked(chrome.tabs.create).mock.calls[0][0].url!,
    ).searchParams.get('id')!;
    const request = {
      type: 'create-album',
      previewId,
      name: ' Packaging ',
      parentId: parent.id,
    };
    expect(
      (
        await handleMessage(request, {
          ...capture,
          url: 'https://evil.example/',
        })
      ).ok,
    ).toBe(false);
    expect(
      (await handleMessage({ ...request, previewId: 'expired' }, capture)).ok,
    ).toBe(false);
    expect(
      (
        await handleMessage(
          { ...request, parentId: '44444444-4444-4444-8444-444444444444' },
          capture,
        )
      ).ok,
    ).toBe(false);
    expect((await handleMessage({ ...request, name: '   ' }, capture)).ok).toBe(
      false,
    );
    expect(createAlbum).not.toHaveBeenCalled();
    vi.mocked(createAlbum).mockResolvedValue(child);
    vi.mocked(getCatalog).mockResolvedValue({
      albums: [parent, child],
      tags: [],
    });
    expect(await handleMessage(request, capture)).toMatchObject({
      ok: true,
      albumId: child.id,
      connection: { catalog: { albums: [parent, child] } },
    });
    expect(createAlbum).toHaveBeenCalledWith(
      binding,
      'private-key',
      'Packaging',
      parent.id,
    );
    await handleMessage({ type: 'disconnect' }, sender);
    expect((await handleMessage(request, capture)).ok).toBe(false);
    expect(createAlbum).toHaveBeenCalledOnce();
  });
  it.each([
    { id: 'frameleaf', url: 'https://page.example/options.html' },
    { id: 'elsewhere', url: sender.url },
    { id: 'frameleaf', url: 'chrome-extension://frameleaf/content.html' },
    { id: 'frameleaf' },
  ])(
    'rejects a forged sender without reading credentials or performing a request',
    async (untrusted) => {
      const { handleMessage } = await import('./background');
      const result = await handleMessage(
        { type: 'connect', address: binding.origin, token: 'private-key' },
        untrusted,
      );
      expect(result.ok).toBe(false);
      // starting up reads only the toolbar's "Ask before downloading" setting
      expect(chrome.storage.local.get).not.toHaveBeenCalledWith(
        'frameleafConnectionV1',
      );
      expect(connectServer).not.toHaveBeenCalled();
    },
  );
  it('accepts discovery only from the popup and keeps preview access separate from settings writes', async () => {
    const { handleMessage } = await import('./background');
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    expect((await handleMessage({ type: 'discover' }, sender)).ok).toBe(false);
    expect((await handleMessage({ type: 'bookmark' }, sender)).ok).toBe(false);
    expect(discoverActivePage).not.toHaveBeenCalled();
    const captureSender = {
      ...sender,
      url: 'chrome-extension://frameleaf/capture.html',
    };
    expect(
      (await handleMessage({ type: 'disconnect' }, captureSender)).ok,
    ).toBe(false);
    expect(
      (
        await handleMessage(
          { type: 'connect', address: binding.origin, token: 'replacement' },
          captureSender,
        )
      ).ok,
    ).toBe(false);
    await handleMessage(
      { type: 'discover' },
      { ...sender, url: 'chrome-extension://frameleaf/popup.html' },
    );
    expect(discoverActivePage).toHaveBeenCalledOnce();
    const url = vi.mocked(chrome.tabs.create).mock.calls[0][0].url!;
    const id = new URL(url).searchParams.get('id')!;
    const preview = await handleMessage({ type: 'preview', id }, captureSender);
    expect(preview).toMatchObject({
      ok: true,
      preview: { id, discovery: { documentId: 'doc' } },
    });
    expect(JSON.stringify(preview)).not.toContain('private-key');
    expect(
      (
        await handleMessage(
          { type: 'preview', id },
          { ...sender, url: 'https://page.example/capture.html' },
        )
      ).ok,
    ).toBe(false);
    expect((await handleMessage({ type: 'bookmark' }, captureSender)).ok).toBe(
      false,
    );
    await handleMessage(
      { type: 'bookmark' },
      { ...sender, url: 'chrome-extension://frameleaf/popup.html' },
    );
    expect(discoverActivePage).toHaveBeenLastCalledWith('bookmark');
    await handleMessage({ type: 'disconnect' }, sender);
    expect(
      (await handleMessage({ type: 'preview', id }, captureSender)).ok,
    ).toBe(false);
  });
  it('wakes delivery asynchronously after connecting, registers its alarm and projects queue data only to trusted connected pages', async () => {
    const { handleMessage } = await import('./background');
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    expect(wakeDelivery).toHaveBeenCalled();
    expect(chrome.alarms.onAlarm.addListener).toHaveBeenCalled();
    vi.mocked(listCaptures).mockResolvedValue([
      {
        id: '33333333-3333-4333-8333-333333333333',
        state: 'queued',
        attempts: 0,
        offset: 0,
        file: { filename: 'reference.png', size: 3 },
        source: { title: 'private-source' },
        note: 'private-note',
      },
    ] as import('./queue').CaptureTask[]);
    const captureSender = {
      ...sender,
      url: 'chrome-extension://frameleaf/capture.html',
    };
    const view = await handleMessage({ type: 'queue' }, captureSender);
    expect(view).toMatchObject({
      ok: true,
      queue: {
        unfinished: 1,
        items: [{ label: 'reference.png', state: 'queued', canCancel: true }],
      },
    });
    expect(JSON.stringify(view)).not.toContain('private-note');
    expect(JSON.stringify(view)).not.toContain('private-source');
    expect(JSON.stringify(view)).not.toContain('private-key');
    // let the badge finish reading the queue after the last message
    await new Promise((done) => setTimeout(done, 0));
    const calls = vi.mocked(listCaptures).mock.calls.length;
    expect(
      (
        await handleMessage(
          { type: 'wake-queue' },
          { ...sender, url: 'https://page.example/' },
        )
      ).ok,
    ).toBe(false);
    expect(vi.mocked(listCaptures).mock.calls.length).toBe(calls);
    await handleMessage({ type: 'disconnect' }, sender);
    expect(stopDelivery).toHaveBeenCalled();
    expect(await handleMessage({ type: 'queue' }, captureSender)).toMatchObject(
      { ok: true, queue: { unfinished: 0, items: [] } },
    );
  });
  it('projects each receipt state so only saved items open the item they saved, inside its collection', async () => {
    const { handleMessage } = await import('./background');
    const { receiptLink } = await import('./receipt-link');
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    const albumId = '66666666-6666-4666-8666-666666666666';
    const asset = '44444444-4444-4444-8444-444444444444';
    const link = '55555555-5555-4555-8555-555555555555';
    const task = (
      n: number,
      state: string,
      extra: Record<string, unknown> = {},
    ) => ({
      id: `3333333${n}-3333-4333-8333-333333333333`,
      albumId,
      state,
      attempts: 0,
      offset: 0,
      file: { filename: `${state}-${n}.png`, size: 3 },
      ...extra,
    });
    const receipt = (kind: 'asset' | 'bookmark', itemId: string) => ({
      receipt: { status: 'created', kind, itemId },
    });
    vi.mocked(listCaptures).mockResolvedValue([
      task(1, 'saved', receipt('asset', asset)),
      task(2, 'saved', {
        file: undefined,
        bookmark: { title: 'Saved link', url: 'https://example.com/' },
        ...receipt('bookmark', link),
      }),
      task(3, 'duplicate', receipt('asset', asset)),
      task(4, 'duplicate', {
        file: undefined,
        bookmark: { title: 'Known link', url: 'https://example.com/' },
        ...receipt('bookmark', link),
      }),
      task(5, 'queued'),
      task(6, 'needs-attention', { error: 'Check this item.' }),
      task(7, 'cancelled'),
    ] as unknown as import('./queue').CaptureTask[]);
    const reply = await handleMessage(
      { type: 'queue' },
      { ...sender, url: 'chrome-extension://frameleaf/capture.html' },
    );
    if (!reply.ok || !('queue' in reply) || !reply.queue)
      throw new Error('no queue');
    const links = Object.fromEntries(
      reply.queue.items.map((item) => [
        item.label,
        [item.albumId, receiptLink(binding.origin, item)],
      ]),
    );
    expect(links).toEqual({
      'saved-1.png': [albumId, `${binding.origin}/pro/photos/${asset}`],
      'Saved link': [
        albumId,
        `${binding.origin}/pro?kinds=bookmark&bookmark=${link}`,
      ],
      'duplicate-3.png': [albumId, `${binding.origin}/pro/photos/${asset}`],
      'Known link': [
        albumId,
        `${binding.origin}/pro?kinds=bookmark&bookmark=${link}`,
      ],
      'queued-5.png': [albumId, null],
      'needs-attention-6.png': [albumId, null],
      'cancelled-7.png': [albumId, null],
    });
  });

  it('a late delivery authorization failure cannot overwrite a newer connection', async () => {
    const { handleMessage } = await import('./background');
    await handleMessage(
      { type: 'connect', address: binding.origin, token: 'old-key' },
      sender,
    );
    const pause = vi.mocked(wakeDelivery).mock.calls.at(-1)![0];
    const replacement = {
      ...binding,
      credentialId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    };
    const gate = Promise.withResolvers<typeof binding>();
    vi.mocked(connectServer).mockReturnValueOnce(gate.promise);
    const reconnect = handleMessage(
      { type: 'connect', address: binding.origin, token: 'new-key' },
      sender,
    );
    const { CaptureFailure } = await import('./api');
    const late = pause(binding, new CaptureFailure('authorization'));
    gate.resolve(replacement);
    await reconnect;
    await late;
    expect(await handleMessage({ type: 'status' }, sender)).toMatchObject({
      ok: true,
      connection: { status: 'connected', binding: replacement },
    });
    expect(JSON.stringify(values)).toContain('new-key');
  });
  it('requires a host grant and never returns a key to the UI', async () => {
    const { handleMessage } = await import('./background');
    const reply = await handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    expect(reply.ok).toBe(true);
    expect(JSON.stringify(reply)).not.toContain('private-key');
    contains.mockResolvedValue(false);
    const denied = await handleMessage({ type: 'refresh' }, sender);
    expect(denied).toMatchObject({
      ok: false,
      connection: { status: 'needs-attention', catalog: null },
    });
    expect(JSON.stringify(values)).not.toContain('private-key');
  });
  it('serializes writes across extension pages so disconnect cannot be overwritten by a late connect', async () => {
    const gate = Promise.withResolvers<typeof binding>();
    vi.mocked(connectServer).mockReturnValue(gate.promise);
    const { handleMessage } = await import('./background');
    const connecting = handleMessage(
      { type: 'connect', address: binding.origin, token: 'private-key' },
      sender,
    );
    const disconnecting = handleMessage({ type: 'disconnect' }, sender);
    gate.resolve(binding);
    await connecting;
    await disconnecting;
    expect(await handleMessage({ type: 'status' }, sender)).toMatchObject({
      ok: true,
      connection: null,
    });
  });
});
