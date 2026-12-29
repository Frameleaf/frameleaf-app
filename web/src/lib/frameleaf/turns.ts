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
