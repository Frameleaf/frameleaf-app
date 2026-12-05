<script lang="ts">
  /**
   * The one "this link is unavailable" page for everything a studio sends a client: the gallery, an
   * invoice, a payment link and an agreement (FL-1870). A link that does not open says so the same way
   * on all four, with what to do next. It never names the studio: a wrong or withdrawn link must not
   * reveal whose it was.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiLinkVariantOff } from '@mdi/js';

  interface Props {
    /** What does not open, for example "This invoice link is unavailable". */
    title: string;
    /** The next step, for example "Ask the studio to share the invoice again." */
    body: string;
  }

  let { title, body }: Props = $props();
</script>

<main class="unavailable">
  <section class="card">
    <span class="mark" aria-hidden="true"><Icon icon={mdiLinkVariantOff} size="1.5rem" /></span>
    <h1>{title}</h1>
    <p>{body}</p>
  </section>
</main>

<style>
  /* The public client pages are always light, in the neutral colours they use before a studio's own
     colours are known (PhotographyPay, PhotographyInvoicePay, PhotographyContractSign). */
  .unavailable {
    min-height: 100dvh;
    width: 100%;
    padding: clamp(1.25rem, 8vh, 5rem) 1rem 1.875rem;
    background: #f3f5f0; /* fl-tokens-allow: fixed studio palette, not the app theme */
    color: #252e29; /* fl-tokens-allow: fixed studio palette, not the app theme */
  }
  .card {
    display: grid;
    justify-items: start;
    gap: 0.75rem;
    max-width: 31.25rem;
    margin: 0 auto;
    border: 1px solid #d6ded4; /* fl-tokens-allow: fixed studio palette, not the app theme */
    border-radius: 1rem;
    background: #fff; /* fl-tokens-allow: fixed studio palette, not the app theme */
    padding: clamp(1.25rem, 5vw, 2.25rem);
  }
  .mark {
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    margin-bottom: 0.25rem;
    border-radius: 50%;
    background: #f3f5f0; /* fl-tokens-allow: fixed studio palette, not the app theme */
    color: #33483f; /* fl-tokens-allow: fixed studio palette, not the app theme */
  }
  h1 {
    margin: 0;
    font:
      1.625rem/1.2 Georgia,
      serif;
  }
  p {
    margin: 0;
    color: #525d54; /* fl-tokens-allow: fixed studio palette, not the app theme */
    line-height: 1.5;
  }
</style>
