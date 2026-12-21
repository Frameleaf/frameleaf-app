const supportsServiceWorker = globalThis.isSecureContext && 'serviceWorker' in navigator;
const workerContainer = supportsServiceWorker ? navigator.serviceWorker : undefined;

const postWorkerMessage = (payload: { type: 'cancel'; url: string } | { type: 'access' }): void => {
  workerContainer?.controller?.postMessage(payload);
};

export function cancelImageUrl(url: string | undefined | null): void {
  if (!url || !workerContainer) {
    return;
  }
  postWorkerMessage({ type: 'cancel', url });
}

/** FL-1595: notifies the service worker that authorization state changed so cached media URLs revalidate. */
export function reportAccessChange(): void {
  if (!workerContainer) {
    return;
  }
  postWorkerMessage({ type: 'access' });
}
