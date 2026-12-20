import type { ArgOf, EmitEvent } from 'src/repositories/event.repository.js';

type FallibleEmitEvent = {
  [K in EmitEvent]: ArgOf<K> extends { error?: string } ? K : never;
}[EmitEvent];

type PendingSlot<T extends FallibleEmitEvent> = PromiseWithResolvers<ArgOf<T>> & {
  timer: NodeJS.Timeout;
};

export class PendingEvents<T extends FallibleEmitEvent> {
  private readonly slots = new Map<string, PendingSlot<T>>();
  private readonly timeoutMs: number;

  constructor({ timeoutMs }: { timeoutMs: number }) {
    this.timeoutMs = timeoutMs;
  }

  wait(key: string, request?: (isPending: () => boolean) => void | Promise<void>): Promise<ArgOf<T>> {
    const active = this.slots.get(key);
    if (active) {
      return active.promise;
    }

    const deferred = Promise.withResolvers<ArgOf<T>>();
    const timer = setTimeout(() => {
      this.complete(key, { error: 'Request timed out' });
    }, this.timeoutMs);

    const slot: PendingSlot<T> = { ...deferred, timer };
    this.slots.set(key, slot);

    if (request) {
      const stillActive = () => this.slots.get(key) === slot;
      const failSlot = (reason: unknown) => {
        if (!stillActive()) {
          return;
        }
        clearTimeout(slot.timer);
        this.slots.delete(key);
        slot.reject(reason);
      };

      try {
        const result = request(stillActive);
        if (result) {
          void result.catch(failSlot);
        }
      } catch (error) {
        failSlot(error);
      }
    }

    return deferred.promise;
  }

  complete(key: string, value: ArgOf<T> | { error: string }): void {
    const slot = this.slots.get(key);
    if (!slot) {
      return;
    }

    clearTimeout(slot.timer);
    this.slots.delete(key);

    if ('error' in value) {
      slot.reject(new Error(value.error));
    } else {
      slot.resolve(value);
    }
  }

  rejectByPrefix(prefix: string, error: string): void {
    for (const key of this.slots.keys()) {
      if (key.startsWith(prefix)) {
        this.complete(key, { error });
      }
    }
  }
}
