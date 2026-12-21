export type SvelteActionReturnType<P> = void | {
  update?: (newParams?: P) => void;
  destroy?: () => void;
};

export type SvelteHTMLActionType<P> = (node: HTMLElement, params?: P) => SvelteActionReturnType<P>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HTMLActionEntry<P = any> = SvelteHTMLActionType<P> | [SvelteHTMLActionType<P>, P];

export type HTMLActionArray = HTMLActionEntry[];

export type SvelteSVGActionType<P> = (node: SVGElement, params?: P) => SvelteActionReturnType<P>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SVGActionEntry<P = any> = SvelteSVGActionType<P> | [SvelteSVGActionType<P>, P];

export type SVGActionArray = SVGActionEntry[];

export type ActionArray = HTMLActionArray | SVGActionArray;

type MountedHandle = SvelteActionReturnType<unknown>;
type ComposedActionFn = (node: HTMLElement & SVGElement, params?: unknown) => MountedHandle;

const mountEntry = (node: HTMLElement | SVGElement, entry: HTMLActionEntry | SVGActionEntry): MountedHandle => {
  const target = node as HTMLElement & SVGElement;
  if (Array.isArray(entry)) {
    const fn = entry[0] as ComposedActionFn;
    return entry.length > 1 ? fn(target, entry[1]) : fn(target);
  }
  const fn = entry as ComposedActionFn;
  return fn(target);
};

/**
 * Composes a fixed-length list of Svelte actions onto a single HTML or SVG node,
 * preserving parameter forwarding, failure rollback, and reentrancy safety.
 */
export function useActions(node: HTMLElement | SVGElement, actions: ActionArray) {
  const mounted: MountedHandle[] = [];
  let disposed = false;
  let destroying = false;

  const teardownAll = () => {
    if (destroying) {
      return;
    }

    disposed = true;
    destroying = true;
    const errors: unknown[] = [];

    try {
      for (let i = 0; i < mounted.length; i++) {
        const handle = mounted[i];
        mounted[i] = undefined;
        try {
          handle?.destroy?.();
        } catch (error) {
          mounted[i] = handle;
          errors.push(error);
        }
      }
    } finally {
      destroying = false;
    }

    if (errors.length > 0) {
      throw errors[0];
    }

    mounted.length = 0;
  };

  try {
    for (const entry of actions ?? []) {
      mounted.push(mountEntry(node, entry));
    }
  } catch (setupError) {
    const failures: unknown[] = [setupError];
    try {
      teardownAll();
    } catch (cleanupError) {
      failures.push(cleanupError);
    }

    if (failures.length > 1) {
      throw new AggregateError(failures, 'Action setup failed and cleanup did not finish.', { cause: setupError });
    }
    throw setupError;
  }

  return {
    update(nextActions: ActionArray) {
      if (disposed) {
        return;
      }

      const incoming = nextActions ?? [];
      if (incoming.length !== mounted.length) {
        throw new Error('You must not change the length of an actions array.');
      }

      for (let i = 0; i < mounted.length && !disposed; i++) {
        const handle = mounted[i];
        if (!handle?.update) {
          continue;
        }

        const entry = incoming[i];
        if (Array.isArray(entry) && entry.length > 1) {
          handle.update(entry[1]);
        } else {
          handle.update();
        }
      }
    },
    destroy() {
      teardownAll();
    },
  };
}
