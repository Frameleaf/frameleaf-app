<script lang="ts">
  /**
   * FL-2476: signed in to a home server without HTTPS that has a secure address: offers to move
   * there. You stay signed in, and items still waiting are kept. Shows nothing otherwise.
   */
  import { CaptureFailure } from "./api";
  import Icon from "./Icon.svelte";
  import { requestServerAccess, sendRequest } from "./platform";
  import { findSecureAddress, plainHomeAddress } from "./secure-address";

  let { origin, disabled = false }: { origin: string; disabled?: boolean } =
    $props();

  let secure = $state<string | null>(null);
  let working = $state(false);
  let error = $state("");
  $effect(() => {
    const plain = origin.startsWith("http://") ? plainHomeAddress(origin) : null;
    let current = true;
    secure = null;
    if (plain)
      void findSecureAddress(plain).then((found) => {
        if (current && found.state === "found") secure = found.origin;
      });
    return () => (current = false);
  });

  async function move() {
    if (!secure || working) return;
    working = true;
    error = "";
    try {
      const address = await requestServerAccess(secure, false);
      const reply = await sendRequest({ type: "use-secure-address", address });
      if (!reply.ok) error = reply.error;
    } catch (reason) {
      error =
        reason instanceof CaptureFailure
          ? reason.message
          : "Could not move to the secure address. Try again.";
    } finally {
      working = false;
    }
  }
</script>

{#if secure}
  <div class="sign-in-notice info" role="status">
    <Icon name="informationOutline" size={18} />
    <span
      ><strong>Your server has a secure address</strong>Right now, what
      you save is sent without encryption. Move to the secure address: you stay
      signed in, and anything still waiting is kept.
      <button
        type="button"
        class="link-button"
        disabled={disabled || working}
        onclick={() => void move()}
        >{working ? "Moving…" : "Use the secure address"}</button
      ></span
    >
  </div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
{/if}
