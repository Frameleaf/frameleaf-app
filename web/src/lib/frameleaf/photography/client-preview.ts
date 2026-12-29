import { galleryPreviewSession } from '$lib/frameleaf/photography/workflow-api';
import { withBase } from '$lib/utils/base-path';

/**
 * Opens the shoot's gallery in a new tab as its client sees it; `unpublished` when the server has nothing published
 * to show. The tab opens before the request, or the browser would block it. `isGone`: the page that asked has closed.
 */
export async function openClientPreview(shootId: string, isGone: () => boolean): Promise<'opened' | 'unpublished'> {
  const tab = window.open('about:blank', '_blank');
  if (tab) {
    tab.opener = null;
  }
  try {
    const { session, expiresAt } = await galleryPreviewSession(shootId);
    const url = new URL(withBase(`/photography/gallery/${shootId}`), location.origin);
    url.hash = new URLSearchParams({ preview: session, expires: expiresAt }).toString();
    if (tab && !tab.closed) {
      tab.location.href = url.href;
    } else if (!isGone()) {
      location.assign(url.href);
    }
    return 'opened';
  } catch (error) {
    tab?.close();
    if ((error as { status?: number })?.status === 409) {
      return 'unpublished';
    }
    throw error;
  }
}
