<script lang="ts">
  /**
   * One Frameleaf Desktop computer: the kinds of work it may take from this server, and what it reported about
   * itself. Computers shows it as a page of its own; 2.0's Computers and Work opens it beside the picture (FL-2542).
   */
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { t } from '$lib/frameleaf/american';
  import {
    desktopHardwareProfile,
    desktopProPackStatus,
    desktopTelemetry,
    type Computer,
    type DesktopCategorySwitchesView,
  } from '$lib/frameleaf/computers';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { desktopBudgetGb, modelMemoryGbFor } from '$lib/frameleaf/gpu-model-catalog';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { setDesktopCategorySwitches } from '@frameleaf/sdk';
  import type { Translations } from 'svelte-i18n';

  let { computer, onChanged }: { computer: Computer; onChanged: () => Promise<void> | void } = $props();

  const settingsDraft = getSystemConfigDraft();
  const device = $derived(computer.desktops[0]);
  const profile = $derived(desktopHardwareProfile(computer));
  const pack = $derived(desktopProPackStatus(computer));
  const BYTES_PER_GB = 1024 ** 3;
  const desktopMemorySummary = (computer: Computer) => {
    const profile = desktopHardwareProfile(computer);
    if (!profile) {
      return undefined;
    }
    const bytes = profile.unifiedMemoryBytes ?? profile.gpus?.[0]?.vramBytes ?? profile.systemMemoryBytes;
    if (!bytes || bytes <= 0) {
      return undefined;
    }
    return $t('frameleaf_hardware_memory_value', { values: { gb: Math.round(bytes / BYTES_PER_GB) } });
  };
  // The server's own budget for this computer: the same figure it holds models to.
  const desktopUsableMemoryGb = (computer: Computer): number => {
    for (const desktop of computer.desktops) {
      const gb = desktopBudgetGb(desktopTelemetry(desktop).usableMemoryBytes);
      if (gb > 0) {
        return gb;
      }
    }
    return 0;
  };
  const categoryMemoryShortfall = (
    category: keyof DesktopCategorySwitchesView,
    computer: Computer,
  ): { needs: number; has: number } | null => {
    const usable = desktopUsableMemoryGb(computer);
    if (usable <= 0) {
      return null;
    }
    const configDraft = settingsDraft?.draft;
    const ml = configDraft?.machineLearning;
    const restoration = configDraft?.editing?.restoration;
    let needs: number | null;
    switch (category) {
      case 'descriptions': {
        needs = modelMemoryGbFor('descriptions', ml?.imageDescription?.modelName);
        break;
      }
      case 'restoration': {
        needs = modelMemoryGbFor('restoration', restoration?.restorationModel);
        break;
      }
      case 'speech': {
        needs = modelMemoryGbFor('studio', ml?.speech?.modelName);
        break;
      }
      case 'ai': {
        const searchNeeds = modelMemoryGbFor('search', ml?.clip?.modelName);
        const faceNeeds = modelMemoryGbFor('faces', ml?.facialRecognition?.modelName);
        const mins = [searchNeeds, faceNeeds].filter((value): value is number => value !== null);
        needs = mins.length > 0 ? Math.min(...mins) : null;
        break;
      }
      default: {
        needs = null;
      }
    }
    return needs !== null && needs > usable ? { needs, has: usable } : null;
  };
  let desktopNotice = $state('');
  let categorySaving = $state(false);
  const DESKTOP_CATEGORIES: readonly (keyof DesktopCategorySwitchesView)[] = [
    'ai',
    'descriptions',
    'speech',
    'studio',
    'restoration',
  ];
  const categoryValues = (computer: Computer): DesktopCategorySwitchesView => ({
    ai: true,
    descriptions: true,
    speech: true,
    studio: true,
    restoration: true,
    ...desktopTelemetry(computer.desktops[0]).categorySwitches,
  });
  const setCategorySwitch = async (computer: Computer, key: keyof DesktopCategorySwitchesView, enabled: boolean) => {
    const device = computer.desktops[0];
    if (!device || categorySaving) {
      return;
    }
    categorySaving = true;
    desktopNotice = '';
    const body = { ...categoryValues(computer), [key]: enabled };
    try {
      await setDesktopCategorySwitches({ id: device.id, desktopCategorySwitchesDto: body });
      await onChanged();
      desktopNotice = $t('frameleaf_computers_categories_saved');
    } catch {
      desktopNotice = $t('frameleaf_computers_categories_failed');
    } finally {
      categorySaving = false;
    }
  };
  const switches = $derived(categoryValues(computer));
