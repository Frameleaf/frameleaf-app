import { untrack } from 'svelte';

type EventsBase = Record<string, unknown[]>;
type MaybePromise<T> = Promise<T> | T;

export type EventMap<E extends EventsBase> = { [K in keyof E]?: EventCallback<E, K> };
export type EventCallback<E extends EventsBase, T extends keyof E> = (...args: E[T]) => MaybePromise<unknown>;
export type EventItem<E extends EventsBase, T extends keyof E = keyof E> = {
  id: number;
  event: T;
  callback: EventCallback<E, T>;
};

let subscriptionSequence = 1;

export class BaseEventManager<Events extends EventsBase> {
  #registry = new Map<keyof Events, readonly EventItem<Events>[]>();
  // Coarse Svelte 5 reactive counter shared across listener queries and mutations.
  #version = $state.raw(0);

  on(subscriptions: EventMap<Events>): () => void {
    // Capture all own enumerable entries up front so getters are evaluated before registration mutates state.
    const captured = Object.entries(subscriptions) as Array<
      [keyof Events, EventCallback<Events, keyof Events> | undefined]
    >;
    const registered: EventItem<Events>[] = [];

    for (const [event, callback] of captured) {
      if (!callback) {
        continue;
      }
      registered.push(this.#subscribe(event, callback));
    }

    return () => {
      for (const entry of registered) {
        this.#unsubscribe(entry);
      }
    };
  }

  emit<T extends keyof Events>(event: T, ...params: Events[T]): void {
    const snapshot = this.#readListeners(event);
    for (const entry of snapshot) {
      const handler = entry.callback as EventCallback<Events, T>;
      void handler(...params);
    }
  }

  hasListeners<T extends keyof Events>(event: T): boolean {
    void this.#version;
    return this.#registry.has(event);
  }

  #subscribe(event: keyof Events, callback: EventCallback<Events, keyof Events>): EventItem<Events> {
    const entry: EventItem<Events> = { id: subscriptionSequence++, event, callback };
    const existing = this.#registry.get(event);
    this.#registry.set(event, existing ? [...existing, entry] : [entry]);
    this.#version = untrack(() => this.#version + 1);
    return entry;
  }

  #unsubscribe(target: EventItem<Events>): void {
    const current = this.#registry.get(target.event);
    if (current) {
      const next = current.filter((item) => item.id !== target.id);
      if (next.length > 0) {
        this.#registry.set(target.event, next);
      } else {
        this.#registry.delete(target.event);
      }
    }
    this.#version = untrack(() => this.#version + 1);
  }

  #readListeners<T extends keyof Events>(event: T): readonly EventItem<Events>[] {
    void this.#version;
    return this.#registry.get(event) ?? [];
  }
}
