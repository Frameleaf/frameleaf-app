import { isPendingPlaceholder } from '$lib/utils/pending-placeholder';
import { cancelImageUrl } from '$lib/utils/sw-messaging';

/**
 * Preloads an image URL off-DOM and returns an idempotent cancellation callback.
 * Pending server placeholders are surfaced through `onError` rather than `onLoad`.
 */
export function loadImage(src: string, onLoad: () => void, onError: () => void, onStart?: () => void): () => void {
  onStart?.();

  const img = document.createElement('img');
  let settled = false;

  const teardown = () => {
    if (settled) {
      return;
    }
    settled = true;
    img.removeEventListener('load', onImageLoad);
    img.removeEventListener('error', onImageError);

    try {
      cancelImageUrl(src);
    } finally {
      img.remove();
    }
  };

  const finishWith = (notify: () => void) => {
    if (settled) {
      return;
    }
    teardown();
    notify();
  };

  // Pending placeholder responses indicate server-side rendering is still in progress.
  const onImageLoad = () => finishWith(isPendingPlaceholder(img) ? onError : onLoad);
  const onImageError = () => finishWith(onError);

  img.addEventListener('load', onImageLoad);
  img.addEventListener('error', onImageError);
  img.src = src;

  return teardown;
}

export type LoadImageFunction = typeof loadImage;
