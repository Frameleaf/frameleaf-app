<script lang="ts">
  /**
   * Server & updates › After the update (FL-2032, the approved prototype's `care/doctor.jsx`
   * `AfterUpdate`): what Frameleaf found when it counted the library again after the last update
   * (FL-954). "Check again" counts once more, for a drive that has been plugged back in. Going back to
   * the version before belongs to FL-773 and is not here.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { afterUpdateState } from '$lib/components/frameleaf/settings/server-settings/after-update';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { isTabHidden } from '$lib/frameleaf/quiet-poll';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getUpgradeCheck,
    repeatUpgradeCheck,
    UpgradeCheckFindingReason,
    type UpgradeCheckFindingDto,
    type UpgradeCheckResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCalendarAlertOutline,
    mdiCheckDecagramOutline,
    mdiFolderAlertOutline,
    mdiHarddiskRemove,
    mdiImageOutline,
    mdiProgressCheck,
    mdiRefresh,
    mdiUpdate,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const POLL_MS = 5000;

  let check = $state<UpgradeCheckResponseDto>();
  let failed = $state(false);
  let again = $state(false);

  let reads = 0;
  let reading = false;
  const load = async () => {
    if (reading) {
      return;
    }
    reading = true;
    const read = ++reads;
    try {
      const answer = await getUpgradeCheck();
      // "Check again" was asked since: its answer is the newer one
      if (read === reads) {
        check = answer;
        failed = false;
      }
    } catch {
      failed = !check;
    } finally {
      reading = false;
    }
  };
  const repeat = async () => {
    again = true;
    reads++;
    try {
      check = await repeatUpgradeCheck();
    } catch (error) {
      handleError(error, $t('frameleaf_after_update_failed'));
    } finally {
      again = false;
    }
  };
  onMount(() => {
    void load();
    // the check after an update runs as the server starts: this page waits for it
    const timer = setInterval(() => check?.checking && !isTabHidden() && void load(), POLL_MS);
    return () => clearInterval(timer);
  });

  const status = $derived(check ? (again ? 'checking' : afterUpdateState(check)) : undefined);
  const trouble = $derived(status === 'drive' || status === 'different');
  const version = $derived((check?.toVersion ?? '').replace(/^v/, ''));
  const count = (value: number | null) => formatCount(value ?? 0, $locale);
  const day = (iso: string | null | undefined) =>
    iso ? formatDate(new Date(iso), { dateStyle: 'medium' }, $locale) : '–';
  const placeOf = (finding: UpgradeCheckFindingDto) => finding.name ?? $t('frameleaf_after_update_own');

  const ICONS = {
    none: mdiUpdate,
    checking: mdiProgressCheck,
    ok: mdiCheckDecagramOutline,
    drive: mdiHarddiskRemove,
    different: mdiAlertCircleOutline,
  };
  const hero = $derived.by(() => {
    const values = { version, name: check?.findings[0] ? placeOf(check.findings[0]) : '' };
    switch (status) {
      case 'checking': {
        return {
          // the version a waiting check is for is not known until it has run
          title: again
            ? $t('frameleaf_after_update_checking_title', { values })
            : $t('frameleaf_overview_after_checking'),
          body: $t('frameleaf_after_update_checking_body'),
        };
      }
      case 'ok': {
        return { title: $t('frameleaf_after_update_ok_title', { values }), body: $t('frameleaf_after_update_ok_body') };
      }
      case 'drive': {
        return {
          title: $t('frameleaf_after_update_drive_title', { values }),
          body: $t('frameleaf_after_update_drive_body'),
        };
      }
      case 'different': {
        return {
          title: $t('frameleaf_after_update_different_title', { values }),
          body: $t('frameleaf_after_update_different_body'),
        };
      }
      default: {
        return { title: $t('frameleaf_after_update_none_title'), body: $t('frameleaf_after_update_none_body') };
      }
    }
  });

  const describe = (finding: UpgradeCheckFindingDto) => {
    switch (finding.reason) {
      case UpgradeCheckFindingReason.DriveMissing: {
        return {
          icon: mdiHarddiskRemove,
          name: $t('frameleaf_after_update_found_drive', { values: { name: placeOf(finding) } }),
          detail: $t('frameleaf_after_update_found_drive_body'),
        };
      }
      case UpgradeCheckFindingReason.PhotosFewer: {
        return {
          icon: mdiImageOutline,
          name: $t('frameleaf_after_update_found_fewer', {
            values: { count: Math.max(0, (finding.before ?? 0) - (finding.after ?? 0)) },
          }),
          detail: $t('frameleaf_after_update_found_fewer_body', {
            values: { before: count(finding.before), after: count(finding.after) },
          }),
        };
      }
      case UpgradeCheckFindingReason.NewestEarlier: {
        return {
          icon: mdiCalendarAlertOutline,
          name: $t('frameleaf_after_update_found_newest'),
          detail: finding.afterAt
            ? $t('frameleaf_after_update_found_newest_body', {
                values: { before: day(finding.beforeAt), after: day(finding.afterAt) },
              })
            : $t('frameleaf_after_update_found_newest_gone', { values: { before: day(finding.beforeAt) } }),
        };
      }
      default: {
        return {
          icon: mdiFolderAlertOutline,
          name: $t('frameleaf_after_update_found_folder', {
            values: { name: finding.path?.split('/').pop() || placeOf(finding) },
          }),
          detail: $t('frameleaf_after_update_found_folder_body', { values: { count: finding.before ?? 0 } }),
        };
      }
    }
  };

  const facts = $derived(
    check?.checked
      ? [
          { label: $t('photos'), value: count(check.checked.photos) },
          { label: $t('videos'), value: count(check.checked.videos) },
          { label: $t('frameleaf_after_update_newest'), value: day(check.checked.newestAt) },
          ...(check.checked.folders.length > 0
            ? [
                {
                  label: $t('frameleaf_after_update_folders'),
                  value: new Intl.ListFormat($locale, { type: 'conjunction' }).format(check.checked.folders),
                },
              ]
            : []),
        ]
      : [],
  );
</script>

<KitPage>
  {#if failed}
    <InlineError message={$t('frameleaf_cc_section_load_failed')} onRetry={load} />
  {:else if !check || !status}
    <ListSkeleton />
  {:else}
    <Hero
      tone={trouble ? 'warn' : status === 'ok' ? 'good' : 'quiet'}
      icon={ICONS[status]}
      title={hero.title}
      body={hero.body}
      label={$t('frameleaf_after_update_title')}
    >
      {#snippet actions()}
        {#if trouble || (again && check?.state === 'attention')}
          <Button disabled={again} onclick={() => void repeat()}
            ><Icon icon={mdiRefresh} size="1em" aria-hidden />{$t('frameleaf_overview_check_again')}</Button
          >
        {/if}
      {/snippet}
    </Hero>

    {#if trouble}
      <Section title={$t('frameleaf_after_update_different')}>
        <ItemList noMeasure>
          {#each check.findings as finding, index (index)}
            {@const row = describe(finding)}
            <Item
              icon={row.icon}
              name={row.name}
              detail={row.detail}
              tone="warn"
              status={$t('frameleaf_after_update_pill')}
            />
          {/each}
        </ItemList>
      </Section>
    {:else if status === 'ok'}
      <Section title={$t('frameleaf_after_update_checked')}>
        <Facts rows={facts} />
      </Section>
    {/if}
  {/if}
</KitPage>
