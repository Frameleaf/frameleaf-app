<script lang="ts">
  /**
   * The switch for a server without HTTPS. Rarely needed now that a home address has a secure one,
   * so it waits under a fold, which opens by itself when the switch is on or is the way on.
   */
  import LocalSwitch from "./LocalSwitch.svelte";
  let {
    checked = $bindable(false),
    disabled = false,
    needed = false,
  }: { checked?: boolean; disabled?: boolean; needed?: boolean } = $props();
  let open = $state(false);
  $effect(() => {
    if (checked || needed) open = true;
  });
</script>

<details class="fold" bind:open>
  <summary>Server Without HTTPS</summary>
  <div class="fold-body"><LocalSwitch bind:checked {disabled} /></div>
</details>
