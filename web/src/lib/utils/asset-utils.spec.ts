/** Asset utility tests. */
import * as sdk from '@frameleaf/sdk';
import type { AssetResponseDto } from '@frameleaf/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as assetUtils from './asset-utils';

const { AssetVisibility, updateAsset } = sdk;
const { canCopyImageToClipboard, copyAssetImageToClipboard, ignoreCancelledDownload, toggleArchive } = assetUtils;
vi.mock('@frameleaf/sdk', async (loadSdk) => ({
  ...(await loadSdk<typeof import('@frameleaf/sdk')>()),
  updateAsset: vi.fn(),
}));
function verifiesClipboardSupport() {
  expect(canCopyImageToClipboard()).toBe(true);
}
function clipboardCapabilitySuite() {
  it('reports clipboard image copy support in the configured test environment', verifiesClipboardSupport);
}
function toggleArchiveSuite() {
  beforeEach(() => void vi.mocked(updateAsset).mockReset());
  async function syncsArchiveFlags(
    _action: string,
    initialArchived: boolean,
    initialVisibility: sdk.AssetVisibility,
    nextArchived: boolean,
    nextVisibility: sdk.AssetVisibility,
  ) {
    const serverAsset = { isArchived: nextArchived, visibility: nextVisibility } as AssetResponseDto;
    vi.mocked(updateAsset).mockResolvedValue(serverAsset);
    const candidate = { id: '1', isArchived: initialArchived, visibility: initialVisibility } as AssetResponseDto;
    await toggleArchive(candidate);
    expect(candidate.isArchived).toBe(nextArchived);
    expect(candidate.visibility).toBe(nextVisibility);
  }
  it.each([
    ['archiving', false, AssetVisibility.Timeline, true, AssetVisibility.Archive],
    ['unarchiving', true, AssetVisibility.Archive, false, AssetVisibility.Timeline],
  ] as const)('syncs both isArchived and visibility when %s an asset', syncsArchiveFlags);
}
describe('clipboard capability detection', clipboardCapabilitySuite);
describe('toggleArchive state synchronization', toggleArchiveSuite);
describe('ignoreCancelledDownload', () => {
  it('settles quietly when the user cancels a download', async () => {
    const cancelled = Promise.reject(new DOMException('The download was cancelled', 'AbortError'));
    await expect(cancelled.catch(ignoreCancelledDownload)).resolves.toBeUndefined();
  });

  it('passes every other failure on', async () => {
    const failed = Promise.reject(new Error('network'));
    await expect(failed.catch(ignoreCancelledDownload)).rejects.toThrow('network');
  });
});

describe('copyAssetImageToClipboard (FL-83 AL-31)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes the item as a PNG within the click, loading its preview inside the clipboard item', async () => {
    const write = vi.fn(() => Promise.resolve());
    const items: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(data: Record<string, unknown>) {
          items.push(data);
        }
      },
    );
    vi.stubGlobal('navigator', { ...navigator, clipboard: { write } });
    const created: HTMLImageElement[] = [];
    const RealImage = Image;
    vi.stubGlobal(
      'Image',
      class extends RealImage {
        constructor() {
          super();
          created.push(this);
        }
      },
    );

    await copyAssetImageToClipboard('asset-1');

    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(items[0])).toEqual(['image/png']);
    expect(items[0]['image/png']).toBeInstanceOf(Promise);
    expect(created[0].src).toContain('/assets/asset-1/thumbnail');
    expect(created[0].src).toContain('size=preview');
  });
});
