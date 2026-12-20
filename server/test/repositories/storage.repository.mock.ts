import { type Mocked, vi } from 'vitest';
import type { ChokidarOptions } from 'chokidar';
import type { StorageRepository, WatchEvents } from 'src/repositories/storage.repository.js';
import type { RepositoryInterface } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';

type WatcherEventKind = 'add' | 'change' | 'unlink' | 'error';

interface MockWatcherOptions {
  items?: Array<{ event: WatcherEventKind; value: string }>;
  close?: () => Promise<void>;
}

async function* emptyAsyncStream(): AsyncGenerator<never> {}

function dispatchWatcherEvent(event: WatcherEventKind, payload: string, handlers: Partial<WatchEvents>): void {
  const dispatcher: Record<WatcherEventKind, () => void> = {
    add: () => handlers.onAdd?.(payload),
    change: () => handlers.onChange?.(payload),
    unlink: () => handlers.onUnlink?.(payload),
    error: () => handlers.onError?.(new Error(payload)),
  };
  dispatcher[event]();
}

export function makeMockWatcher({ items, close }: MockWatcherOptions) {
  return (_paths: string[], _options: ChokidarOptions, handlers: Partial<WatchEvents>) => {
    handlers.onReady?.();
    for (const entry of items ?? []) {
      dispatchWatcherEvent(entry.event, entry.value, handlers);
    }

    return close ? () => close() : () => Promise.resolve();
  };
}

export function newStorageRepositoryMock(): Mocked<RepositoryInterface<StorageRepository>> {
  StorageCore.reset();
  StorageCore.setMediaLocation('/data');

  return {
    // Streams & compression
    createZipStream: vi.fn(),
    createPlainReadStream: vi.fn(),
    createReadStream: vi.fn(),
    createGzip: vi.fn(),
    createGunzip: vi.fn(),
    createWriteStream: vi.fn(),
    createWriteStreamInFolder: vi.fn(),

    // File reads & writes
    readFile: vi.fn(),
    readJsonFile: vi.fn() as Mocked<StorageRepository>['readJsonFile'],
    openForRandomRead: vi.fn(),
    createFile: vi.fn(),
    createOrOverwriteFile: vi.fn(),
    overwriteFile: vi.fn(),
    copyFile: vi.fn(),
    rename: vi.fn(),
    link: vi.fn(),
    isOtherLinkOf: vi.fn(),
    utimes: vi.fn(),
    syncFile: vi.fn().mockResolvedValue(undefined),
    syncDirectory: vi.fn().mockResolvedValue(undefined),

    // Deletion & directories
    unlink: vi.fn().mockResolvedValue(undefined),
    unlinkIfExists: vi.fn().mockResolvedValue(undefined),
    unlinkDir: vi.fn().mockResolvedValue(true),
    mkdtemp: vi.fn(),
    mkdirSync: vi.fn(),
    removeEmptyDirs: vi.fn(),
    removeDirIfEmpty: vi.fn().mockResolvedValue(false),

    // Inspection & traversal
    existsSync: vi.fn(),
    checkFileExists: vi.fn(),
    accessError: vi.fn(),
    checkDiskUsage: vi.fn(),
    getFolderBytes: vi.fn().mockResolvedValue(0),
    getDevice: vi.fn().mockResolvedValue(null),
    readdir: vi.fn(),
    readdirWithTypes: vi.fn(),
    realpath: vi.fn().mockImplementation((filepath: string) => Promise.resolve(filepath)),
    stat: vi.fn(),
    crawl: vi.fn(),
    walk: vi.fn().mockImplementation(emptyAsyncStream),
    walkLibrary: vi.fn().mockImplementation(emptyAsyncStream),
    walkByteOrder: vi.fn().mockImplementation(emptyAsyncStream),
    walkFiles: vi.fn().mockImplementation(emptyAsyncStream),
    walkWithCursor: vi.fn().mockImplementation((cursor: unknown[]) => {
      cursor.length = 0;
      return emptyAsyncStream();
    }),

    // Watchers
    watch: vi.fn().mockImplementation(makeMockWatcher({})),
    watchDir: vi.fn().mockImplementation(() => ({ close: vi.fn(), on: vi.fn() })),
  };
}
