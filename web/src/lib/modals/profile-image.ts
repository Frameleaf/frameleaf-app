const OPAQUE_ALPHA = 255;
const RGBA_STRIDE = 4;
const ALPHA_OFFSET = 3;

/**
 * Decodes an image blob onto an off-screen 2D canvas and reports whether any pixel
 * has an alpha value below full opacity. Always revokes the temporary object URL.
 */
export async function hasTransparentPixels(blob: Blob): Promise<boolean> {
  const objectUrl = URL.createObjectURL(blob);

  try {
    const decodedImage = new Image();
    decodedImage.src = objectUrl;
    await decodedImage.decode();

    const canvas = document.createElement('canvas');
    canvas.width = decodedImage.width;
    canvas.height = decodedImage.height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not get canvas context.');
    }

    ctx.drawImage(decodedImage, 0, 0);
    const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = frame?.data;
    if (!pixels) {
      throw new Error('Could not get image data.');
    }

    for (let offset = ALPHA_OFFSET; offset < pixels.length; offset += RGBA_STRIDE) {
      if (pixels[offset] < OPAQUE_ALPHA) {
        return true;
      }
    }

    return false;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
