<script lang="ts">
  import CreatorAvatar from '$lib/components/frameleaf/creators/CreatorAvatar.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { creatorsHref, creatorState } from '$lib/frameleaf/creators';
  import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** The creators you follow, in a row on Everyday's Boards, each with how it stands. */
  onMount(() => void creatorsStore.ensure());
</script>

{#if creatorsStore.following.length > 0}
  <section class="fl2-bd-part">
    <header>
      <h2>{$headingName($t('frameleaf_boards2_following'))}</h2>
      <a class="fl2-bd-text" href={creatorsHref()}>{$t('frameleaf_creators_see_all')}</a>
    </header>
    <ul class="fl2-bd-people">
      {#each creatorsStore.following as creator (creator.id)}
        {@const state = creatorState(creator)}
        <li>
          <a href={creatorsHref({ creator: creator.id })} data-creator-menu={creator.id} draggable="false">
            <CreatorAvatar {creator} size={92} />
            <strong>{creator.name}</strong>
            <small class:is-warn={state === 'attention'} class:is-new={state !== 'attention' && creator.newCount > 0}>
              {state === 'attention'
                ? $t('frameleaf_creators_needs_you')
                : creator.newCount > 0
                  ? $t('frameleaf_creators_new_count', { values: { count: creator.newCount } })
                  : state === 'paused'
                    ? $t('paused')
                    : $t('frameleaf_backup_state_up_to_date')}
            </small>
          </a>
        </li>
      {/each}
    </ul>
  </section>
{/if}
