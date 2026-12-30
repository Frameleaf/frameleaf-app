<script lang="ts">
  /**
   * People › Family tree (FL-981), as `FamilyTreePage` in the prototype's FamilyArchive.jsx: generations are rows
   * ("Parents", "Your generation", "Children"), partners sit side by side with a line between them, and lines run
   * from parents down to their children. The card of the person the tree starts from is outlined; a card opens
   * that person.
   *
   * The server sends who is in the tree and in which generation (`GET /people/family-tree`); where each card and
   * line goes is `layoutFamilyTree`. The tree can be dragged, zoomed (pinch, Ctrl + wheel or the buttons) and
   * walked with the arrow keys, and it prints on its own.
   *
   * Importing and exporting family tree files is FL-985: its two buttons go in `.ft-toolbar`, and the empty
   * state's second button in `secondaryAction`.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import AddRelationshipDialog from '$lib/components/frameleaf/people/AddRelationshipDialog.svelte';
  import GedcomImportDialog from '$lib/components/frameleaf/people/GedcomImportDialog.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import PersonPicker from '$lib/components/frameleaf/people/PersonPicker.svelte';
  import { downloadFamilyTreeGedcom } from '$lib/frameleaf/gedcom';
  import {
    FAMILY_TREE_DESKTOP,
    FAMILY_TREE_PHONE,
    familyTreeNeighbour,
    familyTreeRelations,
    layoutFamilyTree,
    type FamilyTreeDirection,
    type FamilyTreeRelation,
  } from '$lib/frameleaf/family-tree-layout';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { lifespan } from '$lib/frameleaf/people';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { Route } from '$lib/route';
  import { getFamilyTree, type FamilyTreeNodeDto, type FamilyTreeResponseDto } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountOutline,
    mdiAccountSwitchOutline,
    mdiArrowLeft,
    mdiFamilyTree,
    mdiFileExportOutline,
    mdiFileImportOutline,
    mdiFitToScreenOutline,
    mdiMinus,
    mdiPlus,
    mdiPrinterOutline,
  } from '@mdi/js';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    /** The person the tree starts from (the page's `?root=`); without it, the person who is the caller. */
    rootId?: string;
    /** Someone else was chosen to start the tree from. */
    onRootChange?: (personId: string) => void;
  }

  let { rootId, onRootChange }: Props = $props();

  const MIN_ZOOM = 0.2;
  const MAX_ZOOM = 2;
  /** The room around the tree inside its frame, and the column the generation names take on a wide screen. */
  const EDGE = 24;
  const LABEL_COLUMN = 164;
  /** Narrower than this, the frame gets the phone layout of the mock. */
  const PHONE_WIDTH = 640;
  /** The printable area of an upright A4 or Letter page at the browser's default margins, in CSS pixels. */
  const PRINT_PAGE = { width: 680, height: 940 };
  const PRINT_CLASS = 'fl-family-tree-printing';

  let tree = $state<FamilyTreeResponseDto>();
  let loadFailed = $state(false);
  let picking = $state(false);
  let importing = $state(false);
  let exporting = $state(false);
  let request = 0;

  const exportGedcom = async () => {
    if (exporting) {
      return;
    }
    exporting = true;
    try {
      await downloadFamilyTreeGedcom();
    } catch {
      toastManager.danger($t('frameleaf_gedcom_export_failed'));
    } finally {
      exporting = false;
    }
  };

  let viewport = $state<HTMLElement>();
  let frameWidth = $state(0);
  let frameHeight = $state(0);
  let view = $state({ x: 0, y: 0, k: 1 });
  /** The tree the view was last placed for, so a resize or a redraw does not undo the person's own panning. */
  let placedFor: FamilyTreeResponseDto | undefined;
  let activeId = $state<string>();
  let dragging = $state(false);
  let printScale = $state(1);

  const load = async (root: string | undefined) => {
    const current = ++request;
    loadFailed = false;
    try {
      let loaded: FamilyTreeResponseDto;
      try {
        loaded = await getFamilyTree({ rootId: root });
      } catch (error) {
        // a person who is gone, or an address that never named one: the tree the page opens with
        const status = (error as { status?: number }).status;
        if (!root || (status !== 404 && status !== 400)) {
          throw error;
        }
        loaded = await getFamilyTree({});
      }
      if (current === request) {
        tree = loaded;
      }
    } catch {
      if (current === request) {
        loadFailed = true;
      }
    }
  };

  $effect(() => {
    const root = rootId;
    untrack(() => void load(root));
  });

  const phone = $derived(frameWidth > 0 && frameWidth < PHONE_WIDTH);
  const nodes = $derived(tree?.nodes ?? []);
  const byId = $derived(new Map(nodes.map((node) => [node.id, node])));
  const root = $derived(tree?.rootId ? byId.get(tree.rootId) : undefined);
  /** One person and nobody related to them is not a tree yet. */
  const hasTree = $derived(!!tree && !!root && tree.edges.length > 0);

  const years = (node: FamilyTreeNodeDto) => {
    const span = lifespan(node.birthDate, node.deathDate);
    if (span?.born) {
      return span.years;
    }
    if (span) {
      return $t('frameleaf_family_tree_died', { values: { year: span.years } });
    }
    const born = /^\d{4}/.exec(node.birthDate ?? '')?.[0];
    return born ? $t('frameleaf_family_tree_born', { values: { year: born } }) : '';
  };
  const hasDates = $derived(nodes.some((node) => node.birthDate || node.deathDate));

  const options = $derived.by(() => {
    const base = phone ? FAMILY_TREE_PHONE : FAMILY_TREE_DESKTOP;
    // a third line under the name, only when someone has a date to show on it
    return hasDates ? { ...base, cardHeight: base.cardHeight + 20 } : base;
  });
  const layout = $derived(layoutFamilyTree(nodes, tree?.edges ?? [], options));
  const cardOf = $derived(new Map(layout.cards.map((card) => [card.id, card])));
  const relations = $derived(
    tree?.rootId ? familyTreeRelations(tree.rootId, nodes, tree.edges) : new Map<string, FamilyTreeRelation>(),
  );

  const nameOf = (node: FamilyTreeNodeDto) => node.name.trim() || $t('unnamed_person');
  const relationOf = (node: FamilyTreeNodeDto): string => {
    if (node.id === tree?.selfId) {
      return $t('frameleaf_family_tree_you');
    }
    const relation = relations.get(node.id);
    switch (relation) {
      case 'mother':
      case 'father':
      case 'parent':
      case 'child':
      case 'partner':
      case 'sibling': {
        return $t(`frameleaf_people_family_relation_${relation}`);
      }
      case 'grandparent':
      case 'grandchild':
      case 'family': {
        return $t(`frameleaf_family_tree_relation_${relation}`);
      }
      default: {
        // the person the tree starts from, when they are not the caller: their name says it
        return '';
      }
    }
  };
  /** "Open Margaret, Mother, 1950 – 2020": what a screen reader says for a card. */
  const cardLabel = (node: FamilyTreeNodeDto) =>
    [
      node.personId ? $t('frameleaf_family_tree_open', { values: { name: nameOf(node) } }) : nameOf(node),
      relationOf(node),
      years(node),
    ]
      .filter(Boolean)
      .join(', ');

  const rootIsSelf = $derived(!!tree?.rootId && tree.rootId === tree.selfId);
  const generationName = (generation: number): string => {
    switch (generation) {
      case -3: {
        return $t('frameleaf_family_tree_generation_great_grandparents');
      }
      case -2: {
        return $t('frameleaf_family_tree_generation_grandparents');
      }
      case -1: {
        return $t('frameleaf_people_family_group_parents');
      }
      case 0: {
        return rootIsSelf || !root
          ? $t('frameleaf_family_tree_generation_own')
          : $t('frameleaf_family_tree_generation_of', { values: { name: nameOf(root) } });
      }
      case 1: {
        return $t('frameleaf_people_family_group_children');
      }
      case 2: {
        return $t('frameleaf_family_tree_generation_grandchildren');
      }
      case 3: {
        return $t('frameleaf_family_tree_generation_great_grandchildren');
      }
      default: {
        return generation < 0
          ? $t('frameleaf_family_tree_generation_back', { values: { count: -generation } })
          : $t('frameleaf_family_tree_generation_on', { values: { count: generation } });
      }
    }
  };

  const summary = $derived(
    hasTree
      ? $t('frameleaf_family_tree_summary', { values: { people: nodes.length, generations: layout.rows.length } })
      : $t('frameleaf_family_tree_summary_empty'),
  );

  // ---------------------------------------------------------------- the view

  const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

  /** The whole tree in the frame, no larger than life. */
  const fit = () => {
    if (frameWidth === 0 || layout.width === 0) {
      return;
    }
    const k = clampZoom(Math.min(1, (frameWidth - 2 * EDGE) / layout.width, (frameHeight - 2 * EDGE) / layout.height));
    view = { x: (frameWidth - layout.width * k) / 2, y: Math.max(EDGE, (frameHeight - layout.height * k) / 2), k };
  };

  /**
   * How the page opens, as the mock draws it: life size, from the top; centred when there is room, and otherwise
   * with the person the tree starts from in view.
   */
  const place = () => {
    const side = phone ? EDGE : LABEL_COLUMN;
    let x = (frameWidth - layout.width) / 2;
    if (layout.width + 2 * side > frameWidth) {
      const card = cardOf.get(tree?.rootId ?? '');
      const centred = frameWidth / 2 - ((card?.x ?? 0) + options.cardWidth / 2);
      x = Math.max(frameWidth - layout.width - EDGE, Math.min(side, centred));
    }
    view = { x, y: EDGE, k: 1 };
  };

  $effect(() => {
    if (hasTree && frameWidth > 0 && tree !== placedFor) {
      placedFor = tree;
      untrack(() => {
        place();
        activeId = tree?.rootId ?? undefined;
      });
    }
  });

  const zoomAt = (k: number, at: { x: number; y: number }) => {
    const next = clampZoom(k);
    const scale = next / view.k;
    view = { x: at.x - (at.x - view.x) * scale, y: at.y - (at.y - view.y) * scale, k: next };
  };
  const zoomBy = (factor: number) => zoomAt(view.k * factor, { x: frameWidth / 2, y: frameHeight / 2 });

  const pointIn = (event: { clientX: number; clientY: number }) => {
    const box = viewport?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      // a trackpad pinch arrives as Ctrl + wheel
      zoomAt(view.k * Math.exp(-event.deltaY * 0.01), pointIn(event));
    } else {
      view = { ...view, x: view.x - event.deltaX, y: view.y - event.deltaY };
    }
  };
  // a wheel listener must not be passive to keep the page from scrolling under the tree
  $effect(() => {
    const element = viewport;
    if (!element) {
      return;
    }
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  });

  /** Fingers or the mouse on the tree: one drags it, two pinch it. */
  const pointers = new Map<number, { x: number; y: number }>();
  let moved = 0;
  let suppressClick = false;
  const spread = () => {
    const [a, b] = [...pointers.values()];
    return { distance: Math.hypot(a.x - b.x, a.y - b.y), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    if ((event.target as Element | null)?.closest?.('.ft-controls')) {
      return;
    }
    pointers.set(event.pointerId, pointIn(event));
    if (pointers.size === 1) {
      moved = 0;
      suppressClick = false;
    }
  };
  const onPointerMove = (event: PointerEvent) => {
    const before = pointers.get(event.pointerId);
    if (!before) {
      return;
    }
    const now = pointIn(event);
    if (pointers.size === 2) {
      const was = spread();
      pointers.set(event.pointerId, now);
      const is = spread();
      view = { ...view, x: view.x + is.middle.x - was.middle.x, y: view.y + is.middle.y - was.middle.y };
      if (was.distance > 0) {
        zoomAt((view.k * is.distance) / was.distance, is.middle);
      }
      suppressClick = true;
      return;
    }
    pointers.set(event.pointerId, now);
    moved += Math.abs(now.x - before.x) + Math.abs(now.y - before.y);
    // a few pixels of give, so a click with an unsteady hand still opens the person
    if (moved > 6) {
      if (!dragging) {
        dragging = true;
        suppressClick = true;
        viewport?.setPointerCapture?.(event.pointerId);
      }
      view = { ...view, x: view.x + now.x - before.x, y: view.y + now.y - before.y };
    }
  };
  const onPointerUp = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    if (pointers.size === 0) {
      dragging = false;
    }
  };
  /** The click that ends a drag is not a click on the card under it. */
  const onClickCapture = (event: MouseEvent) => {
    if (suppressClick) {
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }
  };

  /** Brings a card inside the frame, for someone moving through the tree with the keyboard. */
  const reveal = (id: string) => {
    const card = cardOf.get(id);
    if (!card || frameWidth === 0) {
      return;
    }
    const left = view.x + card.x * view.k;
    const top = view.y + card.y * view.k;
    const right = left + options.cardWidth * view.k;
    const bottom = top + options.cardHeight * view.k;
    let { x, y } = view;
    if (left < EDGE) {
      x += EDGE - left;
    } else if (right > frameWidth - EDGE) {
      x -= right - (frameWidth - EDGE);
    }
    if (top < EDGE) {
      y += EDGE - top;
    } else if (bottom > frameHeight - EDGE) {
      y -= bottom - (frameHeight - EDGE);
    }
    if (x !== view.x || y !== view.y) {
      view = { ...view, x, y };
    }
  };

  const KEYS: Record<string, FamilyTreeDirection> = {
    ArrowLeft: 'left',
    ArrowRight: 'right',
    ArrowUp: 'up',
    ArrowDown: 'down',
    Home: 'first',
    End: 'last',
  };
  const onCardKey = async (event: KeyboardEvent, id: string) => {
    const direction = KEYS[event.key];
    if (!direction || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    event.preventDefault();
    const next = familyTreeNeighbour(layout, id, direction);
    if (!next) {
      return;
    }
    activeId = next;
    await tick();
    const cards = viewport?.querySelectorAll<HTMLElement>('[data-node]') ?? [];
    for (const element of cards) {
      if (element.dataset.node === next) {
        element.focus({ preventScroll: true });
        break;
      }
    }
  };
  // Frameleaf 2.0: a card's own menu, from a right-click, a long press or the menu key.
  let menuNode = $state.raw<FamilyTreeNodeDto>();
  let menuAt = $state<{ x: number; y: number } | null>(null);
  let relating = $state.raw<{ id: string; name: string }>();
  const openMenu = (event: MouseEvent, node: FamilyTreeNodeDto) => {
    if (!look.isV2 || !node.personId) {
      return;
    }
    event.preventDefault();
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    menuNode = node;
    menuAt = event.clientX > 0 ? { x: event.clientX, y: event.clientY } : { x: box.left, y: box.bottom };
  };
  const onCardFocus = (id: string) => {
    activeId = id;
    reveal(id);
  };

  // ------------------------------------------------------------------ print

  const beforePrint = () => {
    printScale = layout.width > 0 ? Math.min(1, PRINT_PAGE.width / layout.width, PRINT_PAGE.height / layout.height) : 1;
  };
  const print = async () => {
    beforePrint();
    await tick();
    globalThis.print();
  };

  onMount(() => {
    // only while this page is open does printing mean "the tree alone"
    document.documentElement.classList.add(PRINT_CLASS);
    addEventListener('beforeprint', beforePrint);
  });
  onDestroy(() => {
    globalThis.document?.documentElement.classList.remove(PRINT_CLASS);
    globalThis.removeEventListener?.('beforeprint', beforePrint);
  });
</script>

<section class="ft-page" aria-label={$t('frameleaf_family_tree')}>
  <header class="ft-header">
    <div class="ft-title">
      {#if look.isV2}
        <a class="fl2-pp-back" href={Route.people()}>
          <Icon icon={mdiArrowLeft} size={ICON_SIZE.lg} />{$t('frameleaf_look_name_people_pets')}
        </a>
      {:else}
        <IconButton variant="default" label={$t('frameleaf_people_back')} href={Route.people()}>
          <Icon icon={mdiArrowLeft} size={ICON_SIZE.lg} />
        </IconButton>
      {/if}
      <div>
        <h1 class="fl-type-display">
          {$t(look.isV2 ? 'frameleaf_look_name_family_tree' : 'frameleaf_family_tree')}
        </h1>
        <p class="ft-summary">{summary}</p>
      </div>
    </div>
    <div class="ft-toolbar">
      {#if hasTree}
        <Button onclick={() => (picking = true)}>
          <Icon icon={mdiAccountSwitchOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_family_tree_start_from')}
        </Button>
        <Button onclick={() => (importing = true)}>
          <Icon icon={mdiFileImportOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_gedcom_import_action')}
        </Button>
        <Button disabled={exporting} onclick={exportGedcom}>
          <Icon icon={mdiFileExportOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_gedcom_export_action')}
        </Button>
        <Button onclick={print}>
          <Icon icon={mdiPrinterOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_le_key_print')}
        </Button>
      {/if}
    </div>
  </header>

  {#if loadFailed}
    <InlineError
      title={$t('frameleaf_family_tree_load_failed')}
      message={$t('frameleaf_state_load_failed_body')}
      onRetry={() => load(rootId)}
    />
  {:else if !tree}
    <ListSkeleton rows={3} />
  {:else if !hasTree}
    <EmptyState
      icon={mdiFamilyTree}
      title={$t('frameleaf_family_tree_empty_title')}
      message={$t('frameleaf_family_tree_empty_body')}
      action={{ label: $t('frameleaf_family_tree_go_to_people'), href: Route.people() }}
      secondaryAction={{
        label: $t('frameleaf_gedcom_import_action'),
        icon: mdiFileImportOutline,
        onClick: () => (importing = true),
      }}
    />
  {:else}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="ft-viewport"
      class:dragging
      class:phone
      bind:this={viewport}
      bind:clientWidth={frameWidth}
      bind:clientHeight={frameHeight}
      onpointerdown={onPointerDown}
      onpointermove={onPointerMove}
      onpointerup={onPointerUp}
      onpointercancel={onPointerUp}
      onclickcapture={onClickCapture}
      style:--ft-print-scale={printScale}
      data-testid="family-tree"
    >
      <!-- The generation names stay at the edge of the frame while the tree moves under them. -->
      <div class="ft-labels" aria-hidden="true">
        {#each layout.rows as row (row.generation)}
          <span style:top="{view.y + row.labelY * view.k}px">{generationName(row.generation)}</span>
        {/each}
      </div>
      <div
        class="ft-canvas"
        role="group"
        aria-label={root
          ? $t('frameleaf_family_tree_of', { values: { name: nameOf(root) } })
          : $t('frameleaf_family_tree')}
        aria-describedby="ft-keys"
        style:width="{layout.width}px"
        style:height="{layout.height}px"
        style:transform="translate({view.x}px, {view.y}px) scale({view.k})"
      >
        <p id="ft-keys" class="ft-hidden">{$t('frameleaf_family_tree_keys')}</p>
        <svg class="ft-lines" width={layout.width} height={layout.height} aria-hidden="true" focusable="false">
          {#each layout.lines as line, index (index)}
            <path d={line.d} class={line.kind} />
          {/each}
        </svg>
        {#each layout.rows as row (row.generation)}
          <ul role="list" aria-label={generationName(row.generation)}>
            {#each row.ids as id (id)}
              {@const node = byId.get(id)}
              {@const card = cardOf.get(id)}
              {#if node && card}
                {@const relation = relationOf(node)}
                {@const dates = years(node)}
                <li
                  style:left="{card.x}px"
                  style:top="{card.y}px"
                  style:width="{options.cardWidth}px"
                  style:height="{options.cardHeight}px"
                >
                  <svelte:element
                    this={node.personId ? 'a' : 'div'}
                    class="ft-card"
                    class:root={id === tree.rootId}
                    href={node.personId
                      ? Route.viewPerson({ id: node.personId }, { previousRoute: Route.familyTree({ root: rootId }) })
                      : undefined}
                    role={node.personId ? undefined : 'group'}
                    aria-label={cardLabel(node)}
                    aria-current={id === tree.rootId ? 'true' : undefined}
                    tabindex={id === (activeId ?? tree.rootId) ? 0 : -1}
                    draggable="false"
                    data-node={id}
                    onkeydown={(event: KeyboardEvent) => onCardKey(event, id)}
                    oncontextmenu={(event: MouseEvent) => openMenu(event, node)}
                    onfocus={() => onCardFocus(id)}
                  >
                    {#if node.personId && node.hasThumbnail}
                      <PersonAvatar
                        person={{ id: node.personId, name: node.name, updatedAt: node.updatedAt }}
                        size={72}
                      />
                    {:else}
                      <span class="ft-face fl-squircle" aria-hidden="true">
                        {#if node.name.trim()}
                          {node.name.trim().charAt(0).toLocaleUpperCase()}
                        {:else}
                          <Icon icon={mdiAccountOutline} size="32" />
                        {/if}
                      </span>
                    {/if}
                    <strong>{nameOf(node)}</strong>
                    {#if relation}<small>{relation}</small>{/if}
                    {#if dates}<small class="ft-dates">{dates}</small>{/if}
                  </svelte:element>
                </li>
              {/if}
            {/each}
          </ul>
        {/each}
      </div>
      <div class="ft-controls">
        <IconButton variant="default" label={$t('frameleaf_map_zoom_in')} onclick={() => zoomBy(1.25)}>
          <Icon icon={mdiPlus} size={ICON_SIZE.lg} />
        </IconButton>
        <IconButton variant="default" label={$t('frameleaf_map_zoom_out')} onclick={() => zoomBy(0.8)}>
          <Icon icon={mdiMinus} size={ICON_SIZE.lg} />
        </IconButton>
        <IconButton variant="default" label={$t('frameleaf_family_tree_fit')} onclick={fit}>
          <Icon icon={mdiFitToScreenOutline} size={ICON_SIZE.lg} />
        </IconButton>
      </div>
    </div>
    {#if tree.truncated}
      <p class="ft-more">{$t('frameleaf_family_tree_more')}</p>
    {/if}
  {/if}

  {#if menuNode?.personId}
    {@const node = menuNode}
    {@const personId = menuNode.personId}
    <Menu
      label={$t('frameleaf_people_more_actions_for', { values: { name: nameOf(node) } })}
      hideTrigger
      bind:at={menuAt}
    >
      <MenuItem
        onSelect={() =>
          void goto(Route.viewPerson({ id: personId }, { previousRoute: Route.familyTree({ root: rootId }) }))}
      >
        <Icon icon={mdiAccountOutline} size="18" aria-hidden="true" />{$menuName('open')}
      </MenuItem>
      <MenuItem disabled={node.id === tree?.rootId} onSelect={() => onRootChange?.(personId)}>
        <Icon icon={mdiFamilyTree} size="18" aria-hidden="true" />{$menuName('frameleaf_family_tree_start_here')}
      </MenuItem>
      <MenuItem onSelect={() => (relating = { id: personId, name: nameOf(node) })}>
        <Icon icon={mdiPlus} size="18" aria-hidden="true" />{$menuName('frameleaf_people_family_add')}…
      </MenuItem>
    </Menu>
  {/if}
  {#if relating}
    <AddRelationshipDialog
      person={relating}
      onAdded={(_, message) => {
        toastManager.primary(message);
        void load(rootId);
      }}
      onClosed={() => (relating = undefined)}
    />
  {/if}

  {#if picking}
    <Dialog
      title={$t('frameleaf_family_tree_start_from_title')}
      closeLabel={$t('close')}
      open
      onClosed={() => (picking = false)}
    >
      <PersonPicker
        label={$t('frameleaf_people_family_person')}
        selectedId={tree?.rootId ?? ''}
        namedOnly
        onPick={(person) => {
          picking = false;
          onRootChange?.(person.id);
        }}
      />
    </Dialog>
  {/if}

  {#if importing}
    <GedcomImportDialog
      onImported={(result, fileName) => {
        const added = result.createdTreePeopleCount;
        toastManager.primary(
          $t('frameleaf_gedcom_imported_toast', {
            values: {
              added,
              relationships: result.relationshipsAddedCount,
              file: fileName,
              matched: result.matchedCount,
            },
          }),
        );
        void load(rootId);
      }}
      onClosed={() => (importing = false)}
    />
  {/if}
</section>

<style>
  /* The prototype's family-archive.css `.fa-tree-*`, under the People page's header (`.people-header`). */
  .ft-page {
    display: flex;
    flex-direction: column;
    min-width: 0;
    /* The one page gutter, as the People page: the page area's 8px + --fl-page-inline. */
    padding: 0 var(--fl-page-inline) 2.5rem;
  }
  .ft-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4) var(--fl-space-5);
    padding: var(--fl-space-6) 0;
    margin-bottom: var(--fl-space-6);
    border-bottom: 1px solid var(--fl-border);
  }
  .ft-title {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-4);
    min-width: 0;
  }
  .ft-title h1 {
    margin: 0;
    color: var(--fl-text);
  }
  .ft-summary {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.6;
  }
  .ft-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-2);
  }

  .ft-viewport {
    position: relative;
    height: max(480px, calc(100dvh - 280px));
    overflow: hidden;
    cursor: grab;
    touch-action: none;
    user-select: none;
  }
  .ft-viewport.dragging {
    cursor: grabbing;
  }
  .ft-canvas {
    position: absolute;
    top: 0;
    left: 0;
    transform-origin: 0 0;
  }
  .ft-lines {
    position: absolute;
    inset: 0;
    overflow: visible;
    pointer-events: none;
  }
  .ft-lines path {
    fill: none;
    stroke: var(--fl-border-strong);
    stroke-width: 2;
    stroke-linejoin: round;
  }
  .ft-canvas ul {
    display: contents;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .ft-canvas li {
    position: absolute;
    display: flex;
  }
  .ft-card {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-1);
    min-width: 0;
    padding: var(--fl-space-4) var(--fl-space-3) var(--fl-space-3);
    color: var(--fl-text);
    text-align: center;
    text-decoration: none;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    cursor: pointer;
  }
  .ft-viewport.dragging .ft-card {
    cursor: grabbing;
  }
  .ft-card:hover,
  .ft-card:focus-visible {
    background: var(--fl-raised);
    border-color: var(--fl-border-strong);
  }
  .ft-card:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .ft-card.root {
    border-color: var(--fl-accent);
  }
  .ft-card strong {
    max-width: 100%;
    margin-top: var(--fl-space-2);
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ft-card small {
    max-width: 100%;
    overflow: hidden;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ft-face {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 72px;
    height: 72px;
    color: var(--fl-muted);
    font-size: 30px;
    font-weight: 600;
    line-height: 1;
    background: var(--fl-raised);
  }
  .ft-viewport.phone .ft-card {
    padding: var(--fl-space-3) var(--fl-space-2);
  }

  .ft-labels span {
    position: absolute;
    left: 0;
    z-index: 1;
    padding: var(--fl-space-1) var(--fl-space-2) var(--fl-space-1) 0;
    color: var(--fl-muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    /* the name stays readable when the tree is dragged under it */
    background: var(--fl-canvas);
    border-radius: var(--fl-radius-card);
    transform: translateY(-50%);
    pointer-events: none;
  }
  .ft-viewport.phone .ft-labels span {
    transform: none;
  }
  .ft-controls {
    position: absolute;
    right: var(--fl-space-4);
    bottom: var(--fl-space-4);
    z-index: 2;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    cursor: default;
  }
  .ft-more {
    margin: var(--fl-space-4) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .ft-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  @media (max-width: 640px) {
    .ft-header {
      padding: var(--fl-space-2) 0 var(--fl-space-5);
    }
    .ft-toolbar {
      width: 100%;
    }
  }

  /* Printing this page prints the tree alone, shrunk to fit one page; "Save as PDF" in the print dialog keeps it. */
  @media print {
    :global(html.fl-family-tree-printing),
    :global(html.fl-family-tree-printing body) {
      height: auto !important;
      overflow: visible !important;
      background: #fff !important; /* fl-tokens-allow: print media uses paper white regardless of theme */
    }
    :global(html.fl-family-tree-printing body *) {
      visibility: hidden !important;
    }
    :global(html.fl-family-tree-printing .ft-viewport),
    :global(html.fl-family-tree-printing .ft-viewport *) {
      visibility: visible !important;
    }
    .ft-viewport {
      position: fixed;
      inset: 0;
      height: auto;
      overflow: visible;
    }
    .ft-canvas {
      transform: scale(var(--ft-print-scale, 1)) !important;
    }
    .ft-labels,
    .ft-controls {
      display: none;
    }
    .ft-card {
      color: #000; /* fl-tokens-allow: print media uses black ink regardless of theme */
      background: #fff; /* fl-tokens-allow: print media uses paper white regardless of theme */
      border-color: #888; /* fl-tokens-allow: print media uses neutral ink border regardless of theme */
      break-inside: avoid;
    }
    .ft-card.root {
      border-color: #000; /* fl-tokens-allow: print media uses black ink border for root person */
      border-width: 2px;
    }
    .ft-card small {
      color: #333; /* fl-tokens-allow: print media uses dark ink for dates */
    }
    .ft-lines path {
      stroke: #666; /* fl-tokens-allow: print media uses neutral ink for tree lines */
    }
  }
</style>
