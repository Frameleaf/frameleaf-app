<script lang="ts">
  /**
   * Your preferences › Look & playback (FL-368, after the approved prototype
   * `settings-v2/server/preferences.jsx`): the same device preferences as before in four headed
   * groups, with the theme and the date format each as one choice instead of a switch and a field.
   *
   * Everything here but "Show albums", "Show archived photos in search" and "Let uploads bring back
   * deleted photos" is kept on this device and applies as it is chosen, as it always has. Those three
   * are account preferences and keep the Save bar. Language also saves the account's notification language immediately.
   * ACCOUNT-P3 added "Use less movement", "Open the library in", "Show file names in Work view"
   * and "Show archived photos in search", and moved "Dates and numbers" up to Appearance.
   */
  import { invalidateAll } from '$app/navigation';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import TileBadgesSettings from '$lib/components/frameleaf/settings/TileBadgesSettings.svelte';
  import { fallbackLocale, locales } from '$lib/constants';
  import { libraryView } from '$lib/frameleaf/library-view.svelte';
  import {
    DEFAULT_LIBRARY_LAYOUT,
    LIBRARY_LAYOUTS,
    libraryPreferenceKey,
    type LibraryLayout,
  } from '$lib/frameleaf/library-session';
  import { formatDateTime, type DisplayFormat } from '$lib/frameleaf/date-format';
  import { saveNotificationLanguage } from '$lib/frameleaf/notification-language';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import {
    alwaysLoadOriginalFile,
    alwaysLoadOriginalVideo,
    autoPlayVideo,
    lang,
    libraryStartLayout,
    locale,
    loopVideo,
    playVideoThumbnailOnHover,
    showDeleteModal,
  } from '$lib/stores/preferences.store';
  import { reduceMotion } from '$lib/stores/reduce-motion.store';
  import { systemFont } from '$lib/stores/system-font.store';
  import { createDateFormatter, findLocale } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { convertBCP47, languageChoices, languageCodeFor, setLanguage } from '$lib/utils/i18n';
  import { AssetOrder } from '@frameleaf/sdk';
  import { ThemePreference, themeManager } from '@frameleaf/ui';
  import { onMount } from 'svelte';
  import { locale as i18nLocale, t } from 'svelte-i18n';

  let time = $state(new Date());

  onMount(() => {
    const interval = setInterval(() => {
      time = new Date();
    }, 1000);

    return () => {
      clearInterval(interval);
    };
  });

  // a regional tag (ja-JP) selects its language file (ja)
  const language = $derived(languageCodeFor($lang));
  // FL-708 (B4): the shipped languages, plus the one in use if it isn't one of them.
  const languageOptions = $derived(
    languageChoices(language).map((entry) => ({ label: entry.name, value: convertBCP47(entry.code) })),
  );
  let languageSelection = $derived(
    languageOptions.some((option) => option.value === language) ? (language ?? 'en') : 'en',
  );
  let savingLanguage = $state(false);
  const onLanguage = async (value: string) => {
    if (savingLanguage) {
      return;
    }
    const previousSelection = languageSelection;
    languageSelection = value;
    savingLanguage = true;
    try {
      await saveNotificationLanguage(value);
      $lang = value;
      await setLanguage(value);
      await invalidateAll();
    } catch (error) {
      languageSelection = language ?? previousSelection;
      handleError(error, $t('errors.unable_to_save_settings'));
    } finally {
      savingLanguage = false;
    }
  };

  const localeOptions = $derived.by(() => {
    const names = new Intl.DisplayNames([convertBCP47(languageCodeFor($lang) ?? 'en')], { type: 'language' });
    return locales
      .filter(({ code }) => Intl.NumberFormat.supportedLocalesOf(code).length > 0)
      .map(({ name, code }) => ({ label: names.of(code) ?? name, value: code }));
  });

  let editedLocale = $derived(findLocale($locale).code);
  let sample: string = $derived(createDateFormatter(editedLocale).formatDateTime(time));
  const customLocale = $derived(findLocale(editedLocale).code || fallbackLocale.code);

  // The account preferences on this page; "Show archived photos in search" is ACCOUNT-P3, "Let uploads
  // bring back deleted photos" FL-556.
  const albums = createOwnPreferencesDraft([
    'albums.defaultAssetOrder',
    'develop.importXmpEdits',
    'search.includeArchived',
    'search.classic',
    'boards.showInPhotos',
    'trash.reuploadUntil',
    'display.dateFormat',
    'display.hourCycle',
  ]);

  /** FL-556: a 24-hour window, turned on here and off by itself (the server caps it at 24 hours). */
  const REUPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;
  const reuploadUntil = $derived(Date.parse(albums.draft['trash.reuploadUntil']));
  const reuploadOpen = $derived(reuploadUntil > time.getTime());

  /**
   * ACCOUNT-P3: until "Open the library in" is chosen, the library opens in the layout used last on
   * this device, so the choice shows that one.
   */
  const lastLayout = $derived.by((): LibraryLayout => {
    try {
      const stored = JSON.parse(localStorage.getItem(libraryPreferenceKey(authManager.user.id)) ?? 'null');
      return LIBRARY_LAYOUTS.includes(stored?.layout) ? stored.layout : DEFAULT_LIBRARY_LAYOUT;
    } catch {
      return DEFAULT_LIBRARY_LAYOUT;
    }
  });
