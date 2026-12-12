import '@testing-library/jest-dom';
import { init } from 'svelte-i18n';

/**
 * happy-dom has no Web Animations API. This stand-in finishes every animation at once, which is
 * what a unit test wants: Svelte removes an element with an `out:` transition only when the
 * animation's `onfinish` runs, and `animate:` asks an element for its running animations before
 * moving it. So `onfinish` is called in a microtask as soon as it is set, `finished` is already
 * resolved, and `getAnimations()` reports none running.
 *
 * `finishesAtOnce` tells `$lib/frameleaf/motion` `canAnimate()` there is no exit to wait for, so
 * `leave()`, Dialog and Menu close synchronously here, as they do without the API. A spec that
 * wants to observe an exit replaces `animate` with its own double (which has no such mark).
 *
 * A plain function, not `vi.fn()`: a spec's `vi.resetAllMocks()` would otherwise strip the
 * implementation and every later animation (toasts, transitions) would get `undefined` back.
 */
// A finish left over from a spec file whose environment has gone would dispatch an event no document accepts.
const setupDocument = document;
const animateAtOnce = Object.assign(
  function animate(): Animation {
    let handler: ((event: AnimationPlaybackEvent) => void) | null = null;
    return {
      cancel: () => {},
      finish: () => {},
      pause: () => {},
      play: () => {},
      finished: Promise.resolve(),
      ready: Promise.resolve(),
      currentTime: 0,
      playState: 'finished',
      get onfinish() {
        return handler;
      },
      set onfinish(next: ((event: AnimationPlaybackEvent) => void) | null) {
        handler = next;
        if (next) {
          queueMicrotask(() => {
            // eslint-disable-next-line unicorn/no-unnecessary-global-this -- teardown deletes `document`; a bare reference would throw
            if (handler === next && globalThis.document === setupDocument) {
              next({} as AnimationPlaybackEvent);
            }
          });
        }
      },
    } as unknown as Animation;
  },
  { finishesAtOnce: true },
);

const installAnimations = () => {
  Element.prototype.animate = animateAtOnce;
  Element.prototype.getAnimations ??= () => [];
};
installAnimations();

beforeAll(async () => {
  await init({ fallbackLocale: 'dev' });
  // Again for each file: a spec may have replaced `animate` with its own double.
  installAnimations();
});

// A toast's removal timer can outlive its spec file, and its exit transition then runs with no DOM left to read.
// Imported here so it is the manager this spec used; a spec that mocks `@frameleaf/ui` may have none. Only when
// something is still mounted: a spec that never drew anything must not load the UI package for this.
afterAll(async () => {
  if (document.body.childElementCount === 0) {
    return;
  }
  const ui: Partial<typeof import('@frameleaf/ui')> = await import('@frameleaf/ui');
  if ('toastManager' in ui) {
    await ui.toastManager?.unmount?.();
  }
});

if (!('part' in HTMLElement.prototype)) {
  class PartShim {
    declare getAttribute: HTMLElement['getAttribute'];
    declare setAttribute: HTMLElement['setAttribute'];

    get part() {
      const getParts = () => new Set((this.getAttribute('part') ?? '').split(/\s+/).filter(Boolean));
      const setParts = (parts: Set<string>) => this.setAttribute('part', [...parts].join(' '));

      return {
        add: (...tokens: string[]) => {
          const parts = getParts();
          for (const token of tokens) {
            parts.add(token);
          }
          setParts(parts);
        },
        remove: (...tokens: string[]) => {
          const parts = getParts();
          for (const token of tokens) {
            parts.delete(token);
          }
          setParts(parts);
        },
        contains: (token: string) => getParts().has(token),
      };
    }
  }

  const partDescriptor = Object.getOwnPropertyDescriptor(PartShim.prototype, 'part');
  if (partDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'part', { configurable: true, get: partDescriptor.get });
  }
}

Object.defineProperty(globalThis, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(function (query) {
    return {
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }),
});

// happy-dom's `:checked` never matches a selected <option>, and Svelte's `bind:value` on a
// <select> reads the chosen option through `select.querySelector(':checked')`, so every bound
// select would read back its first option. Answer that one query from the element's real
// selectedness; every other selector goes to happy-dom unchanged.
const nativeSelectQuery = HTMLSelectElement.prototype.querySelector;
const nativeSelectQueryAll = HTMLSelectElement.prototype.querySelectorAll;
HTMLSelectElement.prototype.querySelector = function (this: HTMLSelectElement, selector: string) {
  if (selector === ':checked') {
    return [...this.options].find((option) => option.selected) ?? null;
  }
  return nativeSelectQuery.call(this, selector);
} as typeof HTMLSelectElement.prototype.querySelector;
HTMLSelectElement.prototype.querySelectorAll = function (this: HTMLSelectElement, selector: string) {
  if (selector === ':checked') {
    return [...this.options].filter((option) => option.selected) as unknown as NodeListOf<HTMLOptionElement>;
  }
  return nativeSelectQueryAll.call(this, selector);
} as typeof HTMLSelectElement.prototype.querySelectorAll;

// FL-1802: lists kept for the session (the tags, the filter panel's vocabularies) never carry from one
// test to the next. Imported lazily on first test, not at the top, so a spec's own module mocks are
// in place first, then reused for the rest of the file.
let resetSessionCachesFn: (() => void) | undefined;
beforeEach(async () => {
  resetSessionCachesFn ??= (await import('$lib/frameleaf/session-cache')).resetSessionCaches;
  resetSessionCachesFn();
});
