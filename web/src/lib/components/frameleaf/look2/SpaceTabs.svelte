<script lang="ts">
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import { LOOK2_SPACE_PANELS, type SpacePanel } from '$lib/frameleaf/shared-space';
  import { t } from 'svelte-i18n';

  /** The seven parts of a shared space in Frameleaf 2.0 (FL-2499); what a choice opens is the page's to say. */
  interface Props {
    panel: SpacePanel;
    /** How much happened since this member last marked the space seen, e.g. "3" or "99+". */
    unread?: string;
    onChoose: (panel: string) => void;
  }

  let { panel, unread, onChoose }: Props = $props();

  const LABELS = {
    timeline: 'frameleaf_spaces_panel_timeline',
    albums: 'frameleaf_spaces_panel_albums',
    people: 'frameleaf_spaces_panel_people',
    places: 'frameleaf_spaces_panel_places',
    comments: 'frameleaf_spaces_panel_comments',
    activity: 'activity',
    members: 'frameleaf_spaces_panel_members',
  } as const satisfies Record<SpacePanel, string>;
  const options = $derived(
    LOOK2_SPACE_PANELS.map((value) => ({
      value,
      label: $t(LABELS[value]),
      hint: value === 'activity' ? unread : undefined,
    })),
  );

  // The tabs do not fit a phone's width: the row scrolls sideways, and the chosen one stays in sight.
  let row = $state<HTMLElement>();
  let width = $state(0);
  $effect(() => {
    void panel;
    const chosen = width > 0 && row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (row && chosen) {
      row.scrollLeft +=
        chosen.getBoundingClientRect().x - row.getBoundingClientRect().x - (width - chosen.offsetWidth) / 2;
    }
  });
</script>

<div class="fl2-sp-tabs" bind:this={row} bind:clientWidth={width}>
  <SegmentedControl label={$t('frameleaf_spaces_panels')} {options} value={panel} onChange={onChoose} />
</div>
