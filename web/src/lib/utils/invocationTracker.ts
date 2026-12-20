import { handleError } from '$lib/utils/handle-error';

export type InvocationHandle = {
  isStillValid: () => boolean;
  endInvocation: () => void;
};

/**
 * Coordinates overlapping asynchronous operations so stale completions can be ignored
 * while tracking whether the latest request is still in flight.
 */
export class InvocationTracker {
  invocationsStarted = 0;
  invocationsEnded = 0;

  startInvocation(): InvocationHandle {
    const token = ++this.invocationsStarted;

    return {
      isStillValid: () => token === this.invocationsStarted,
      endInvocation: () => {
        if (token > this.invocationsEnded) {
          this.invocationsEnded = token;
        }
      },
    };
  }

  isActive(): boolean {
    return this.invocationsStarted !== this.invocationsEnded;
  }

  async invoke<T>(invocable: () => Promise<T>, localizedMessage: string): Promise<T | undefined> {
    const handle = this.startInvocation();
    try {
      return await invocable();
    } catch (error: unknown) {
      handleError(error, localizedMessage);
      return undefined;
    } finally {
      handle.endInvocation();
    }
  }
}
