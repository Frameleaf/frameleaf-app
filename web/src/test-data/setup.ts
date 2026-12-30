import '@testing-library/jest-dom';
import { init } from 'svelte-i18n';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';

// Snapshot the setup document so microtasks queued by finished specs never fire against a torn-down environment.
const boundDocument = document;

const noop = () => {};

/**
 * Synchronous-completion Web Animations stand-in for happy-dom.
 *
 * `finishesAtOnce` signals `$lib/frameleaf/motion` (`canAnimate()`) that exit transitions resolve
 * without waiting on frames, while `onfinish` still fires in a microtask so Svelte `out:` transitions
 * detach nodes cleanly. Kept as a plain function (not `vi.fn()`) so `vi.resetAllMocks()` cannot clear it.
 */
const instantAnimate = Object.assign(
  function instantAnimate(): Animation {
    let finishCallback: ((event: AnimationPlaybackEvent) => void) | null = null;

    return {
      cancel: noop,
      finish: noop,
      pause: noop,
      play: noop,
      finished: Promise.resolve(),
      ready: Promise.resolve(),
      currentTime: 0,
      playState: 'finished',
      get onfinish() {
        return finishCallback;
      },
      set onfinish(callback: ((event: AnimationPlaybackEvent) => void) | null) {
        finishCallback = callback;
        if (!callback) {
          return;
        }
        queueMicrotask(() => {
          // eslint-disable-next-line unicorn/no-unnecessary-global-this -- teardown deletes `document`; a bare reference throws
          if (finishCallback === callback && globalThis.document === boundDocument) {
            callback({} as AnimationPlaybackEvent);
          }
        });
      },
    } as unknown as Animation;
  },
  { finishesAtOnce: true },
);

const installAnimationStandIn = (): void => {
  Element.prototype.animate = instantAnimate;
  Element.prototype.getAnimations ??= () => [];
};

const createPartTokenList = (element: HTMLElement) => {
  const readTokens = (): Set<string> => new Set((element.getAttribute('part') ?? '').split(/\s+/).filter(Boolean));
  const writeTokens = (tokens: Set<string>): void => {
    element.setAttribute('part', [...tokens].join(' '));
  };

  return {
    add(...tokens: string[]): void {
      const current = readTokens();
      for (const token of tokens) {
        current.add(token);
      }
      writeTokens(current);
    },
    remove(...tokens: string[]): void {
      const current = readTokens();
      for (const token of tokens) {
        current.delete(token);
      }
      writeTokens(current);
    },
    contains(token: string): boolean {
      return readTokens().has(token);
    },
  };
};

const installPartTokenListPolyfill = (): void => {
  if ('part' in HTMLElement.prototype) {
    return;
  }

  Object.defineProperty(HTMLElement.prototype, 'part', {
    configurable: true,
    get(this: HTMLElement) {
      return createPartTokenList(this);
    },
  });
};

const createMediaQueryList = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  dispatchEvent: vi.fn(),
});

const installMatchMediaStub = (): void => {
  Object.defineProperty(globalThis, 'matchMedia', {
    writable: true,
    value: vi.fn((query: string) => createMediaQueryList(query)),
  });
};

// happy-dom does not match selected `<option>` elements with `:checked`, which Svelte `bind:value`
// queries on `<select>`. Resolve `:checked` from real option selection and delegate all other selectors.
const patchSelectCheckedSelector = (): void => {
  const baseQuerySelector = HTMLSelectElement.prototype.querySelector;
  const baseQuerySelectorAll = HTMLSelectElement.prototype.querySelectorAll;

  HTMLSelectElement.prototype.querySelector = function (this: HTMLSelectElement, selector: string) {
    if (selector === ':checked') {
      return [...this.options].find((option) => option.selected) ?? null;
    }
    return baseQuerySelector.call(this, selector);
  } as typeof HTMLSelectElement.prototype.querySelector;

  HTMLSelectElement.prototype.querySelectorAll = function (this: HTMLSelectElement, selector: string) {
    if (selector === ':checked') {
      return [...this.options].filter((option) => option.selected) as unknown as NodeListOf<HTMLOptionElement>;
    }
    return baseQuerySelectorAll.call(this, selector);
  } as typeof HTMLSelectElement.prototype.querySelectorAll;
};

// FL-2499: most specs describe the classic look, so it is this browser's choice unless a spec makes another one.
localStorage.setItem('frameleaf-look', 'original everyday');

installAnimationStandIn();
installPartTokenListPolyfill();
installMatchMediaStub();
patchSelectCheckedSelector();

beforeAll(async () => {
  await init({ fallbackLocale: 'dev' });
  // Re-apply per test file in case an earlier spec replaced `Element.prototype.animate`.
  installAnimationStandIn();
});

// FL-1802: isolate session-scoped caches between tests; imported dynamically so spec mocks apply first.
beforeEach(async () => {
  const { resetSessionCaches } = await import('$lib/frameleaf/session-cache');
  resetSessionCaches();
});

// Tear down any mounted toast host before the DOM disappears without eagerly loading `@frameleaf/ui` for non-DOM specs.
afterAll(async () => {
  if (document.body.childElementCount === 0) {
    return;
  }
  const uiPackage: Partial<typeof import('@frameleaf/ui')> = await import('@frameleaf/ui');
  if ('toastManager' in uiPackage) {
    await uiPackage.toastManager?.unmount?.();
  }
});
