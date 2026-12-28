import { type LookFeature, SidebarSection } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { tick } from 'svelte';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { goto } from '$app/navigation';
import {
  barOf,
  dropFeature,
  isWorkspace,
  listed,
  look2RailSections,
  LOOK_BAR_MAX,
  LOOK_BLOCKS,
  LOOK_SPOTS,
  lookDestinations,
  type LookLayout,
  type LookSpot,
  lookUseOf,
  putFeature,
  spotOf,
  step,
  stepFeature,
  USUAL_LOOK_LAYOUTS,
} from '$lib/frameleaf/look-layout';
import { look } from '$lib/frameleaf/look.svelte';
import type { RailDestinationId } from '$lib/frameleaf/navigation';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
import { toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

export type PlacesMenuTarget =
  | { kind: 'page'; id: LookFeature }
  | { kind: 'section'; id: SidebarSection }
  | { kind: 'fixed'; id: 'library' | 'settings' };

const isRtl = () => document.documentElement.dir === 'rtl';

/** The way an arrow key moves something: along a list, or along a row for `across`. */
export const keyStep = ({ key }: KeyboardEvent, across: boolean): -1 | 1 | undefined => {
  if (!across) {
    return key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : undefined;
  }
  const back = isRtl() ? 'ArrowRight' : 'ArrowLeft';
  return key === back ? -1 : key === 'ArrowLeft' || key === 'ArrowRight' ? 1 : undefined;
};

/** A row that changes places in its list loses the keyboard; give it back. */
export const keepFocus = ({ currentTarget }: Event) =>
  void tick().then(() => {
    const row = currentTarget as HTMLElement;
    (row.matches(':disabled') ? row.closest('li')?.querySelector<HTMLElement>('button:enabled') : row)?.focus();
  });

/** What the 2.0 sidebar and top bar show for this account, and moving a page or a section (FL-2481). */
class Look2Places {
  #server = $derived.by(() => {
    const { search, map, trash, prints } = featureFlagsManager.value;
    return { search, map, trash, prints, supporter: authManager.isPurchased };
  });
  #use = $derived(lookUseOf(authManager.authenticated ? authManager.preferences : undefined));
  pages = $derived(lookDestinations({ ...this.#server, use: this.#use }));
  /** With the features this account has turned off, which Tools and Sidebar offers to turn on. */
  offered = $derived(
    lookDestinations({
      ...this.#server,
      use: { ...this.#use, bestPhotos: true, folders: true, memories: true, sharedLinks: true, tags: true },
    }),
  );
  layout = $derived(look.layoutOf(look.view) ?? USUAL_LOOK_LAYOUTS[look.view]);
  bar = $derived(barOf(this.layout, this.pages, look.used).map((id) => this.pages.get(id)!));
  sections = $derived(look2RailSections(this.layout, this.pages));
  /** A phone has no top bar for these: what the bar holds, Boards, Studio and Clients, then Activity. */
  phone = $derived(
    [
      ...new Set([
        ...listed(this.layout, this.pages, 'bar'),
        ...listed(this.layout, this.pages, 'used').filter((id) => isWorkspace(id)),
        'activity' as LookFeature,
      ]),
    ].map((id) => this.pages.get(id)!),
  );

  /** The page or the section being dragged, and where it would land. */
  held = $state<LookFeature | null>(null);
  heldSection = $state<SidebarSection | null>(null);
  over = $state<{ id: string; where: 'before' | 'after' | 'into' } | null>(null);
  menu = $state<PlacesMenuTarget | null>(null);
  menuAt = $state<{ x: number; y: number } | null>(null);

  isPage = (id: RailDestinationId): id is RailDestinationId & LookFeature => this.pages.has(id as LookFeature);
  nameOf = (id: LookFeature) => get(t)(this.pages.get(id)!.labelKey);
  spotName = (spot: LookSpot) => get(t)(LOOK_SPOTS.find(({ id }) => id === spot)!.labelKey);

  openMenu(menu: PlacesMenuTarget, at: { x: number; y: number }) {
    this.menu = menu;
    this.menuAt = at;
  }

  arrange = () => goto(commandCenterUrl('preferences', 'feature'));

  /** Shows at once, says what happened and offers to put it back. */
  settle(next: LookLayout, message: string) {
    const { layout } = this;
    const { view } = look;
    if (next === layout) {
      return;
    }
    void look.setLayout(next, view);
    toastUndo(message, () => look.setLayout(layout, view));
  }

  #moved = (name: string) => get(t)('frameleaf_rail_moved', { values: { name } });

  canStep = (id: LookFeature, by: -1 | 1) =>
    listed(this.layout, this.pages, spotOf(this.layout, id)).at(by === -1 ? 0 : -1) !== id;
  stepPage = (id: LookFeature, by: -1 | 1) =>
    this.settle(stepFeature(this.layout, this.pages, id, by), this.#moved(this.nameOf(id)));

  canMoveTo = (id: LookFeature, spot: LookSpot) =>
    spot !== 'bar' || this.layout.lists.bar.includes(id) || this.layout.lists.bar.length < LOOK_BAR_MAX;
  movePage(id: LookFeature, spot: LookSpot) {
    if (!this.canMoveTo(id, spot)) {
      toastManager.warning(get(t)('frameleaf_look_bar_full', { values: { count: LOOK_BAR_MAX } }));
      return;
    }
    const values = { name: this.nameOf(id), place: this.spotName(spot) };
    this.settle(
      putFeature(this.layout, id, spot),
      get(t)(spot === 'hidden' ? 'frameleaf_look_taken_off' : 'frameleaf_look_moved_to', { values }),
    );
  }

  canStepSection = (id: SidebarSection, by: -1 | 1) => this.layout.sectionOrder.at(by === -1 ? 0 : -1) !== id;
  stepSection = (id: SidebarSection, by: -1 | 1) =>
    this.settle(
      { ...this.layout, sectionOrder: step(this.layout.sectionOrder, id, by) },
      this.#moved(get(t)(LOOK_BLOCKS[id])),
    );

  #letGo = () => {
    this.held = null;
    this.heldSection = null;
    this.over = null;
  };

  /** The top bar and the foot of the sidebar are rows, not lists. */
  isAcross = (id: LookFeature, iconOnly: boolean) => {
    const spot = spotOf(this.layout, id);
    return spot === 'bar' || spot === 'used' || (spot === 'foot' && !iconOnly);
  };

  /** Dragging a page onto another lands beside it; the pages at the foot sit side by side. */
  pageAttrs(id: LookFeature, iconOnly: boolean) {
    const across = this.isAcross(id, iconOnly);
    const where = (event: DragEvent): 'before' | 'after' => {
      const target = event.currentTarget as HTMLElement;
      const box = target.getBoundingClientRect();
      if (!across) {
        return event.clientY < box.top + box.height / 2 ? 'before' : 'after';
      }
      return event.clientX < box.left + box.width / 2 === !isRtl() ? 'before' : 'after';
    };
    return {
      'data-feature': id,
      'data-held': this.held === id || undefined,
      'data-land': this.over?.id === id ? this.over.where : undefined,
      draggable: true,
      ondragstart: (event: DragEvent) => {
        event.dataTransfer?.setData('text/plain', this.nameOf(id));
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
        }
        // The row must not change under the pointer until the drag has begun.
        setTimeout(() => (this.held = id), 0);
      },
      ondragend: () => setTimeout(this.#letGo, 0),
      ondragover: (event: DragEvent) => {
        if (this.held) {
          event.preventDefault();
          event.stopPropagation();
          const next = where(event);
          if (this.over?.id !== id || this.over.where !== next) {
            this.over = { id, where: next };
          }
        }
      },
      ondragleave: () => {
        if (this.over?.id === id) {
          this.over = null;
        }
      },
      ondrop: (event: DragEvent) => {
        if (this.held) {
          event.preventDefault();
          event.stopPropagation();
          const spot = spotOf(this.layout, id);
          if (this.canMoveTo(this.held, spot)) {
            this.settle(dropFeature(this.layout, this.held, id, where(event)), this.#moved(this.nameOf(this.held)));
          } else {
            this.movePage(this.held, spot);
          }
          this.#letGo();
        }
      },
      onkeydown: (event: KeyboardEvent) => {
        const by = keyStep(event, across);
        if (event.altKey && by && this.canStep(id, by)) {
          event.preventDefault();
          keepFocus(event);
          this.stepPage(id, by);
        }
      },
    };
  }

  /** A list, or a section's heading, takes a page last in it. */
  spotAttrs(spot: LookSpot) {
    return {
      'data-land': this.over?.id === spot ? 'into' : undefined,
      ondragover: (event: DragEvent) => {
        if (this.held) {
          event.preventDefault();
          if (this.over?.id !== spot) {
            this.over = { id: spot, where: 'into' };
          }
        }
      },
      ondragleave: () => {
        if (this.over?.id === spot) {
          this.over = null;
        }
      },
      ondrop: (event: DragEvent) => {
        if (this.held) {
          event.preventDefault();
          this.movePage(this.held, spot);
          this.#letGo();
        }
      },
    };
  }

  /** A section's heading: takes a page (Albums holds none), and drags to put the sections in another order. */
  headingAttrs(id: SidebarSection) {
    const pages = id === SidebarSection.Albums ? undefined : this.spotAttrs(id);
    const where = (): 'before' | 'after' => {
      const { sectionOrder } = this.layout;
      return sectionOrder.indexOf(this.heldSection!) > sectionOrder.indexOf(id) ? 'before' : 'after';
    };
    return {
      'data-section': id,
      'data-held': this.heldSection === id || undefined,
      'data-land': this.over?.id === id ? this.over.where : undefined,
      draggable: true,
      ondragstart: (event: DragEvent) => {
        event.dataTransfer?.setData('text/plain', get(t)(LOOK_BLOCKS[id]));
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
        }
        setTimeout(() => (this.heldSection = id), 0);
      },
      ondragend: () => setTimeout(this.#letGo, 0),
      ondragover: (event: DragEvent) => {
        if (this.heldSection && this.heldSection !== id) {
          event.preventDefault();
          this.over = { id, where: where() };
        } else {
          pages?.ondragover(event);
        }
      },
      ondragleave: () => {
        if (this.over?.id === id) {
          this.over = null;
        }
      },
      ondrop: (event: DragEvent) => {
        if (this.heldSection && this.heldSection !== id) {
          event.preventDefault();
          const { heldSection, layout } = this;
          const sectionOrder = layout.sectionOrder.filter((other) => other !== heldSection);
          sectionOrder.splice(sectionOrder.indexOf(id) + (where() === 'after' ? 1 : 0), 0, heldSection);
          this.settle({ ...layout, sectionOrder }, this.#moved(get(t)(LOOK_BLOCKS[heldSection])));
          this.#letGo();
        } else {
          pages?.ondrop(event);
        }
      },
    };
  }
}

export const look2Places = new Look2Places();
