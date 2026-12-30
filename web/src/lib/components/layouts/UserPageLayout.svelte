<script lang="ts" module>
  export const headerId = 'user-page-header';
</script>

<script lang="ts">
  import { useActions, type ActionArray } from '$lib/actions/use-actions';
  import UserShell from '$lib/components/layouts/UserShell.svelte';
  import { providePageMain, useUserShell, type ShellPage } from '$lib/components/layouts/user-shell.svelte';
  import type { HeaderButtonActionItem } from '$lib/types';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import { Button, ContextMenuButton, HStack, isMenuItemType, type MenuItemType } from '@frameleaf/ui';
  import { onDestroy, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    hideNavbar?: boolean;
    onUploadClick?: () => void;
    title?: string | undefined;
    description?: string | undefined;
    scrollbar?: boolean;
    use?: ActionArray;
    actions?: Array<HeaderButtonActionItem | MenuItemType>;
    /** Extra content mounted inside the library rail beneath navigation. */
    railExtra?: Snippet;
    /** Controls whether the library rail is visible for this route. */
    rail?: boolean;
    /** The page draws its own phone menu, which ☰ opens instead of the library rail. */
    ownMenu?: boolean;
    /** Edge-to-edge flex column workspace mode where child panes manage their own scrolling. */
    fill?: boolean;
    buttons?: Snippet;
    children?: Snippet;
  }

  const {
    hideNavbar = false,
    onUploadClick = () => void openFileUploadDialog(),
    title = undefined,
    description = undefined,
    scrollbar = true,
    use = [],
    actions = [],
    railExtra,
    rail = true,
    ownMenu = false,
    fill = false,
    buttons,
    children,
  }: Props = $props();

  const shellConfig: ShellPage = {
    get hideNavbar() {
      return hideNavbar;
    },
    get rail() {
      return rail;
    },
    get ownMenu() {
      return ownMenu;
    },
    get onUploadClick() {
      return onUploadClick;
    },
    get railExtra() {
      return railExtra;
    },
  };

  providePageMain();
  const activeShell = useUserShell();
  if (activeShell) {
    onDestroy(activeShell.add(shellConfig));
  }

  const visibleHeaderActions = $derived(
    actions.filter((entry): entry is HeaderButtonActionItem => !isMenuItemType(entry) && (entry.$if?.() ?? true)),
  );

  const scrollClass = $derived(scrollbar ? 'fl-scrollbar' : 'scrollbar-hidden');
  const hasHeader = $derived(Boolean(title || buttons));
  const bodyOffsetClass = $derived(hasHeader ? 'top-16 h-[calc(100%-(--spacing(16)))]' : 'top-0 h-full');
  const bodyLayoutClass = $derived(fill ? 'flex flex-col overflow-hidden' : `${scrollClass} overflow-y-auto p-2`);
  const bottomInset = $derived(fill ? 'var(--fl-tabbar-space, 0px)' : 'max(0.5rem, var(--fl-tabbar-space, 0px))');
</script>

{#snippet pageContent()}
  <main class="relative">
    <div
      class="fl-scope absolute {bodyOffsetClass} w-full {bodyLayoutClass}"
      style:padding-bottom={bottomInset}
      data-fill={fill || undefined}
      use:useActions={use}
    >
      {@render children?.()}
    </div>

    {#if hasHeader}
      <div class="fl-page-header absolute flex h-16 w-full items-center justify-between gap-3 px-4 md:px-6">
        <div class="fl-page-heading">
          {#if title}
            <div class="fl-page-title outline-none" tabindex="-1" id={headerId}>{title}</div>
          {/if}
          {#if description}
            <p class="fl-page-note">{description}</p>
          {/if}
        </div>

        {@render buttons?.()}

        {#if visibleHeaderActions.length > 0}
          <div class="hidden md:block">
            <HStack gap={0}>
              {#each visibleHeaderActions as item, idx (idx)}
                <Button
                  variant="ghost"
                  size="small"
                  color={item.color ?? 'secondary'}
                  leadingIcon={item.icon}
                  onclick={() => item.onAction(item)}
                  title={item.data?.title}
                >
                  {item.title}
                </Button>
              {/each}
            </HStack>
          </div>

          <ContextMenuButton aria-label={$t('open')} items={actions} class="md:hidden" />
        {/if}
      </div>
    {/if}
  </main>
{/snippet}

{#if activeShell}
  {@render pageContent()}
{:else}
  <UserShell page={shellConfig}>{@render pageContent()}</UserShell>
{/if}

<style>
  .fl-page-header {
    border-bottom: 1px solid var(--fl-border);
    color: var(--fl-text);
  }
  .fl-page-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0 var(--fl-space-4);
    min-width: 0;
  }
  .fl-page-title,
  .fl-page-note {
    max-width: 100%;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .fl-page-title {
    flex: none;
    font-size: var(--fl-font-title);
    font-weight: 600;
    letter-spacing: -0.5px;
    line-height: 1.3;
  }
  .fl-page-note {
    min-width: 0;
    margin: 0;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
</style>
