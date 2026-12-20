<script module lang="ts">
  export type Rating = -1 | 1 | 2 | 3 | 4 | 5 | null;
</script>

<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiStar, mdiStarOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { focusOutside } from '$lib/actions/focus-outside';
  import { shortcuts } from '$lib/actions/shortcut';
  import { generateId } from '$lib/utils/generate-id';

  interface Props {
    count?: number;
    rating: Rating;
    readOnly?: boolean;
    onRating: (rating: Rating) => void | undefined;
  }

  const DEBOUNCE_MS = 300;

  let { count = 5, rating, readOnly = false, onRating }: Props = $props();

  let selectedRating = $derived(rating);
  let hoveredRating = $state<Rating>(null);
  let focusedRating = $state<Rating>(null);
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;

  const groupId = generateId();

  $effect(() => () => {
    clearTimeout(pendingTimer);
  });

  const commitRating = (nextRating: Rating) => {
    if (readOnly || nextRating === rating) {
      return;
    }
    selectedRating = nextRating;
    onRating(nextRating);
  };

  const scheduleRatingChange = (nextRating: Rating) => {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      commitRating(nextRating);
    }, DEBOUNCE_MS);
  };

  const updateHover = (value: Rating) => {
    if (!readOnly) {
      hoveredRating = value;
    }
  };

  const clearInteractionState = () => {
    hoveredRating = null;
    focusedRating = null;
  };
</script>

<!-- svelte-ignore a11y_mouse_events_have_key_events -->
<fieldset
  class="w-fit cursor-default text-primary"
  onmouseleave={() => updateHover(null)}
  use:focusOutside={{ onFocusOut: clearInteractionState }}
  use:shortcuts={[
    { shortcut: { key: 'ArrowLeft' }, preventDefault: false, onShortcut: (event) => event.stopPropagation() },
    { shortcut: { key: 'ArrowRight' }, preventDefault: false, onShortcut: (event) => event.stopPropagation() },
  ]}
>
  <legend class="sr-only">{$t('rating')}</legend>
  <div class="flex flex-row" data-testid="star-container">
    {#each { length: count } as _, index (index)}
      {@const starValue = (index + 1) as Rating}
      {@const activeLevel = hoveredRating ?? selectedRating ?? 0}
      {@const filled = activeLevel >= index + 1}
      {@const inputId = `${groupId}-${index + 1}`}
      <!-- svelte-ignore a11y_mouse_events_have_key_events -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <label
        for={inputId}
        class:cursor-pointer={!readOnly}
        class:ring-2={focusedRating === starValue}
        class:filled
        onmouseover={() => updateHover(starValue)}
        tabindex={-1}
        data-testid="star"
      >
        <span class="sr-only">{$t('rating_count', { values: { count: index + 1 } })}</span>
        <Icon icon={filled ? mdiStar : mdiStarOutline} size="1.5em" aria-hidden />
      </label>
      <input
        type="radio"
        name="stars"
        value={index + 1}
        id={inputId}
        bind:group={selectedRating}
        disabled={readOnly}
        onfocus={() => (focusedRating = starValue)}
        onchange={() => scheduleRatingChange(starValue)}
        class="sr-only"
      />
    {/each}
  </div>
</fieldset>
