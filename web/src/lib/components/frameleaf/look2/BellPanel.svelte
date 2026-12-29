<script lang="ts">
  import '$lib/frameleaf/look2-bell.css';
  import { goto } from '$app/navigation';
  import { focusTrap } from '$lib/actions/focus-trap';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { activitySession } from '$lib/frameleaf/activity-session.svelte';
  import { buildBackgroundWorkCards } from '$lib/frameleaf/background-work';
  import { look } from '$lib/frameleaf/look.svelte';
  import {
    BELL_SHOWS,
    bellCount,
    bellParts,
    bellShown,
    bellTone,
    type BellItem,
    type BellShow,
  } from '$lib/frameleaf/look2-bell';
  import { look2Bell } from '$lib/frameleaf/look2-bell.svelte';
  import { notificationIcons } from '$lib/frameleaf/notification-kind';
  import { openNotification } from '$lib/frameleaf/notification-open';
  import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { stickyToast, TOAST_ACTION_TIMEOUT_MS } from '$lib/frameleaf/toast';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    acceptHouseholdShare,
    acceptSharedSpaceInvitation,
    answerWorkflowApproval,
    AssetMediaSize,
    declineHouseholdShare,
    declineSharedSpaceInvitation,
    WorkflowApprovalAnswer,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountQuestionOutline,
    mdiArrowRight,
    mdiBellOutline,
    mdiCheck,
    mdiCheckAll,
    mdiChevronRight,
    mdiClose,
    mdiCogOutline,
    mdiDotsHorizontal,
    mdiEmailOutline,
    mdiProgressClock,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { SvelteSet } from 'svelte/reactivity';

  /**
   * Notifications in 2.0 (FL-2491, prototype Bell.jsx). Everything is one kind of row: who or what it is about, what
   * happened, and its answers right there. Everyday folds what you have already seen; Advanced can show people or
   * the server only.
   */
  let { onClose }: { onClose: (returnFocus?: boolean) => void } = $props();

  const FEW = 3;
  const titleId = $props.id();
  let panel = $state<HTMLElement>();
  let show = $state<BellShow>('all');
  let every = $state(false);
  let menuItem = $state.raw<BellItem>();
  let menuAt = $state<{ x: number; y: number } | null>(null);
  /** Rows with an answer on its way, so a second press cannot send another. */
  const busy = new SvelteSet<string>();

  const items = $derived(look2Bell.items);
  const parts = $derived(bellParts(bellShown(items, look.isAdvanced ? show : 'all')));
  const unread = $derived(items.filter((item) => !item.needs && !item.read));

  /** Work in progress, for phones: the bar has no ring there. The sessions are the ring's, which is only hidden. */
  const busyCount = $derived(
    activitySession.runningCount +
      buildBackgroundWorkCards(runningJobsSession.summary).filter(({ stage }) => stage !== 'paused').length,
  );

  onMount(() => {
    panel?.focus();
    void look2Bell.load();
  });

  type Answer = { label: string; icon: string; run: () => unknown };

  const titleOf = ({ approval, household, space, notification }: BellItem) =>
    approval
      ? $t('frameleaf_bell_approval', { values: { name: approval.name || $t('automation_new') } })
      : household
        ? $t('frameleaf_households_invite_title', {
            values: { owner: household.ownerName || household.householdName, space: household.spaceName },
          })
        : space
          ? $t('frameleaf_bell_space_invite', {
              values: { name: (space.invitedBy ?? space.owner).name, space: space.albumName },
            })
          : notification!.title;
  const bodyOf = ({ approval, household, notification }: BellItem) =>
    approval
      ? $t('automation_approvals_photos', { values: { count: approval.requests.length } })
      : household
        ? $t('frameleaf_households_from', { values: { name: household.householdName } })
        : notification?.comment
          ? `“${notification.comment}”`
          : notification?.description;
  const iconOf = (item: BellItem) =>
    item.kind === 'approval' ? mdiAccountQuestionOutline : notificationIcons[item.kind];
  const fromOf = ({ space, notification }: BellItem) => space?.invitedBy ?? notification?.from ?? space?.owner;

  const when = (iso: string) =>
    DateTime.fromISO(iso)
      .setLocale($locale ?? 'en')
      .toRelative({ style: 'short' }) ?? '';

  /** One change at a time for a row; what fails says so, and the row is what the server says it is. */
  const change = async (item: BellItem, run: () => Promise<unknown>, failed: string) => {
    if (busy.has(item.id)) {
      return false;
    }
    const isCurrentSession = authManager.captureSession();
    busy.add(item.id);
    try {
      await run();
      return isCurrentSession();
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, failed);
      }
      return false;
    } finally {
      busy.delete(item.id);
    }
  };
  /** What was just done and can be taken back. The toast says it too, but Tab stays inside the panel. */
  let undoable = $state.raw<{ words: string; undo: () => void }>();
  const said = (words: string, undo?: () => Promise<unknown>) => {
    if (!undo) {
      undoable = undefined;
      toastManager.primary(words);
      return;
    }
    const isCurrentSession = authManager.captureSession();
    const offer = {
      words,
      undo: () => {
        closeToast();
        if (undoable === offer) {
          undoable = undefined;
          panel?.focus();
        }
        if (isCurrentSession()) {
          void undo().catch((error: unknown) => handleError(error, $t('errors.something_went_wrong')));
        }
      },
    };
    undoable = offer;
    // taken back in the panel, it is not offered again in the toast
    const closeToast = stickyToast(
      { description: words, color: 'primary', button: { label: $t('undo'), onclick: offer.undo } },
      TOAST_ACTION_TIMEOUT_MS,
    );
  };

  const answer = async (item: BellItem, run: () => Promise<unknown>, words: string, failed: string) => {
    if (await change(item, run, failed)) {
      said(words);
      panel?.focus();
      await look2Bell.answered(item).catch(() => {});
    }
  };
  const answerApproval = async (item: BellItem, value: WorkflowApprovalAnswer) => {
    const ids = item.approval!.requests.map(({ id }) => id);
    const isCurrentSession = authManager.captureSession();
    const answered = await change(
      item,
      async () => {
        const results = await Promise.allSettled(
          ids.map((id) => answerWorkflowApproval({ id, workflowApprovalAnswerDto: { answer: value } })),
        );
        if (!isCurrentSession()) {
          return;
        }
        // 400: somebody answered it already, here or on the Automations page.
        const done = ids.filter((_, index) => {
          const result = results[index];
          return result.status === 'fulfilled' || (result.reason as { status?: number } | null)?.status === 400;
        });
        await look2Bell.answered(item, done);
        if (done.length < ids.length) {
          throw new Error($t('automation_approvals_failed'));
        }
      },
      $t('automation_approvals_failed'),
    );
    if (answered) {
      said($t('automation_approvals_answered'));
      panel?.focus();
    }
  };

  const answersOf = (item: BellItem): Answer[] => {
    const { approval, household, space } = item;
    if (approval) {
      return [
        {
          label: $t('automation_approvals_yes_all'),
          icon: mdiCheck,
          run: () => answerApproval(item, WorkflowApprovalAnswer.Yes),
        },
        {
          label: $t('automation_approvals_no_all'),
          icon: mdiClose,
          run: () => answerApproval(item, WorkflowApprovalAnswer.No),
        },
      ];
    }
    if (household) {
      const { id, spaceName, ownerName, householdName } = household;
      const failed = $t('frameleaf_households_error');
      return [
        {
          label: $t('frameleaf_households_accept'),
          icon: mdiCheck,
          run: () =>
            answer(
              item,
              () => acceptHouseholdShare({ id }),
              $t('frameleaf_households_accepted', { values: { space: spaceName } }),
              failed,
            ),
        },
        {
          label: $t('frameleaf_households_decline'),
          icon: mdiClose,
          run: () =>
            answer(
              item,
              () => declineHouseholdShare({ id }),
              $t('frameleaf_households_declined', { values: { owner: ownerName || householdName } }),
              failed,
            ),
        },
      ];
    }
    if (space) {
      const { id, albumName: name } = space;
      const failed = $t('frameleaf_spaces_error_invitation');
      return [
        {
          label: $t('frameleaf_spaces_invitation_accept'),
          icon: mdiCheck,
          run: () =>
            answer(
              item,
              async () => {
                await acceptSharedSpaceInvitation({ id });
                eventManager.emit('AlbumShare');
              },
              $t('frameleaf_spaces_invitation_accepted', { values: { name } }),
              failed,
            ),
        },
        {
          label: $t('frameleaf_spaces_invitation_decline'),
          icon: mdiClose,
          run: () =>
            answer(
              item,
              () => declineSharedSpaceInvitation({ id }),
              $t('frameleaf_spaces_invitation_declined', { values: { name } }),
              failed,
            ),
        },
      ];
    }
    return item.needs ? [{ label: $t('frameleaf_bell_see_why'), icon: mdiArrowRight, run: () => open(item) }] : [];
  };

  const open = async (item: BellItem) => {
    const { notification } = item;
    onClose();
    try {
      if (!notification) {
        await goto(Route.workflows());
        return;
      }
      // Marked as read on the way; a refused write must not keep somebody from the page.
      if (!item.read) {
        void change(item, () => look2Bell.setRead([item.id], true), $t('errors.failed_to_update_notification_status'));
      }
      await openNotification(notification);
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    }
  };
  const setRead = (item: BellItem, read: boolean) =>
    change(item, () => look2Bell.setRead([item.id], read), $t('errors.failed_to_update_notification_status'));
  const readAll = async () => {
    const ids = unread.map(({ id }) => id);
    const isCurrentSession = authManager.captureSession();
    // the button goes once nothing is new, and Escape needs the focus in here
    panel?.focus();
    try {
      await look2Bell.setRead(ids, true);
      if (!isCurrentSession()) {
        return;
      }
      said($t('marked_all_as_read'), () => look2Bell.setRead(ids, false));
    } catch (error) {
      if (!isCurrentSession()) {
        return;
      }
      handleError(error, $t('errors.failed_to_update_notification_status'));
    }
  };
  const dismiss = async (item: BellItem) => {
    panel?.focus();
    if (await change(item, () => look2Bell.dismiss([item.id]), $t('errors.frameleaf_notification_dismiss_failed'))) {
      said($t('frameleaf_bell_dismissed'), () => look2Bell.restore([item.id]));
    }
  };

  let retrying = $state(false);
  const tryAgain = async () => {
    retrying = true;
    await look2Bell.load();
    retrying = false;
  };

  const openMenu = (event: MouseEvent | KeyboardEvent, item: BellItem) => {
    if (event instanceof KeyboardEvent && event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const pointer = event instanceof MouseEvent && event.type === 'contextmenu' && event.clientX > 0;
    menuItem = item;
    menuAt = pointer
      ? { x: (event as MouseEvent).clientX, y: (event as MouseEvent).clientY }
      : { x: box.right, y: box.bottom };
  };
</script>

{#snippet row(item: BellItem)}
  {@const title = titleOf(item)}
  {@const body = bodyOf(item)}
  {@const from = fromOf(item)}
  {@const tone = bellTone(item)}
  {@const answers = answersOf(item)}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions (the same menu is on its More button) -->
  <li
    class:is-new={!item.read}
    oncontextmenu={(event) => openMenu(event, item)}
    onkeydown={(event) => openMenu(event, item)}
  >
    {#if from}
      <span class="fl2-bell-face" aria-hidden="true">
        <UserAvatar user={from} size="full" noTitle />
        <i><Icon icon={iconOf(item)} size="13" /></i>
      </span>
    {:else}
      <span class="fl2-bell-icon" data-tone={tone} aria-hidden="true"><Icon icon={iconOf(item)} size="22" /></span>
    {/if}
    <div class="fl2-bell-text">
      <button type="button" class="fl2-bell-open" onclick={() => void open(item)}>
        <strong
          >{title}{#if !item.read}<span class="sr-only">, {$t('frameleaf_notifications_unread')}</span>{/if}</strong
        >
        {#if body}<span>{body}</span>{/if}
      </button>
      {#if item.notification?.assetIds?.length}
        <div class="fl2-bell-photos" aria-hidden="true">
          {#each item.notification.assetIds as id (id)}
            <img src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
          {/each}
        </div>
      {/if}
      {#if answers.length > 0}
        <div class="fl2-bell-does">
          {#each answers as does (does.label)}
            <Button disabled={busy.has(item.id)} onclick={() => void does.run()}>{does.label}</Button>
          {/each}
        </div>
      {/if}
    </div>
    <div class="fl2-bell-end">
      <time datetime={item.at}>{when(item.at)}</time>
      <button
        type="button"
        aria-label={$t('frameleaf_bgwork_feature_more', { values: { name: title } })}
        aria-haspopup="menu"
        title={$t('more')}
        onclick={(event) => openMenu(event, item)}><Icon icon={mdiDotsHorizontal} size="18" aria-hidden /></button
      >
      {#if item.notification}
        <button
          type="button"
          aria-label={$t('frameleaf_notifications_dismiss', { values: { title } })}
          title={$t('dismiss')}
          onclick={() => void dismiss(item)}><Icon icon={mdiClose} size="16" aria-hidden /></button
        >
      {/if}
    </div>
  </li>
{/snippet}

<!-- Escape closes it from anywhere inside -->
<div
  bind:this={panel}
  id="notification-panel"
  class="fl2-bell"
  role="dialog"
  aria-labelledby={titleId}
  tabindex="-1"
  use:focusTrap
  onkeydown={(event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose(true);
    }
  }}
>
  <header>
    <h2 id={titleId}>{$t('notifications')}</h2>
    {#if unread.length > 0}
      <Button onclick={() => void readAll()}>{$t('mark_all_as_read')}</Button>
    {/if}
    <IconButton
      href={commandCenterUrl('notifications', 'email-preferences')}
      label={$t('frameleaf_bell_settings')}
      onclick={() => onClose()}
    >
      <Icon icon={mdiCogOutline} size="20" />
    </IconButton>
    <IconButton label={$t('frameleaf_notifications_close')} onclick={() => onClose(true)}>
      <Icon icon={mdiClose} size="20" />
    </IconButton>
  </header>
  {#if look.isAdvanced}
    <div class="fl2-bell-tabs" role="group" aria-label={$t('frameleaf_bell_show')}>
      {#each BELL_SHOWS as id (id)}
        {@const count = bellCount(bellShown(items, id))}
        <button type="button" aria-pressed={show === id} onclick={() => (show = id)}>
          {$t(`frameleaf_bell_show_${id}` as Translations)}{#if count > 0}<small>{count}</small>{/if}
        </button>
      {/each}
    </div>
  {/if}
  {#if undoable}
    <div class="fl2-bell-undo">
      <span>{undoable.words}</span>
      <Button onclick={undoable.undo}>{$t('undo')}</Button>
    </div>
  {/if}
  <div class="fl2-bell-body">
    {#if look2Bell.incomplete}
      <InlineError compact message={$t('frameleaf_bell_incomplete')} {retrying} onRetry={tryAgain} />
    {/if}
    {#if parts.length === 0 && !look2Bell.incomplete}
      <div class="fl2-bell-none">
        <Icon icon={mdiBellOutline} size="32" aria-hidden />
        <h3>{$t('frameleaf_notifications_empty')}</h3>
        <p>{$t('frameleaf_bell_empty')}</p>
      </div>
    {/if}
    {#each parts as part (part.id)}
      {@const title = $t(`frameleaf_bell_${part.id}` as Translations)}
      {@const fold = !look.isAdvanced && part.id === 'earlier' && !every && part.items.length > FEW}
      <section aria-label={title}>
        <h3>{title}</h3>
        <ul class="fl2-bell-list">
          {#each fold ? part.items.slice(0, FEW) : part.items as item (item.id)}{@render row(item)}{/each}
        </ul>
        {#if fold}
          <Button onclick={() => (every = true)}>
            {$t('frameleaf_files_show_more', { values: { count: part.items.length - FEW } })}
          </Button>
        {/if}
      </section>
    {/each}
  </div>
  {#if busyCount > 0}
    <a class="fl2-bell-busy" href={Route.activity()} onclick={() => onClose()}>
      <Icon icon={mdiProgressClock} size="20" aria-hidden />
      <span>{$t('frameleaf_activity_work_jobs', { values: { count: busyCount } })}</span>
      <Icon icon={mdiChevronRight} size="20" aria-hidden />
    </a>
  {/if}
  <Menu
    label={$t('frameleaf_albums_actions_for', { values: { name: menuItem ? titleOf(menuItem) : '' } })}
    hideTrigger
    bind:at={menuAt}
  >
    {#if menuItem}
      {@const item = menuItem}
      <MenuItem onSelect={() => void open(item)}>
        <Icon icon={mdiArrowRight} size="18" aria-hidden />{$t('open')}
      </MenuItem>
      {#if item.approval || item.household || item.space}
        {#each answersOf(item) as does (does.label)}
          <MenuItem disabled={busy.has(item.id)} onSelect={() => void does.run()}>
            <Icon icon={does.icon} size="18" aria-hidden />{does.label}
          </MenuItem>
        {/each}
      {/if}
      {#if item.notification}
        <div class="fl2-menu-separator" role="separator"></div>
        {#if !item.needs}
          <MenuItem onSelect={() => void setRead(item, !item.read)}>
            <Icon icon={item.read ? mdiEmailOutline : mdiCheckAll} size="18" aria-hidden />
            {$t(item.read ? 'frameleaf_bell_mark_unread' : 'frameleaf_bell_mark_read')}
          </MenuItem>
        {/if}
        <MenuItem onSelect={() => void dismiss(item)}>
          <Icon icon={mdiClose} size="18" aria-hidden />{$t('dismiss')}
        </MenuItem>
      {/if}
    {/if}
  </Menu>
</div>
