<script lang="ts">
  import { t } from 'svelte-i18n';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextArea from '$lib/components/frameleaf/settings/kit/TextArea.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

  const draftStore = requireSystemConfigDraft();
  const isLockedByConfigFile = $derived(featureFlagsManager.value.configFile);
  const themeConfig = $derived(draftStore.draft.theme);
  const customStylingActive = $derived(themeConfig.customCssEnabled ?? true);

  function updateCustomCssEnabled(active: boolean) {
    draftStore.draft.theme.customCssEnabled = active;
  }

  function updateCustomCssSource(cssSource: string) {
    draftStore.draft.theme.customCss = cssSource;
  }
</script>

<KitPage>
  <Notice title={$t('frameleaf_srvadv_styling_who')}>
    {$t('frameleaf_srvadv_styling_risk')}
  </Notice>

  <Section title={$t('frameleaf_srvadv_styling_section')}>
    <Row
      label={$t('frameleaf_srvadv_styling_use')}
      help={customStylingActive ? $t('frameleaf_srvadv_styling_use_on') : $t('frameleaf_srvadv_styling_use_off')}
    >
      <Switch
        label={$t('frameleaf_srvadv_styling_use')}
        checked={customStylingActive}
        held={isLockedByConfigFile}
        onChange={updateCustomCssEnabled}
      />
    </Row>

    <Row label={$t('frameleaf_srvadv_styling_sheet')} help={$t('frameleaf_srvadv_styling_sheet_help')} />

    <TextArea
      code
      rows={12}
      label={$t('frameleaf_srvadv_styling_sheet')}
      value={themeConfig.customCss}
      disabled={isLockedByConfigFile}
      onChange={updateCustomCssSource}
    />
  </Section>

  <SettingActions keys={['theme']} disabled={isLockedByConfigFile} />
</KitPage>
