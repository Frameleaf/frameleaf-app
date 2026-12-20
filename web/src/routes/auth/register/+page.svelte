<script lang="ts">
  import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
  import { loadLocalSetup, resumeSetup } from '$lib/frameleaf/first-run-setup';

  const initialSetup = resumeSetup('new', { local: loadLocalSetup('new') }, false);
</script>

<FirstRunSetup initial={initialSetup} authenticated={false} />
