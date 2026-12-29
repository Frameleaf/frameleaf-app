<script lang="ts">
  import { printsApi } from '$lib/frameleaf/prints/api';
  import type { PrintAddressLookupResponseDto, PrintAddressSearchResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiMagnify } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Finds a delivery address while it is typed (Google Maps, asked by Frameleaf Cloud). The fields below stay
   * editable whatever happens here: a search that fails shows nothing and stops nobody.
   */
  let { countryCode, onSelect }: { countryCode: string; onSelect: (found: PrintAddressLookupResponseDto) => void } =
    $props();

  const uid = $props.id();
  const listId = `${uid}-list`;
  const optionId = (index: number) => `${uid}-option-${index}`;
  const MIN_LETTERS = 3;
  const PAUSE_MS = 250;

  // Not crypto.randomUUID: it is missing on a server opened over plain http.
  const newSession = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

  let query = $state('');
  let suggestions = $state.raw<PrintAddressSearchResponseDto['suggestions']>([]);
  let active = $state(0);
  let session = newSession();
  let turn = 0;
  /** Counted apart from the list's turn: leaving the field hides the list, and an address chosen still fills in. */
  let choice = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = $derived(suggestions.length > 0);

  /** Forgets the list and any answer still on its way. */
  function close() {
    clearTimeout(timer);
    suggestions = [];
    active = 0;
    return ++turn;
  }
  onDestroy(() => {
    close();
    choice++;
  });

  function typed() {
    const mine = close();
    choice++;
    const input = query.trim();
    if (input.length < MIN_LETTERS) {
      return;
    }
    timer = setTimeout(() => {
      void printsApi
        .searchAddresses({ input, countryCode, language: navigator.language, sessionToken: session })
        .then((found) => {
          if (mine === turn) {
            suggestions = found.suggestions;
          }
        })
        .catch(() => {});
    }, PAUSE_MS);
  }

  async function choose(index: number) {
    const chosen = suggestions[index];
    if (!chosen) {
      return;
    }
    close();
    const mine = ++choice;
    query = [chosen.title, chosen.detail].filter(Boolean).join(', ');
    const sessionToken = session;
    session = newSession();
    try {
      // Written the way the country it goes to writes it, whatever the buyer reads: the lab can't use a translated state.
      const { language } = new Intl.Locale('und', { region: countryCode }).maximize();
      const found = await printsApi.lookupAddress({ id: chosen.id, language, sessionToken });
      if (mine === choice) {
        onSelect(found);
      }
    } catch {
      // The fields are there to type in.
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (!open) {
      return;
    }
    switch (event.key) {
      case 'ArrowDown': {
        active = (active + 1) % suggestions.length;
        break;
      }
      case 'ArrowUp': {
        active = (active - 1 + suggestions.length) % suggestions.length;
        break;
      }
      case 'Enter': {
        void choose(active);
        break;
      }
      case 'Escape': {
        close();
        break;
      }
      default: {
        return;
      }
    }
    event.preventDefault();
  }
</script>

<div class="pb-address-search is-wide">
  <label for="{uid}-input">{$t('frameleaf_prints_address_find')}</label>
  <span class="pb-address-search-box">
    <Icon icon={mdiMagnify} size="20" aria-hidden={true} />
    <input
      id="{uid}-input"
      type="text"
      role="combobox"
      autocomplete="off"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={listId}
      aria-activedescendant={open ? optionId(active) : undefined}
      placeholder={$t('frameleaf_prints_address_placeholder')}
      bind:value={query}
      oninput={typed}
      {onkeydown}
      onblur={close}
    />
  </span>
  <div class="pb-address-list" hidden={!open}>
    <ul id={listId} role="listbox" aria-label={$t('frameleaf_prints_address_find')}>
      {#each suggestions as suggestion, index (suggestion.id)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={optionId(index)}
          role="option"
          aria-selected={index === active}
          onpointerdown={(event) => event.preventDefault()}
          onpointermove={() => (active = index)}
          onclick={() => void choose(index)}
        >
          <strong>{suggestion.title}</strong>
          {#if suggestion.detail}<small>{suggestion.detail}</small>{/if}
        </li>
      {/each}
    </ul>
    <!-- Google asks for its name beside its suggestions, untranslated. -->
    <p translate="no">Google Maps</p>
  </div>
</div>
