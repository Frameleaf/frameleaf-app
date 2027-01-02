/**
 * Frameleaf 2.0's own part of the shell (FL-2481): one chunk, loaded by `look.loadShell()` only when 2.0 is on.
 * The classic components read it through `look.shell`, which is undefined in the classic look.
 */
import '$lib/frameleaf/look2-album.css';
import '$lib/frameleaf/look2-library.css';
import '$lib/frameleaf/look2-people.css';
import '$lib/frameleaf/look2-sharing.css';
import '$lib/frameleaf/look2-shell.css';
import '$lib/frameleaf/look2-tools.css';
import '$lib/frameleaf/look2-viewer.css';

export { default as AllFilters } from '$lib/components/frameleaf/look2/AllFilters.svelte';
export { default as BarPopover } from '$lib/components/frameleaf/look2/BarPopover.svelte';
export { default as Bell } from '$lib/components/frameleaf/look2/Bell.svelte';
export { default as LayoutIcons } from '$lib/components/frameleaf/look2/LayoutIcons.svelte';
export { default as LibraryCover } from '$lib/components/frameleaf/look2/LibraryCover.svelte';
export { default as Look2Logo } from '$lib/components/frameleaf/look2/Look2Logo.svelte';
export { default as PageIcon } from '$lib/components/frameleaf/look2/PageIcon.svelte';
export { default as RailPageMenu } from '$lib/components/frameleaf/look2/RailPageMenu.svelte';
export { default as RowArrows } from '$lib/components/frameleaf/look2/RowArrows.svelte';
export { default as SectionMenuItems } from '$lib/components/frameleaf/look2/SectionMenuItems.svelte';
export { default as ToolsLayout } from '$lib/components/frameleaf/look2/ToolsLayout.svelte';
export { default as ViewSwitch } from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
export { default as WorkRing } from '$lib/components/frameleaf/look2/WorkRing.svelte';
export { albumPageIcon } from '$lib/frameleaf/page-icons';
export { look2Places } from '$lib/frameleaf/look2-places.svelte';
export { default as SearchBox } from '$lib/components/frameleaf/look2/SearchBox.svelte';
export { default as SearchHead } from '$lib/components/frameleaf/look2/SearchHead.svelte';
