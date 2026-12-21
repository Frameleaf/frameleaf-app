import '@testing-library/jest-dom/vitest';
import { render, waitFor } from '@testing-library/svelte';
import userEventLib from '@testing-library/user-event';
import * as i18n from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock as apiSdkMock } from '$lib/__mocks__/sdk.mock';
import { renderWithTooltips as mountWithTooltips } from '$tests/helpers';
import { albumFactory as buildAlbum } from '@test-data/factories/album-factory';
import AlbumCardComponent from '../AlbumCard.svelte';

function buildRect(x: number, y: number): DOMRect {
  return { x, y, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) };
}
const loadEnglishLocale = async () => {
  await i18n.init({ fallbackLocale: 'en-US' });
  i18n.register('en-US', () => import('$i18n/en.json'));
  await i18n.waitLocale('en-US');
};
const THUMBNAIL_LESS_CASES = [
  { assetCount: 0, shared: false },
  { assetCount: 0, shared: true },
  { assetCount: 5, shared: false },
  { assetCount: 2, shared: true },
] as const;
const buildFrozenEmptyAlbum = () => Object.freeze(buildAlbum.build({ albumThumbnailAssetId: null }));

function albumCardSuite() {
  const showContextMenu = vi.fn();
  const resetMocks = () => {
    showContextMenu.mockReset();
    apiSdkMock.viewAsset.mockClear();
  };
  beforeAll(loadEnglishLocale);
  beforeEach(resetMocks);
  function verifyFallbackAlbumRow({ assetCount, shared }: { assetCount: number; shared: boolean }) {
    return (async () => {
      const album = buildAlbum.build({ albumThumbnailAssetId: null, shared, assetCount });
      const view = render(AlbumCardComponent, { album, showItemCount: true });
      const cover = view.getByTestId('album-image');
      const title = view.getByTestId('album-name');
      const details = view.getByTestId('album-details');
      expect(cover).toHaveAttribute('src');
      expect(cover).toHaveAttribute('alt', album.albumName);
      await waitFor(() => expect(cover).toHaveAttribute('src'));
      expect(cover).toHaveAttribute('alt', album.albumName);
      expect(apiSdkMock.viewAsset).toHaveBeenCalledTimes(0);
      const expectedSummary = `${assetCount} items${shared ? ' . Shared' : ''}`;
      expect(title).toHaveTextContent(album.albumName);
      expect(details).toHaveTextContent(new RegExp(expectedSummary));
    })();
  }
  function verifyNamedAlbumCard() {
    const album = buildAlbum.build({ shared: false, albumName: 'Autumn Trip', assetCount: 0 });
    const view = render(AlbumCardComponent, { album, showItemCount: true });
    const cover = view.getByTestId('album-image');
    expect(cover).toHaveAttribute('alt', 'Autumn Trip');
    expect(cover).toHaveAttribute('src');
    expect(view.getByTestId('album-name')).toHaveTextContent('Autumn Trip');
    expect(view.getByTestId('album-details')).toHaveTextContent('0 item');
  }
  function verifyOmittedContextMenu() {
    const view = render(AlbumCardComponent, { album: buildFrozenEmptyAlbum() });
    expect(view.queryByTestId('context-button-parent')).not.toBeInTheDocument();
  }
  async function verifyContextMenuCoordinates() {
    const props = { album: buildFrozenEmptyAlbum(), onShowContextMenu: showContextMenu };
    const view = mountWithTooltips(AlbumCardComponent, props);
    const cover = view.getByTestId('album-image');
    await waitFor(() => expect(cover).toHaveAttribute('src'));
    const trigger = view.getByTestId('context-button-parent').firstElementChild!;
    expect(trigger).toBeDefined();
    trigger.getBoundingClientRect = () => buildRect(123, 456);
    const actor = userEventLib.setup();
    await actor.click(trigger);
    expect(showContextMenu).toHaveBeenCalledTimes(1);
    expect(showContextMenu).toHaveBeenCalledWith(expect.objectContaining({ x: 123, y: 456 }));
  }
  function fallbackCoversSuite() {
    it.each(THUMBNAIL_LESS_CASES)(
      'displays fallback cover and details for $assetCount items (shared=$shared)',
      verifyFallbackAlbumRow,
    );
    it('displays album title, cover attributes, and zero-item count', verifyNamedAlbumCard);
  }
  function contextMenuSuite() {
    it('omits the context menu trigger when onShowContextMenu is not passed', verifyOmittedContextMenu);
    it('passes button bounding coordinates to onShowContextMenu when clicked', verifyContextMenuCoordinates);
  }
  describe('fallback covers and item counts', fallbackCoversSuite);
  describe('context menu integration', contextMenuSuite);
}

describe('AlbumCard', albumCardSuite);
