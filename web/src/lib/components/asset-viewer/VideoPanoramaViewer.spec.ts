import { AssetTypeEnum } from '@frameleaf/sdk';
import { render, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { assetFactory } from '@test-data/factories/asset-factory';
import VideoPanoramaViewer from './VideoPanoramaViewer.svelte';

const mocks = vi.hoisted(() => ({
  constructed: vi.fn(),
  destroyed: vi.fn(),
}));

vi.mock('@photo-sphere-viewer/core', () => ({
  EquirectangularAdapter: class {},
  Viewer: class {
    state = { textureData: null };
    getPlugin() {
      return { setResolution: vi.fn(), getMarkers: () => [], removeMarkers: vi.fn() };
    }
    addEventListener = vi.fn();
    removeEventListener = vi.fn();
    animate = vi.fn(() => ({ cancel: vi.fn() }));
    getZoomLevel = vi.fn(() => 50);
    destroy = mocks.destroyed;
    constructor(opts: unknown) {
      mocks.constructed(opts);
    }
  },
  events: {
    ReadyEvent: { type: 'Ready' },
    PositionUpdatedEvent: { type: 'PositionUpdated' },
    SizeUpdatedEvent: { type: 'SizeUpdated' },
    ZoomUpdatedEvent: { type: 'ZoomUpdated' },
    RenderEvent: { type: 'Render' },
  },
}));
vi.mock('@photo-sphere-viewer/core/index.css', () => ({}));
vi.mock('@photo-sphere-viewer/markers-plugin', () => ({ MarkersPlugin: class {} }));
vi.mock('@photo-sphere-viewer/markers-plugin/index.css', () => ({}));
vi.mock('@photo-sphere-viewer/resolution-plugin', () => ({ ResolutionPlugin: class {} }));
vi.mock('@photo-sphere-viewer/settings-plugin', () => ({ SettingsPlugin: class {} }));
vi.mock('@photo-sphere-viewer/settings-plugin/index.css', () => ({}));
vi.mock('@photo-sphere-viewer/equirectangular-video-adapter', () => ({
  EquirectangularVideoAdapter: class {},
}));
vi.mock('@photo-sphere-viewer/video-plugin', () => ({
  VideoPlugin: class {},
}));
vi.mock('@photo-sphere-viewer/video-plugin/index.css', () => ({}));

describe('VideoPanoramaViewer', () => {
  it('remounts PhotoSphereViewerAdapter when switching between 360° videos', async () => {
    mocks.constructed.mockClear();
    mocks.destroyed.mockClear();
    const first = assetFactory.build({ id: 'pano-video-1', type: AssetTypeEnum.Video });
    const second = assetFactory.build({ id: 'pano-video-2', type: AssetTypeEnum.Video });

    const { rerender, unmount } = render(VideoPanoramaViewer, { asset: first });
    await waitFor(() => expect(mocks.constructed).toHaveBeenCalledTimes(1));
    expect(mocks.destroyed).toHaveBeenCalledTimes(0);

    await rerender({ asset: second });
    await waitFor(() => expect(mocks.constructed).toHaveBeenCalledTimes(2));
    expect(mocks.destroyed).toHaveBeenCalledTimes(1);

    unmount();
    expect(mocks.destroyed).toHaveBeenCalledTimes(2);
  });
});
