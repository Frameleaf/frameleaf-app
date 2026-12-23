<script lang="ts">
  import LocalHttpsSwitch from '$lib/components/frameleaf/LocalHttpsSwitch.svelte';
  import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
  import { loadLocalSetup, resumeSetup } from '$lib/frameleaf/first-run-setup';

  const initialSetup = resumeSetup('new', { local: loadLocalSetup('new') }, false);
</script>

<FirstRunSetup initial={initialSetup} authenticated={false} />
<!-- FL-2371: the administrator's password is typed here; move to the secure home address first. -->
<LocalHttpsSwitch floating />
