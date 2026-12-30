<script lang="ts">
  import Icon from "./Icon.svelte";
  import Mark from "./Mark.svelte";
  import { hostOf } from "./sign-in-words";
  let {
    origin,
    name,
    onSettings,
  }: {
    origin?: string | null;
    /** Whose account it is, when the server told us. */
    name?: string;
    onSettings?: () => void;
  } = $props();
  const server = $derived(origin ? hostOf(origin) : "");
  const title = $derived(`Connected to ${server}${name ? ` as ${name}` : ""}`);
</script>

<header class="ext-head">
  <Mark />
  <h1>Save to Frameleaf</h1>
  {#if server}<span class="ext-server" {title}
      >{#if name}<span class="account-mark" aria-hidden="true"
          >{(name.trim()[0] ?? "?").toUpperCase()}</span
        >{/if}<span class="visually-hidden">Connected to </span><span
        class="server-name">{server}</span
      >{#if origin?.startsWith("http:")}<Icon
          name="lockOpenVariantOutline"
          size={14}
        /><span class="visually-hidden">, not encrypted</span>{/if}</span
    >{/if}
  {#if onSettings}<button
      type="button"
      class="icon-button"
      aria-label="Settings"
      title="Settings"
      onclick={onSettings}><Icon name="cogOutline" size={18} /></button
    >{/if}
</header>
