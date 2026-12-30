<script lang="ts">
  import PageCover from '$lib/components/frameleaf/look2/PageCover.svelte';
  import { lockedRulesFrom, type LockedRuleField } from '$lib/frameleaf/locked-rules';
  import { personCover, type PersonCover } from '$lib/frameleaf/person-cover';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { getMyPreferences } from '@frameleaf/sdk';
  import { untrack, type Snippet } from 'svelte';

  /**
   * The top of a person's or pet's page in Everyday (FL-2499): one of their photos behind the top bar and the
   * sidebar, and over it the page's own header. The page keeps the photo, so it stays from one tab to the next.
   */
  interface Props {
    id: string;
    /** Whose page this is, as the Locked rules name them. */
    rule: Extract<LockedRuleField, 'personIds' | 'petIds'>;
    name: string;
    /** The photos on the page; none below another tab. */
    manager?: TimelineManager;
    featuredAssetId: string | null | undefined;
    cover: PersonCover | null;
    children: Snippet;
  }
  let { id, rule, name, manager, featuredAssetId, cover = $bindable(), children }: Props = $props();

  /**
   * Someone Locked has no cover at all while the PIN is open. Their photos say so themselves (`hiddenByRules`), but
   * not the ones other people own, so the rules are asked. Until they answer no photo is chosen, nor if they fail to.
   */
  let isLocked = $state<boolean>();
  $effect(() => {
    void sessionAccess.isElevated;
    const [asked, field] = [id, rule];
    let current = true;
    isLocked = undefined;
    void getMyPreferences()
      .then((preferences) => lockedRulesFrom(preferences)[field].includes(asked))
      .catch(() => true)
      .then((locked) => {
        if (current) {
          isLocked = locked;
        }
      });
    return () => (current = false);
  });

  let elevated = false;
  $effect(() => {
    const closed = elevated && !sessionAccess.isElevated;
    elevated = sessionAccess.isElevated;
    // Once the PIN is given up the photo may no longer be shown: only the page's own photos can tell.
    const current = closed || isLocked ? null : untrack(() => cover);
    cover =
      isLocked === false && manager?.isInitialized ? personCover(manager.months, featuredAssetId, current) : current;
  });
</script>

<div class="fl2-person-cover">
  <PageCover assetId={cover?.id} title={name} heading={children} fitted />
</div>
