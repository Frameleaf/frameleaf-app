import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { QueryParameter } from '$lib/constants';
import { handlePromiseError } from '$lib/utils';

class AccordionManager {
  // Derive from `page.url` lazily because route state is populated after singleton construction.
  #queryParams = $derived(new SvelteURLSearchParams(page.url.searchParams.toString()));
  #openKeys = $derived.by(() => {
    const raw = this.#queryParams.get(QueryParameter.IS_OPEN);
    return new SvelteSet(raw ? raw.split(' ').filter(Boolean) : undefined);
  });

  isOpen(key: string): boolean {
    return this.#openKeys.has(key);
  }

  open(key: string): void {
    this.#openKeys.add(key);
    this.#syncQueryParams();
  }

  close(key: string): void {
    this.#openKeys.delete(key);
    this.#syncQueryParams();
  }

  #syncQueryParams(): void {
    if (this.#openKeys.size === 0) {
      this.#queryParams.delete(QueryParameter.IS_OPEN);
    } else {
      this.#queryParams.set(QueryParameter.IS_OPEN, [...this.#openKeys].join(' '));
    }

    handlePromiseError(goto(`?${this.#queryParams.toString()}`, { replace: true, reset: false }));
  }
}

export const accordionManager = new AccordionManager();
