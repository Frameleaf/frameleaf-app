<script lang="ts">
  import {
    defaultProvider,
    type ActionDefaultProviderOptions,
  } from '../../services/command-palette-manager.svelte.js';
  import CommandPaletteProvider from './CommandPaletteProvider.svelte';

  const options: ActionDefaultProviderOptions = $props();
</script>

<CommandPaletteProvider providers={[defaultProvider(options)]} />
