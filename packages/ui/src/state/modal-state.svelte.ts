class ModalState {
  #layer = $state(0);

  get layer(): number {
    return this.#layer;
  }

  incrementLayer(): number {
    return ++this.#layer;
  }

  decrementLayer(): number {
    if (this.#layer < 1) {
      throw new Error('Tried to decrement the modal layer <0');
    }
    return --this.#layer;
  }
}

export const modalState = new ModalState();
export const isModalOpen = (): boolean => modalState.layer > 0;
