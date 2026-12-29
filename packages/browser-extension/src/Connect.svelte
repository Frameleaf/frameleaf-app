<script lang="ts">
  /**
   * FL-655: Connect (prototype `Connect` in ExtensionSignIn.jsx, README points 50, 54, 56 to 60). The
   * server address, the servers this browser signed in to before, the local-server switch, the three
   * promises and Sign in, which opens the browser's sign-in window on the server's own page. Also
   * "Switch server" (with Back), a sign-in problem said above the form with the address kept, and
   * "Use a key instead" for a server too old to sign in.
   */
  import { CaptureFailure, homeHost } from "./api";
  import Icon from "./Icon.svelte";
  import PlainServer from "./PlainServer.svelte";
  import { pointTo } from "./point";
  import Promises from "./Promises.svelte";
  import {
    checkServerAddress,
    hostOf,
    lastUsed,
    SIGN_IN_PROBLEMS,
  } from "./sign-in-words";
  import {
    hasServerAccess,
    openLibrary,
    requestServerAccess,
    sendRequest,
  } from "./platform";
  import {
    findSecureAddress,
    plainHomeAddress,
    SECURE_ADDRESS_GUIDE,
  } from "./secure-address";
  import type { RecentServer, SignInProblem } from "./settings";

  let {
    recent = [],
    mode = "connect",
    problem = null,
    current = null,
    initialAddress = "",
    allowLocalhost = $bindable(false),
    onBack,
    onKey,
    onConnected,
  }: {
    recent?: RecentServer[];
    /** `switch`: Switch server; `key`: the key fallback. */
    mode?: "connect" | "switch" | "key";
    /** What went wrong last time, with the server it was for. */
    problem?: { problem: SignInProblem; origin: string } | null;
    /** The server signed in to now (Switch server leaves it out of the list). */
    current?: string | null;
    initialAddress?: string;
    allowLocalhost?: boolean;
    onBack?: () => void;
    /** "Use a key instead". */
    onKey?: (address: string) => void;
    /** After a key connected (the sign-in itself finishes in the background). */
    onConnected?: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let address = $state(initialAddress);
  let token = $state("");
  let invalid = $state("");
  let error = $state("");
  let working = $state(false);
  let waiting = $state(false);
  /** The problem this form just met (the stored one is for a popup opened again). */
  let met = $state<{ problem: SignInProblem; origin: string } | null>(null);

  /**
   * FL-2476: a home address's secure one, found and waiting for you to continue (the browser asks
   * about one address per press), or blocked by the network.
   */
  let secure = $state<{ plain: string; origin: string | null } | null>(null);
  const secureFor = $derived(
    secure && plainHomeAddress(address) === secure.plain ? secure : null,
  );

  let serverField = $state<HTMLElement>();
  let keyField = $state<HTMLElement>();
  let noKey = $state(false);
  let plainOpen = $state(false);
  /** The secure address is blocked: the switch, which is the way on, moves right under the reason. */
  const blocked = $derived(!!secureFor && !secureFor.origin);
  const currentProblem = $derived(met ?? problem);
  const shown = $derived(
    currentProblem ? SIGN_IN_PROBLEMS[currentProblem.problem] : null,
  );
  const problemHost = $derived(
    currentProblem ? hostOf(currentProblem.origin) : "",
  );
  const typedHost = $derived(hostOf(address.trim()));
  const choices = $derived(
    recent.filter((item) => mode !== "switch" || item.origin !== current),
  );
  const keysLink = $derived.by(() => {
    const home = secureFor?.origin ?? plainHomeAddress(address);
    if (home) return `${home}/user-settings?isOpen=api-keys`;
    const checked = checkServerAddress(address, allowLocalhost);
    return checked.ok
      ? `${checked.origin}/user-settings?isOpen=api-keys`
      : null;
  });

  function choose(item: RecentServer) {
    address = item.origin;
    invalid = "";
    if (item.origin.startsWith("http:")) allowLocalhost = true;
  }

  /**
   * The address to sign in at. A home address uses its secure one when it answers; with the switch
   * on, the plain one is the way on. Null when there is something to read or press first.
   */
  async function addressToUse(): Promise<string | null> {
    const plain = plainHomeAddress(address);
    if (!plain) return requestServerAccess(checkedOrigin(), allowLocalhost);
    if (secureFor?.origin) {
      const origin = await requestServerAccess(secureFor.origin, false);
      // allowed: what happens next is said by the sign-in, and another try checks again
      secure = null;
      return origin;
    }
    secure = null;
    await requestServerAccess(plain, true);
    const found = await findSecureAddress(plain);
    if (found.state === "found") {
      if (await hasServerAccess(found.origin)) return found.origin;
      secure = { plain, origin: found.origin };
      return null;
    }
    if (allowLocalhost) return plain;
    if (found.state === "blocked") secure = { plain, origin: null };
    else
      invalid =
        found.state === "none"
          ? "This server has no secure address yet. To use it without HTTPS, turn on “Allow a local server without HTTPS” below."
          : "Frameleaf didn’t answer at this address. Check that your server is turned on. If it only answers over HTTPS, start the address with https://.";
    return null;
  }
  function checkedOrigin() {
    const checked = checkServerAddress(address, allowLocalhost);
    if (!checked.ok) throw new CaptureFailure("address");
    return checked.origin;
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (working) return;
    const checked = checkServerAddress(address, allowLocalhost);
    // a home address without the switch is not refused yet: it may have a secure one
    if (!checked.ok && !plainHomeAddress(address)) {
      invalid = checked.problem;
      void pointTo(() => serverField);
      return;
    }
    if (mode === "key" && !token.trim()) {
      noKey = true;
      void pointTo(() => keyField);
      return;
    }
    invalid = "";
    error = "";
    working = true;
    try {
      const origin = await addressToUse();
      if (!origin) return;
      if (mode === "key") {
        const reply = await sendRequest({
          type: "connect",
          address: origin,
          token: token.trim(),
          allowLocalhost,
        });
        if (reply.ok) {
          token = "";
          onConnected?.();
        } else error = reply.error;
        return;
      }
      // Chrome closes this popup while its sign-in window is open; signing in carries on without it.
      waiting = true;
      const reply = await sendRequest({
        type: "sign-in",
        address: origin,
        allowLocalhost,
        switching: mode === "switch",
      });
      if (!reply.ok && reply.problem) met = { problem: reply.problem, origin };
      else if (!reply.ok) error = reply.error;
      else met = null;
    } catch (reason) {
      error =
        reason instanceof CaptureFailure
          ? reason.message
          : "Could not start signing in. Try again.";
    } finally {
      working = false;
      waiting = false;
    }
  }
</script>

{#snippet plainServer()}
  <PlainServer
    bind:checked={allowLocalhost}
    bind:open={plainOpen}
    disabled={working}
    needed={blocked || invalid.includes("without HTTPS")}
  />
{/snippet}

<form class="sheet-form" onsubmit={submit} novalidate>
  <div class="sheet-body">
    {#if mode === "switch"}
      <p class="lead">
        Choose the server to sign in to. You’ll be signed out of {hostOf(
          current ?? "",
        )} first. Items still waiting for it are kept, and saved when you sign back
        in to it.
      </p>
    {:else if mode === "key"}
      <p class="lead">
        For a server that can’t sign in from the browser yet. Paste a key made
        in Frameleaf on that server.
      </p>
    {:else}
      <p class="lead">
        Sign in with your Frameleaf account to save images, links and
        screenshots into Boards.
      </p>
    {/if}
    {#if shown && mode !== "key" && !secureFor}
      <div
        class="sign-in-notice {shown.tone}"
        role={shown.tone === "info" ? "status" : "alert"}
      >
        <Icon
          name={shown.tone === "info"
            ? "informationOutline"
            : "alertCircleOutline"}
          size={18}
        />
        <span><strong>{shown.title}</strong>{shown.body(problemHost)}</span>
      </div>
    {/if}
    {#if mode !== "key" && currentProblem?.problem === "unreachable" && currentProblem.origin.startsWith("https://")}
      <!-- FL-1427: a server using the certificate it made for itself answers once the browser trusts it -->
      <p class="hint">
        If your server uses the certificate it made for itself, open it and
        accept the certificate when the browser asks, then try again here.
        {#if homeHost(new URL(currentProblem.origin).hostname)}
          If it’s on your home network, you can also type its address starting
          with http://, such as http://192.168.1.10:2283. Its secure address is
          found for you.
        {/if}
        <button
          type="button"
          class="link-button"
          disabled={working}
          onclick={() => void openLibrary(currentProblem.origin)}
          ><Icon name="openInNew" />Open {problemHost}</button
        >
      </p>
    {/if}
    {#if secureFor}
      <div
        class="sign-in-notice {secureFor.origin ? 'info' : 'warn'}"
        role={secureFor.origin ? "status" : "alert"}
      >
        <Icon
          name={secureFor.origin ? "informationOutline" : "alertCircleOutline"}
          size={18}
        />
        {#if secureFor.origin}
          <span
            ><strong>Your server has a secure address</strong>Press Continue to
            sign in there. The browser asks once more, for {hostOf(
              secureFor.origin,
            )}.</span
          >
        {:else}
          <span
            ><strong>The secure address didn’t answer</strong><span
              >Your server has one, but it couldn’t be reached from this
              computer. Some routers block it.
              <a
                href={SECURE_ADDRESS_GUIDE}
                target="_blank"
                rel="noopener noreferrer"
                >How to fix this<span class="visually-hidden">
                  (opens a new tab)</span
                ></a
              >, or turn on “Allow a local server without HTTPS” below.</span
            ></span
          >
        {/if}
      </div>
    {/if}
    {#if waiting}
      <p class="hint" role="status">
        Finish signing in in the window that opened. You can close this one.
      </p>
    {/if}
    <div class="field" bind:this={serverField}>
      <label for="server">Server address</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="server"
        bind:value={address}
        oninput={() => (invalid = "")}
        placeholder="photos.example.com"
        autocomplete="url"
        spellcheck="false"
        autofocus={mode === "switch"}
        disabled={working}
        aria-invalid={invalid || currentProblem?.problem === "address"
          ? true
          : undefined}
        aria-describedby="server-help"
      />
      {#if invalid}
        <small class="error" id="server-help">{invalid}</small>
      {:else}
        <small class="hint" id="server-help"
          >The address you use to open Frameleaf in your browser. A home address
          such as 192.168.1.10:2283 works too.</small
        >
      {/if}
    </div>
    {#if blocked}{@render plainServer()}{/if}
    {#if mode !== "key" && choices.length > 0}
      <div class="field">
        <span class="label" id="recent-label">Recently Used</span>
        <ul class="recent" aria-labelledby="recent-label">
          {#each choices as item (item.origin)}
            {@const when = lastUsed(item)}
            <li>
              <button
                type="button"
                aria-pressed={typedHost === hostOf(item.origin)}
                disabled={working}
                onclick={() => choose(item)}
              >
                <Icon name="serverOutline" size={16} />
                <span>
                  <strong>{hostOf(item.origin)}</strong>
                  {#if item.account || when}<small
                      >{[item.account, when].filter(Boolean).join(", ")}</small
                    >{/if}
                </span>
                {#if typedHost === hostOf(item.origin)}<Icon
                    name="check"
                    size={16}
                  />{/if}
              </button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
    {#if mode === "key"}
      <div class="field" bind:this={keyField}>
        <label for="capture-key">Key from Frameleaf</label>
        <input
          id="capture-key"
          type="password"
          required
          bind:value={token}
          oninput={() => (noKey = false)}
          aria-invalid={noKey ? true : undefined}
          placeholder="Paste the key"
          autocomplete="off"
          spellcheck="false"
          disabled={working}
          aria-describedby="key-help"
        />
        {#if noKey}<small class="error" role="alert">Paste the key first.</small
          >{/if}
        <small class="hint" id="key-help"
          >Make one in Frameleaf: Settings › API keys › New key › For a browser
          that can’t sign in.{#if keysLink}{" "}<a
              href={keysLink}
              target="_blank"
              rel="noopener noreferrer"
              >Open<span class="visually-hidden">
                API keys (opens a new tab)</span
              ></a
            >{/if}</small
        >
      </div>
    {/if}
    <Promises />
    {#if !blocked}{@render plainServer()}{/if}
    {#if mode !== "key"}
      <p class="hint">
        You sign in on your server’s own page. Your password never goes into the
        extension.
      </p>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>
  <footer class="sheet-foot">
    {#if onBack}
      <button
        type="button"
        class="foot-back"
        disabled={working}
        onclick={onBack}><Icon name="arrowLeft" size={16} />Back</button
      >
    {/if}
    {#if mode === "key"}
      <button class="primary" type="submit" disabled={working}
        >{working
          ? "Connecting…"
          : secureFor?.origin
            ? "Continue"
            : "Connect"}</button
      >
    {:else if shown?.key}
      <button type="submit" disabled={working}>Try again</button>
      <button
        type="button"
        class="primary"
        disabled={working}
        onclick={() => onKey?.(address)}
        ><Icon name="keyOutline" size={16} />Use a key instead</button
      >
    {:else}
      <button class="primary" type="submit" disabled={working}
        ><Icon name="login" size={16} />{working
          ? waiting
            ? "Signing in…"
            : "Checking the address…"
          : secureFor?.origin
            ? "Continue"
            : shown?.tone === "warn"
              ? "Try again"
              : "Sign in"}</button
      >
    {/if}
  </footer>
</form>
