/**
 * Frameleaf 2.0's own part of the shell (FL-2481): one chunk, loaded by `look.loadShell()` only when 2.0 is on.
 * The classic components read it through `look.shell`, which is undefined in the classic look.
 */
import '$lib/frameleaf/look2-sharing.css';
import '$lib/frameleaf/look2-shell.css';

export { default as Look2Logo } from '$lib/components/frameleaf/look2/Look2Logo.svelte';
export { default as RailPageMenu } from '$lib/components/frameleaf/look2/RailPageMenu.svelte';
export { default as SectionMenuItems } from '$lib/components/frameleaf/look2/SectionMenuItems.svelte';
export { default as ToolsLayout } from '$lib/components/frameleaf/look2/ToolsLayout.svelte';
export { default as ViewSwitch } from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
export { look2Places } from '$lib/frameleaf/look2-places.svelte';
