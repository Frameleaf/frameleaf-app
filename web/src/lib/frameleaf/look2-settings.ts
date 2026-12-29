/** What only the 2.0 Settings draws (FL-2492): one chunk, loaded with the Settings page when 2.0 is on. */
import '$lib/frameleaf/look2-settings.css';

export { default as SettingsAlso } from '$lib/components/frameleaf/look2/SettingsAlso.svelte';
export { default as SettingsNav } from '$lib/components/frameleaf/look2/SettingsNav.svelte';
export { default as SettingsPages } from '$lib/components/frameleaf/look2/SettingsPages.svelte';
export { pageAt, settingsPage } from '$lib/frameleaf/look2-settings-pages';
export { inTopBar } from '$lib/frameleaf/look2-settings-search';
