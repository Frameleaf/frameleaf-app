/**
 * Answers do not always come back in the order they were asked for. Take a turn before asking; the answer is used only
 * if no later one was used first. `forget` makes everything asked so far old: something changed since, or the account did.
 */
export class Turns {
  #asked = 0;
  #used = 0;

  /** Returns whether this answer is still news. Ask once, when it is about to be used. */
  take() {
    const mine = ++this.#asked;
    return () => {
      if (mine <= this.#used) {
        return false;
      }
      this.#used = mine;
      return true;
    };
  }

  forget() {
    this.#used = this.#asked;
  }
}

/**
 * Ask something a server announces often, such as on every uploaded photo, without requests piling up. A browser opens
 * about six connections to a server over plain HTTP: six slow answers and nothing else, uploads included, gets through.
 * Calls made while one is being answered become a single one after it, so the last change is never missed.
 */
export const oneAtATime = (ask: () => Promise<void>) => {
  let asking = false;
  let again = false;
  return async () => {
    again = true;
    if (asking) {
      return;
    }
    asking = true;
    try {
      while (again) {
        again = false;
        await ask();
      }
    } finally {
      asking = false;
    }
  };
};
