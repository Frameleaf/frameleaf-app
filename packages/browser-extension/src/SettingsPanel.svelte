<script lang="ts">
  /**
   * FL-655: Settings when signed in (prototype `Settings`, README point 53): the server with
   * Switch server, the account, the collections you can save into, the local-server switch and
   * Sign out. Sign out removes the access on the server; waiting items always stay.
   */
  import Account from "./Account.svelte";
  import Icon from "./Icon.svelte";
  import PlainServer from "./PlainServer.svelte";
  import { pointTo } from "./point";
  import SecureAddress from "./SecureAddress.svelte";
  import { sendRequest } from "./platform";
  import { homeServerOf } from "./secure-address";
  import { hostOf } from "./sign-in-words";
  import { shortcutWords } from "./shortcuts";
  import { askFirst, type ConnectionStatus } from "./settings";

  let {
    connection,
    allowLocalhost = $bindable(false),
    onBack,
    onSwitch,
  }: {
    connection: ConnectionStatus;
    allowLocalhost?: boolean;
    onBack?: () => void;
    onSwitch: () => void;
  } = $props();

  let working = $state(false);
  let error = $state("");
  /** Sign out failed on the server: offer signing out of this browser only, said plainly. */
  let stuck = $state(false);
  let problemBox = $state<HTMLElement>();
  const server = $derived(hostOf(connection.binding.origin));
  const encrypted = $derived(connection.binding.origin.startsWith("https:"));
  const signedIn = $derived(connection.method === "sign-in");
  const browser = /\bEdg\//.test(navigator.userAgent) ? "Edge" : "Chrome";
  /** FL-1729: the keys are set on the browser's own shortcuts page. */
  let shortcuts = $state("");
  $effect(() => {
    void chrome.commands
      .getAll()
      .then((commands) => (shortcuts = shortcutWords(commands)))
      .catch(() => {});
  });
  /** Off: one click on the toolbar button saves; on: every click opens the window first. */
  let ask = $state(false);
  $effect(() => {
    void askFirst()
      .then((on) => (ask = on))
      .catch(() => {});
  });
  async function setAsk(on: boolean) {
    ask = on;
    const reply = await sendRequest({ type: "ask-first", on }).catch(
      () => null,
    );
    if (!reply?.ok) {
      ask = !on;
      error = reply?.error ?? "Could not change that. Try again.";
    }
  }
  function changeShortcuts() {
    void chrome.tabs.create({
      url: `${browser === "Edge" ? "edge" : "chrome"}://extensions/shortcuts`,
    });
  }

  async function signOut(localOnly = false) {
    if (working) return;
    working = true;
    error = "";
    try {
      const reply = await sendRequest(
        localOnly
          ? { type: "disconnect", localOnly: true }
          : { type: "disconnect" },
      );
      if (!reply.ok) {
        error = reply.error;
        stuck = signedIn;
      }
    } catch {
      error = "Could not sign out. Reopen the extension and try again.";
    } finally {
      working = false;
    }
    // Sign out stays in view at the bottom; what went wrong is said above it, so go there. The box takes the keyboard, never the button in it: a second Enter
    // must not sign out of this browser only.
    if (error) void pointTo(() => problemBox);
  }
</script>

{#if onBack}
  <div class="sub-head">
    <button
      type="button"
      class="icon-button"
      aria-label="Back"
      title="Back"
      onclick={onBack}><Icon name="arrowLeft" size={18} /></button
    >
    <h2>Settings</h2>
  </div>
{/if}
<div class="sheet-body">
  {#if !onBack}<h2>Settings</h2>{/if}
  <div class="setting">
    <span class="label">Server</span>
    <div class="setting-row">
      <span class="setting-value address"
        ><Icon name="serverOutline" size={16} />{server}</span
      >
      <button type="button" class="small" disabled={working} onclick={onSwitch}
        >Switch server</button
      >
    </div>
    <p class="secured" class:open={!encrypted}>
      <Icon name={encrypted ? "lock" : "lockOpenVariantOutline"} />{!encrypted
        ? "Not encrypted"
        : homeServerOf(connection.binding.origin)
          ? "Encrypted, at its secure address at home"
          : "Encrypted"}
    </p>
  </div>
  <SecureAddress origin={connection.binding.origin} disabled={working} />
  <div class="setting">
    <span class="label">Account</span>
    <Account name={connection.binding.userName} detail={server} />
  </div>
  <dl class="facts">
    <dt>Collections</dt>
    <dd>
      {connection.catalog
        ? `${connection.catalog.albums.length} you can save into`
        : "Refreshing…"}
    </dd>
  </dl>
  <div class="setting">
    <span class="label">Keyboard Shortcuts</span>
    <div class="setting-row">
      <span class="setting-value"
        ><Icon name="keyboardOutline" size={16} />{shortcuts}</span
      >
      <button type="button" class="small" onclick={changeShortcuts}
        >Change</button
      >
    </div>
  </div>
  <label class="switch">
    <span>
      <strong>Ask before downloading</strong>
      <small
        >When off, one click on the toolbar button saves the video, post or
        channel you’re on. Click twice quickly to choose first.</small
      >
    </span>
    <input
      type="checkbox"
      role="switch"
      checked={ask}
      disabled={working}
      onchange={(event) => void setAsk(event.currentTarget.checked)}
    />
  </label>
  <PlainServer bind:checked={allowLocalhost} disabled={working} />
  <p class="hint">
    {#if signedIn}
      In Frameleaf this browser is listed as “Save to Frameleaf · {browser}” in
      Settings › API keys. Removing it there signs this browser out too. Signing
      out keeps any items still waiting.
    {:else}
      This browser uses a key made in Frameleaf. Signing out forgets it here;
      remove the key in Frameleaf › Settings › API keys. Signing out keeps any
      items still waiting.
    {/if}
  </p>
  <div class="stack" hidden={!error} tabindex="-1" bind:this={problemBox}>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if stuck}
      <div class="sign-in-notice warn">
        <Icon name="alertCircleOutline" size={18} />
        <span>
          <strong>Your server didn’t confirm signing out</strong>
          You can sign out of this browser only. Its access then stays valid in Frameleaf
          until you remove “Save to Frameleaf · {browser}” in Settings › API
          keys.
          <button
            type="button"
            class="link-button"
            disabled={working}
            onclick={() => signOut(true)}>Sign out of this browser only</button
          >
        </span>
      </div>
    {/if}
  </div>
</div>
<footer class="sheet-foot">
  <button
    type="button"
    class="danger"
    disabled={working}
    onclick={() => signOut()}
    ><Icon name="logout" size={16} />{working
      ? "Signing out…"
      : "Sign out"}</button
  >
</footer>
