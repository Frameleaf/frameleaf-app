import cabin from '$lib/assets/frameleaf/auth-cabin.webp';
import summit from '$lib/assets/frameleaf/auth-summit.webp';
import campfire from '$lib/assets/frameleaf/setup-campfire.webp';
import dog from '$lib/assets/frameleaf/setup-dog.webp';
import hiking from '$lib/assets/frameleaf/setup-hiking.webp';
import kayak from '$lib/assets/frameleaf/setup-kayak.webp';
import '$lib/frameleaf/look2-setup.css';
import '$lib/frameleaf/look2-signin.css';

export { default as SetupPhoto } from '$lib/components/frameleaf/look2/SetupPhoto.svelte';
export { default as SetupTop } from '$lib/components/frameleaf/look2/SetupTop.svelte';
export { default as SetupView } from '$lib/components/frameleaf/look2/SetupView.svelte';

/** What is on its way to Frameleaf in the two import pictures: the photos setup has beside its steps anyway. */
export const importPhotos = { google: [dog, hiking, kayak], icloud: [campfire, cabin, summit] };
