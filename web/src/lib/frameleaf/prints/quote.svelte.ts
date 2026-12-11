import { printsApi, type PrintLine, type PrintQuote } from '$lib/frameleaf/prints/api';

/**
 * Asks the server for a quote a moment after the last change, dropping answers to older questions.
 * Prices, print quality and what can't be printed are always the server's.
 */
export class QuoteRequest {
  value = $state<PrintQuote>();
  failed = $state(false);
  loading = $state(false);
  #timer: ReturnType<typeof setTimeout> | undefined;
  #controller: AbortController | undefined;
  #last = '';

  readonly #delay: number;

  constructor(delay = 250) {
    this.#delay = delay;
  }

  ask(body: { items: PrintLine[]; speedId?: string; country?: string }) {
    const key = JSON.stringify(body);
    if (key === this.#last) {
      return;
    }
    this.#last = key;
    clearTimeout(this.#timer);
    if (body.items.length === 0) {
      this.#controller?.abort();
      this.value = undefined;
      return;
    }
    this.#timer = setTimeout(() => void this.#run(body), this.#delay);
  }

  /** Asks again now, for a retry. */
  retry() {
    const body = this.#last ? (JSON.parse(this.#last) as Parameters<QuoteRequest['ask']>[0]) : undefined;
    this.#last = '';
    if (body) {
      clearTimeout(this.#timer);
      void this.#run(body);
      this.#last = JSON.stringify(body);
    }
  }

  async #run(body: { items: PrintLine[]; speedId?: string; country?: string }) {
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    this.loading = true;
    try {
      const quote = await printsApi.quote(body, controller.signal);
      if (!controller.signal.aborted) {
        this.value = quote;
        this.failed = false;
      }
    } catch {
      if (!controller.signal.aborted) {
        this.failed = true;
      }
    } finally {
      if (this.#controller === controller) {
        this.loading = false;
      }
    }
  }
}
