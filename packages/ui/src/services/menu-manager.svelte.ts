import ContextMenu from '../components/ContextMenu/ContextMenu.svelte';
import type { ContextMenuBaseProps } from '../types.js';
import { modalManager } from './modal-manager.svelte.js';

class MenuManager {
  show(props: ContextMenuBaseProps): Promise<void> {
    return modalManager.show(ContextMenu, { ...props });
  }
}

export const menuManager = new MenuManager();
