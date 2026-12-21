import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';

/**
 * Reactive sidebar layout state: tracks open/closed state derived from the desktop breakpoint
 * (writable for mobile drawer toggling) and active resize-handle dragging.
 */
class SidebarStore {
  isOpen = $derived(mediaQueryManager.isFullSidebar);
  isResizing = $state(false);

  reset(): void {
    this.isOpen = mediaQueryManager.isFullSidebar;
  }

  toggle(): void {
    this.isOpen = mediaQueryManager.isFullSidebar ? true : !this.isOpen;
  }
}

export const sidebarStore = new SidebarStore();
