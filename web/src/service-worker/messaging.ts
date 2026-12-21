/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { handleAccessChange, handleCancel } from './request';

const worker = globalThis as unknown as ServiceWorkerGlobalScope;

const parseSameOriginUrl = (rawUrl: string): URL | undefined => {
  try {
    const resolved = new URL(rawUrl, worker.location.origin);
    return resolved.origin === worker.location.origin ? resolved : undefined;
  } catch {
    return undefined;
  }
};

const onWorkerMessage = (event: ExtendableMessageEvent): void => {
  if (!event.source || !event.data || typeof event.data !== 'object') {
    return;
  }

  const message = event.data as { type?: unknown; url?: unknown };
  if (message.type === 'access') {
    handleAccessChange();
    return;
  }

  if (message.type !== 'cancel' || typeof message.url !== 'string' || !message.url) {
    return;
  }

  const targetUrl = parseSameOriginUrl(message.url);
  if (targetUrl) {
    handleCancel(targetUrl);
  }
};

export const installMessageListener = (): void => {
  worker.addEventListener('message', onWorkerMessage);
};
