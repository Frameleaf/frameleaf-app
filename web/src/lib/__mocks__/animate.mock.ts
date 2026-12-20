import { tick } from 'svelte';
import { vi } from 'vitest';

const buildStubAnimation = (): Animation => {
  let finishHandler: (() => void) | null = null;
  let currentState: AnimationPlayState = 'running';

  void tick().then(() => {
    finishHandler?.();
  });

  const handle = {
    get playState(): AnimationPlayState {
      return currentState;
    },
    set playState(nextState: AnimationPlayState) {
      currentState = nextState;
    },
    get onfinish(): (() => void) | null {
      return finishHandler;
    },
    set onfinish(callback: (() => void) | null) {
      finishHandler = callback;
    },
    cancel(): void {
      finishHandler = null;
    },
    pause(): void {
      currentState = 'paused';
    },
    play(): void {
      currentState = 'running';
    },
    finish(): void {
      currentState = 'finished';
      finishHandler?.();
    },
  };

  return handle as unknown as Animation;
};

export const getAnimateMock = () => vi.fn<typeof Element.prototype.animate>(() => buildStubAnimation());