</script>

<Said message={desktopNotice} onDismiss={() => (desktopNotice = '')} />
<Section
  title={$t('frameleaf_computers_detail_categories')}
  description={$t('frameleaf_computers_detail_categories_description', {
    values: { name: computer.name },
  })}
>
  {#each DESKTOP_CATEGORIES as category (category)}
    {@const shortfall = categoryMemoryShortfall(category, computer)}
    {@const blockedByHardware = (category === 'restoration' && pack !== null && !pack.installed) || !!shortfall}
    <Row
      label={$t(`frameleaf_computers_category_${category}` as Translations)}
      help={shortfall
        ? $t('frameleaf_computers_category_needs_memory', {
            values: { needs: shortfall.needs, name: computer.name, has: shortfall.has },
          })
        : $t(`frameleaf_computers_category_${category}_help` as Translations)}
    >
      <Switch
        label={$t(`frameleaf_computers_category_${category}` as Translations)}
        checked={shortfall ? false : switches[category]}
        held={categorySaving || blockedByHardware}
        onChange={(value) => void setCategorySwitch(computer, category, value)}
      />
    </Row>
  {/each}
</Section>

<Section title={$t('frameleaf_computers_detail_hardware')}>
  {@const usableGb = desktopUsableMemoryGb(computer)}
  <Facts
    rows={[
      {
        label: $t('frameleaf_computers_fact_gpu'),
        value:
          [computer.card, desktopMemorySummary(computer)].filter(Boolean).join(' · ') ||
          $t('frameleaf_computers_fact_unknown'),
      },
      ...(usableGb > 0
        ? [
            {
              label: $t('frameleaf_computers_fact_usable_memory'),
              value: $t('frameleaf_computers_fact_usable_memory_value', { values: { gb: usableGb } }),
            },
          ]
        : []),
      {
        label: $t('frameleaf_computers_fact_engines'),
        value:
          profile?.installedEngines && profile.installedEngines.length > 0
            ? profile.installedEngines.join(', ')
            : $t('frameleaf_computers_fact_standard_engines'),
      },
      {
        label: $t('frameleaf_computers_fact_video_encoders'),
        value:
          profile?.hardwareEncoders && profile.hardwareEncoders.length > 0
            ? profile.hardwareEncoders.join(', ')
            : $t('frameleaf_computers_fact_none'),
      },
      {
        label: $t('frameleaf_computers_fact_pro_pack'),
        value: pack
          ? pack.installed
            ? $t('frameleaf_computers_pack_pro_installed', {
                values: { version: pack.version ?? '' },
              })
            : pack.available
              ? $t('frameleaf_computers_pack_pro_optional')
              : $t('frameleaf_computers_pack_pro_unavailable')
          : $t('frameleaf_computers_pack_standard'),
      },
      ...(profile?.runtimeEpoch !== undefined && profile?.runtimeEpoch !== null
        ? [
            {
              label: $t('frameleaf_computers_fact_epochs'),
              value: $t('frameleaf_computers_fact_epochs_value', {
                values: { runtime: profile.runtimeEpoch, catalogue: profile.catalogueEpoch ?? '—' },
              }),
            },
          ]
        : []),
      ...(device?.lastSeenAt
        ? [
            {
              label: $t('frameleaf_computers_fact_last_seen'),
              value: formatDateTime(new Date(device.lastSeenAt), {}, $locale),
            },
          ]
        : []),
    ]}
  />
</Section>
