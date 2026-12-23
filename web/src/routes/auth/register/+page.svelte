<script lang="ts">
  import LocalHttpsSwitch from '$lib/components/frameleaf/LocalHttpsSwitch.svelte';
  import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
  import { loadLocalSetup, resumeSetup } from '$lib/frameleaf/first-run-setup';

  const savedSetup = loadLocalSetup('new');
  const initialSetup = resumeSetup('new', { local: savedSetup }, false);
  // every visit saves a copy; one that got past the welcome is a setup under way
  const underWay = (savedSetup?.reached ?? 0) > 0;
  let securing = $state(false);
</script>

<FirstRunSetup initial={initialSetup} authenticated={false} credentialsHeld={securing} />
<!--
  FL-2371: the administrator's password is typed here; move to the secure home address first. A setup
  already under way is kept in this address's own storage and would start again over there, so a page
  that resumes one stays where it is.
-->
<LocalHttpsSwitch floating skip={underWay} onPending={(pending) => (securing = pending)} />
