<script lang="ts">
  import { t } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { helpLinks } from '$lib/frameleaf/help-links.svelte';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const mapDraft = $derived(draftStore.draft.map);
  const defaultMapConfig = $derived(draftStore.defaults.map);
  const geocodingConfig = $derived(draftStore.draft.reverseGeocoding);
  const reverseGeocodingDocHref = $derived(helpLinks.docs('features/reverse-geocoding'));

  let customModeSelected = $state(false);

  const hasCustomStyleUrls = $derived(
    mapDraft.lightStyle !== defaultMapConfig.lightStyle || mapDraft.darkStyle !== defaultMapConfig.darkStyle,
  );
  const usingCustomStyle = $derived(customModeSelected || hasCustomStyleUrls);
  const styleFieldsDisabled = $derived(isLocked || !mapDraft.enabled || !usingCustomStyle);

  const mapLookChoices = $derived([
    { value: 'standard', label: $t('frameleaf_server_maps_standard') },
    { value: 'custom', label: $t('frameleaf_server_maps_custom') },
  ]);

  function restoreStandardStyles() {
    customModeSelected = false;
    draftStore.draft.map.lightStyle = defaultMapConfig.lightStyle;
    draftStore.draft.map.darkStyle = defaultMapConfig.darkStyle;
  }

  function handleLookSelection(mode: string) {
    if (mode === 'custom') {
      customModeSelected = true;
      return;
    }
    restoreStandardStyles();
  }
</script>

<KitPage>
  <Section title={$t('frameleaf_server_maps_together')}>
    <Row
      label={$t('frameleaf_server_maps_show')}
      help={mapDraft.enabled ? $t('frameleaf_server_maps_show_on') : $t('frameleaf_server_maps_show_off')}
    >
      <Switch
        label={$t('frameleaf_server_maps_show')}
        checked={mapDraft.enabled}
        held={isLocked}
        onChange={(enabled) => {
          draftStore.draft.map.enabled = enabled;
        }}
      />
    </Row>

    <Row
      label={$t('frameleaf_server_maps_name')}
      help={geocodingConfig.enabled ? $t('frameleaf_server_maps_name_on') : $t('frameleaf_server_maps_name_off')}
      link={reverseGeocodingDocHref
        ? { text: $t('frameleaf_server_maps_name_more'), href: reverseGeocodingDocHref, external: true }
        : undefined}
    >
      <Switch
        label={$t('frameleaf_server_maps_name')}
        checked={geocodingConfig.enabled}
        held={isLocked}
        onChange={(enabled) => {
          draftStore.draft.reverseGeocoding.enabled = enabled;
        }}
      />
    </Row>

    <Row
      label={$t('frameleaf_server_maps_look')}
      help={usingCustomStyle ? $t('frameleaf_server_maps_look_custom') : $t('frameleaf_server_maps_look_standard')}
    >
      {#if mapDraft.enabled}
        <SegmentedControl
          label={$t('frameleaf_server_maps_look')}
          options={mapLookChoices}
          value={usingCustomStyle ? 'custom' : 'standard'}
          disabled={isLocked}
          onChange={handleLookSelection}
        />
      {:else}
        <span class="status-muted">{$t('frameleaf_server_maps_is_off')}</span>
      {/if}
    </Row>

    <Advanced summary={$t('frameleaf_server_maps_advanced')} open={usingCustomStyle}>
      <p class="style-note">{$t('frameleaf_server_maps_style_about')}</p>

      <Row label={$t('frameleaf_server_maps_style_light')}>
        <Field
          wide
          type="url"
          label={$t('frameleaf_server_maps_style_light')}
          value={mapDraft.lightStyle}
          disabled={styleFieldsDisabled}
          onChange={(urlValue) => {
            draftStore.draft.map.lightStyle = urlValue;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_server_maps_style_dark')}>
        <Field
          wide
          type="url"
          label={$t('frameleaf_server_maps_style_dark')}
          value={mapDraft.darkStyle}
          disabled={styleFieldsDisabled}
          onChange={(urlValue) => {
            draftStore.draft.map.darkStyle = urlValue;
          }}
        />
      </Row>

      {#if usingCustomStyle}
        <Row label={$t('frameleaf_server_maps_back')} help={$t('frameleaf_server_maps_back_help')}>
          <Button disabled={isLocked} onclick={restoreStandardStyles}>
            {$t('frameleaf_server_maps_back_action')}
          </Button>
        </Row>
      {/if}
    </Advanced>
  </Section>

  <SettingActions keys={['map', 'reverseGeocoding']} disabled={isLocked} />
</KitPage>

<style>
  .status-muted {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }

  .style-note {
    max-width: 640px;
    margin: 0;
    padding-bottom: var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
</style>
