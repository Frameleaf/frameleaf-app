import { AssetTypeEnum } from '@frameleaf/sdk';
import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { assetFactory } from '@test-data/factories/asset-factory';
import AdaptiveImage from './AdaptiveImage.svelte';

// This checks request/viewport transitions, not physical HDR display correctness.
describe('focused HDR viewing', () => {
  it('retains the accepted image and zoom until the other dynamic range loads', async () => {
    const asset = assetFactory.build({
      originalPath: 'image.heic',
      originalMimeType: 'image/heic',
      type: AssetTypeEnum.Image,
    });
    const reset = vi.spyOn(assetViewerManager, 'resetZoomState');
    try {
      const view = render(AdaptiveImage, { asset, container: { width: 400, height: 400 }, dynamicRange: 'auto' });
      const firstThumbnail = await view.findByTestId('thumbnail');
      await fireEvent.load(firstThumbnail);
      const preview = await view.findByTestId('preview');
      await fireEvent.load(preview);
      const previous = preview.getAttribute('src');
      reset.mockClear();
      await view.rerender({ asset, container: { width: 400, height: 400 }, dynamicRange: 'sdr' });
      expect(reset).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(view.container.querySelector('img[aria-hidden="true"]')?.getAttribute('src')).toBe(previous),
      );
      await waitFor(() => expect(view.getByTestId('thumbnail')).not.toBe(firstThumbnail));
      await fireEvent.load(view.getByTestId('thumbnail'));
      await waitFor(() =>
        expect(
          new URL(view.getByTestId('preview').getAttribute('src')!, 'http://x').searchParams.get('dynamicRange'),
        ).toBe('sdr'),
      );
      const next = view.getByTestId('preview');
      expect(new URL(next.getAttribute('src')!, 'http://x').searchParams.get('dynamicRange')).toBe('sdr');
      await fireEvent.load(next);
      await waitFor(() => expect(view.container.querySelector('img[aria-hidden="true"]')).toBeNull());
      expect(reset).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      reset.mockRestore();
    }
  });

  it('swaps in the HDR copy of a new photo when it is ready, keeping the picture and zoom meanwhile', async () => {
    const imageEncoding = { dynamicRange: 'hdr', gainMap: 'ultra-hdr', reconstructionAvailable: true };
    const renditions = { sdrPreview: true, sdrFullsize: true, hdrPreview: false, hdrFullsize: false };
    const fresh = assetFactory.build({
      type: AssetTypeEnum.Image,
      duration: null,
      imageEncoding,
      imageRenditions: renditions,
    } as never);
    const ready = { ...fresh, imageRenditions: { ...renditions, hdrPreview: true, hdrFullsize: true } };
    const props = { container: { width: 400, height: 400 }, dynamicRange: 'auto' as const };
    const reset = vi.spyOn(assetViewerManager, 'resetZoomState');
    try {
      const view = render(AdaptiveImage, { ...props, asset: fresh });
      const firstThumbnail = await view.findByTestId('thumbnail');
      await fireEvent.load(firstThumbnail);
      const ordinary = await view.findByTestId('preview');
      await fireEvent.load(ordinary);
      const ordinaryUrl = ordinary.getAttribute('src');
      reset.mockClear();

      await view.rerender({ ...props, asset: ready });
      await waitFor(() =>
        expect(view.container.querySelector('img[aria-hidden="true"]')?.getAttribute('src')).toBe(ordinaryUrl),
      );
      await fireEvent.load(view.getByTestId('thumbnail'));
      await waitFor(() => expect(view.getByTestId('preview').getAttribute('src')).not.toBe(ordinaryUrl));
      await fireEvent.load(view.getByTestId('preview'));
      await waitFor(() => expect(view.container.querySelector('img[aria-hidden="true"]')).toBeNull());
      expect(reset).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      reset.mockRestore();
    }
  });
});

describe('holding the full-size requests', () => {
  it('shows the thumbnail and asks for the preview only once the hold is released', async () => {
    const asset = assetFactory.build({ type: AssetTypeEnum.Image });
    const props = { asset, container: { width: 400, height: 400 } };
    const view = render(AdaptiveImage, { ...props, holdFullSize: true });
    await fireEvent.load(await view.findByTestId('thumbnail'));
    await Promise.resolve();
    expect(view.queryByTestId('preview')).toBeNull();

    await view.rerender({ ...props, holdFullSize: false });
    expect(await view.findByTestId('preview')).toBeInTheDocument();
    view.unmount();
  });

  it('asks for the preview as soon as the thumbnail settles when the hold was released first', async () => {
    const asset = assetFactory.build({ type: AssetTypeEnum.Image });
    const props = { asset, container: { width: 400, height: 400 } };
    const view = render(AdaptiveImage, { ...props, holdFullSize: true });
    const thumbnail = await view.findByTestId('thumbnail');
    await view.rerender({ ...props, holdFullSize: false });
    expect(view.queryByTestId('preview')).toBeNull();
    await fireEvent.load(thumbnail);
    expect(await view.findByTestId('preview')).toBeInTheDocument();
    view.unmount();
  });
});

describe('the shape of the picture (FL-2102)', () => {
  it('takes the shape of a saved version, not of the original in the EXIF details', async () => {
    const exifInfo = { exifImageWidth: 4000, exifImageHeight: 3000 };
    const original = assetFactory.build({ type: AssetTypeEnum.Image, width: 4000, height: 3000, exifInfo });
    const container = { width: 400, height: 400 };
    const view = render(AdaptiveImage, { asset: original, container });
    const frame = () => (view.container.querySelector('[style*="width: "]') as HTMLElement).style;
    expect([frame().width, frame().height]).toEqual(['400px', '300px']);
    await view.rerender({ asset: { ...original, width: 1500, height: 3000, thumbhash: 'AAAA' }, container });
    expect([frame().width, frame().height]).toEqual(['200px', '400px']);
  });
});