</script>

<!-- The Save bar is for the account preferences ("Show albums", "Show archived photos in search"); the rest of the page is kept on this device as it is chosen. -->
<OwnPreferencesForm store={albums}>
  <KitPage>
    <Section
      title={$t('frameleaf_prefs_look_appearance')}
      description={$t('frameleaf_prefs_look_appearance_description')}
    >
      <Row
        label={$t('frameleaf_prefs_look_theme')}
        help={themeManager.preference === ThemePreference.System
          ? $t('frameleaf_prefs_look_theme_help_device')
          : $t('frameleaf_prefs_look_theme_help_chosen')}
      >
        <SegmentedControl
          label={$t('frameleaf_prefs_look_theme')}
          options={[
            { value: ThemePreference.System, label: $t('frameleaf_prefs_look_theme_device') },
            { value: ThemePreference.Light, label: $t('frameleaf_prefs_look_theme_light') },
            { value: ThemePreference.Dark, label: $t('frameleaf_prefs_look_theme_dark') },
          ]}
          value={themeManager.preference}
          onChange={(value) => themeManager.setPreference(value as ThemePreference)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_language')} help={$t('frameleaf_prefs_look_language_help')}>
        <Select
          label={$t('frameleaf_prefs_look_language')}
          value={languageSelection}
          options={languageOptions}
          disabled={savingLanguage}
          onChange={onLanguage}
        />
      </Row>
      <Row
        label={$t('frameleaf_prefs_look_dates')}
        help={$t('frameleaf_prefs_look_dates_help', { values: { sample } })}
      >
        <SegmentedControl
          label={$t('frameleaf_prefs_look_dates')}
          options={[
            { value: 'device', label: $t('frameleaf_prefs_look_dates_device') },
            { value: 'region', label: $t('frameleaf_prefs_look_dates_region') },
          ]}
          value={$locale === 'default' ? 'device' : 'region'}
          onChange={(value) => ($locale = value === 'device' ? 'default' : fallbackLocale.code)}
        />
        {#if $locale !== 'default'}
          <Select
            label={$t('frameleaf_prefs_look_region')}
            value={customLocale}
            options={localeOptions}
            onChange={(value) => ($locale = value)}
          />
        {/if}
      </Row>
      <!-- FL-783: the account's date order and clock, whatever the language (prototype preferences.jsx). -->
      <Row label={$t('frameleaf_prefs_look_date_format')} help={$t('frameleaf_prefs_look_date_format_help')}>
        <Select
          label={$t('frameleaf_prefs_look_date_format')}
          value={albums.draft['display.dateFormat']}
          options={[
            { value: 'auto', label: $t('frameleaf_prefs_look_format_auto') },
            { value: 'iso', label: '2026-11-01' },
            { value: 'dmy', label: '01/11/2026' },
            { value: 'mdy', label: '11/01/2026' },
          ]}
          onChange={(value) => albums.set('display.dateFormat', value as DisplayFormat['dateFormat'])}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_time_format')} help={$t('frameleaf_prefs_look_time_format_help')}>
        <Select
          label={$t('frameleaf_prefs_look_time_format')}
          value={albums.draft['display.hourCycle']}
          options={[
            { value: 'auto', label: $t('frameleaf_prefs_look_format_auto') },
            { value: 'h12', label: $t('frameleaf_prefs_look_time_format_h12') },
            { value: 'h23', label: $t('frameleaf_prefs_look_time_format_h23') },
          ]}
          onChange={(value) => albums.set('display.hourCycle', value as DisplayFormat['hourCycle'])}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_system_font')} help={$t('frameleaf_prefs_look_system_font_help')}>
        {#snippet details()}
          <span class="font-samples" aria-hidden="true">
            <span class="font-sample is-frameleaf" class:is-on={!$systemFont}>
              <small>{$t('frameleaf_prefs_look_system_font_frameleaf')}</small>
              {$t('frameleaf_prefs_look_system_font_sample')}
            </span>
            <span class="font-sample is-system" class:is-on={$systemFont}>
              <small>{$t('frameleaf_prefs_look_system_font_system')}</small>
              {$t('frameleaf_prefs_look_system_font_sample')}
            </span>
          </span>
        {/snippet}
        <Switch
          label={$t('frameleaf_prefs_look_system_font')}
          checked={$systemFont}
          onChange={(value) => ($systemFont = value)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_motion')} help={$t('frameleaf_prefs_look_motion_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_motion')}
          checked={$reduceMotion}
          onChange={(value) => ($reduceMotion = value)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_prefs_look_browsing')}>
      <Row label={$t('frameleaf_prefs_look_start')} help={$t('frameleaf_prefs_look_start_help')}>
        <SegmentedControl
          label={$t('frameleaf_prefs_look_start')}
          options={[
            { value: 'timeline', label: $t('frameleaf_library_layout_timeline') },
            { value: 'browse', label: $t('frameleaf_library_layout_browse') },
            { value: 'work', label: $t('frameleaf_library_layout_work') },
          ]}
          value={$libraryStartLayout ?? lastLayout}
          onChange={(value) => ($libraryStartLayout = value as LibraryLayout)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_albums')} help={$t('frameleaf_prefs_look_albums_help')}>
        <SegmentedControl
          label={$t('frameleaf_prefs_look_albums')}
          options={[
            { value: AssetOrder.Desc, label: $t('newest_first') },
            { value: AssetOrder.Asc, label: $t('oldest_first') },
          ]}
          value={albums.draft['albums.defaultAssetOrder']}
          onChange={(value) => albums.set('albums.defaultAssetOrder', value as AssetOrder)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_quick_filters')} help={$t('frameleaf_prefs_look_quick_filters_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_quick_filters')}
          checked={libraryView.value.quickFilters}
          onChange={(quickFilters) => libraryView.set({ quickFilters })}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_file_names')} help={$t('frameleaf_prefs_look_file_names_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_file_names')}
          checked={libraryView.value.workNames}
          onChange={(workNames) => libraryView.set({ workNames })}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_archived')} help={$t('frameleaf_prefs_look_archived_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_archived')}
          checked={albums.draft['search.includeArchived']}
          onChange={(value) => albums.set('search.includeArchived', value)}
        />
      </Row>
      {#if featureFlagsManager.value.assistant}
        <!-- FL-918: the same choice as the Library Assistant / Classic search switch on the search page. -->
        <Row
          label={$t('frameleaf_prefs_look_classic_search')}
          help={$t('frameleaf_prefs_look_classic_search_help', { values: { name: $t('frameleaf_assistant_name') } })}
        >
          <Switch
            label={$t('frameleaf_prefs_look_classic_search')}
            checked={albums.draft['search.classic']}
            onChange={(value) => albums.set('search.classic', value)}
          />
        </Row>
      {/if}
    </Section>

    <!-- FL-1986 (prototype `settings-v2/server/preferences.jsx`, "Boards"). -->
    <Section title={$t('frameleaf_pro_title')}>
      <Row
        label={$t('frameleaf_prefs_look_boards_in_photos')}
        help={$t(
          albums.draft['boards.showInPhotos']
            ? 'frameleaf_prefs_look_boards_in_photos_on_help'
            : 'frameleaf_prefs_look_boards_in_photos_help',
        )}
      >
        <Switch
          label={$t('frameleaf_prefs_look_boards_in_photos')}
          checked={albums.draft['boards.showInPhotos']}
          held={albums.saving}
          onChange={(value) => albums.set('boards.showInPhotos', value)}
        />
      </Row>
    </Section>

    <!-- FL-852 (prototype `settings-v2/quick-wins.jsx`, "Badges on photo tiles"): kept on this device. -->
    <TileBadgesSettings />

    <Section title={$t('frameleaf_prefs_look_media')}>
      <Row label={$t('frameleaf_prefs_look_full_quality')} help={$t('frameleaf_prefs_look_full_quality_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_full_quality')}
          checked={$alwaysLoadOriginalFile}
          onChange={(value) => ($alwaysLoadOriginalFile = value)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_hover')} help={$t('frameleaf_prefs_look_hover_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_hover')}
          checked={$playVideoThumbnailOnHover}
          onChange={(value) => ($playVideoThumbnailOnHover = value)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_auto_play')} help={$t('frameleaf_prefs_look_auto_play_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_auto_play')}
          checked={$autoPlayVideo}
          onChange={(value) => ($autoPlayVideo = value)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_loop')} help={$t('frameleaf_prefs_look_loop_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_loop')}
          checked={$loopVideo}
          onChange={(value) => ($loopVideo = value)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_original_video')} help={$t('frameleaf_prefs_look_original_video_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_original_video')}
          checked={$alwaysLoadOriginalVideo}
          onChange={(value) => ($alwaysLoadOriginalVideo = value)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_prefs_look_safety')}>
      <Row label={$t('frameleaf_develop_import_setting')} help={$t('frameleaf_develop_import_description')}>
        <Switch
          label={$t('frameleaf_develop_import_setting')}
          checked={albums.draft['develop.importXmpEdits']}
          onChange={(value) => albums.set('develop.importXmpEdits', value)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_ask_delete')} help={$t('frameleaf_prefs_look_ask_delete_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_ask_delete')}
          checked={$showDeleteModal}
          onChange={(value) => ($showDeleteModal = value)}
        />
      </Row>
      <Row
        label={$t('frameleaf_prefs_look_reupload')}
        help={reuploadOpen
          ? $t('frameleaf_prefs_look_reupload_help_on', {
              values: {
                until: formatDateTime(
                  new Date(reuploadUntil),
                  { weekday: 'short', hour: 'numeric', minute: '2-digit' },
                  $i18nLocale ?? 'default',
                ),
              },
            })
          : $t('frameleaf_prefs_look_reupload_help')}
      >
        <Switch
          label={$t('frameleaf_prefs_look_reupload')}
          checked={reuploadOpen}
          onChange={(value) =>
            albums.set('trash.reuploadUntil', value ? new Date(Date.now() + REUPLOAD_WINDOW_MS).toISOString() : '')}
        />
      </Row>
    </Section>
  </KitPage>
</OwnPreferencesForm>

<style>
  .font-samples {
    display: grid;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-3);
  }
  .font-sample {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-1) var(--fl-space-3);
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-text);
    font-size: var(--fl-font-size);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .font-sample.is-on {
    border-color: var(--fl-accent);
  }
  .font-sample small {
    min-width: 72px;
    color: var(--fl-muted);
    font-family: var(--fl-family-ui);
    font-size: var(--fl-font-small);
  }
  .font-sample.is-frameleaf {
    font-family: 'Inter', sans-serif;
  }
  .font-sample.is-system {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, system-ui, sans-serif;
  }
</style>
