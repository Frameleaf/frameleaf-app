<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PhotographyLinkUnavailable from '$lib/components/frameleaf/PhotographyLinkUnavailable.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import {
    isHttpError,
    photographyInvoiceCheckout,
    photographyInvoicePaymentStatus,
    photographyPublicInvoice,
    type PhotographyPublicInvoiceDto,
  } from '@frameleaf/sdk';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** FL-1081: the public invoice page. `paymentId` is set when Stripe sends the client back. */
  let { token, paymentId }: { token: string; paymentId: string | null } = $props();

  type Phase = 'loading' | 'ready' | 'paying' | 'checking' | 'unavailable' | 'error';
  let phase = $state<Phase>('loading');
  let invoice = $state<PhotographyPublicInvoiceDto>();
  let failed = $state(false);
  let offline = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  onDestroy(() => {
    disposed = true;
    clearTimeout(timer);
  });

  const money = (cents: number) => formatMoney(cents, invoice!.currency, $locale);
  const date = (value: string) => formatDateTime(new Date(value), { dateStyle: 'long', timeZone: 'UTC' }, $locale);

  async function load() {
    phase = 'loading';
    try {
      invoice = await photographyPublicInvoice({ token });
      phase = 'ready';
    } catch (error) {
      phase = isHttpError(error) && error.status === 404 ? 'unavailable' : 'error';
    }
  }
  /** Waits for the studio's server to hear from Stripe (about two minutes), then shows the invoice as it stands. */
  async function check(id: string, tries = 0) {
    try {
      const { status } = await photographyInvoicePaymentStatus({ token, paymentId: id });
      if (disposed) {
        return;
      }
      if (status !== 'pending' || tries >= 40) {
        failed = status === 'failed' || status === 'expired';
        await load();
        return;
      }
    } catch {
      // keep waiting
    }
    if (!disposed) {
      timer = setTimeout(() => void check(id, tries + 1), 3000);
    }
  }
  async function pay() {
    phase = 'paying';
    failed = false;
    try {
      const { url } = await photographyInvoiceCheckout({ token });
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.hostname !== 'checkout.stripe.com') {
        throw new Error('unexpected checkout address');
      }
      if (!disposed) {
        location.assign(target.href);
      }
    } catch (error) {
      if (disposed) {
        return;
      }
      // The studio stopped taking online payments since the page opened: show the invoice as it stands now.
      if (isHttpError(error) && (error.data as { code?: unknown } | undefined)?.code === 'payments-unavailable') {
        offline = true;
        await load();
        return;
      }
      failed = true;
      phase = 'ready';
    }
  }
  onMount(() => {
    if (paymentId) {
      phase = 'checking';
      void check(paymentId);
    } else {
      void load();
    }
  });
</script>

<svelte:head><title>{invoice?.label ?? $t('frameleaf_clients_invoice_title')}</title></svelte:head>

{#if phase === 'unavailable'}
  <PhotographyLinkUnavailable
    title={$t('frameleaf_clients_invoice_unavailable')}
    body={$t('frameleaf_clients_invoice_unavailable_body')}
  />
{:else}
  <main class="invoice frameleaf" data-theme="light" style:--studio={invoice?.studio.color}>
    <div class="inner">
      {#if invoice}
        <header><span aria-hidden="true">{invoice.studio.name.slice(0, 1)}</span>{invoice.studio.name}</header>
      {/if}
      <section class="card" aria-busy={['loading', 'paying', 'checking'].includes(phase)}>
        {#if ['loading', 'paying', 'checking'].includes(phase)}
          <p role="status">
            {phase === 'loading' ? $t('frameleaf_clients_invoice_opening') : $t('frameleaf_clients_invoice_checking')}
          </p>
        {:else if phase === 'error' || !invoice}
          <h1>{$t('frameleaf_clients_invoice_open_error')}</h1>
          <Button onclick={load}>{$t('frameleaf_clients_contract_try_again')}</Button>
        {:else}
          <h1>{$t('frameleaf_clients_invoice_heading', { values: { number: invoice.label } })}</h1>
          <p>{$t('frameleaf_clients_invoice_prepared_for', { values: { name: invoice.clientName } })}</p>
          <ul class="lines">
            {#each invoice.lines as line, index (index)}
              <li>
                <div>
                  <strong>{line.description}</strong>
                  <small>{line.quantity} × {money(line.unitPrice)}</small>
                </div>
                <span>{money(line.quantity * line.unitPrice)}</span>
              </li>
            {/each}
          </ul>
          <dl>
            <div>
              <dt>{$t('frameleaf_clients_invoice_subtotal')}</dt>
              <dd>{money(invoice.subtotal)}</dd>
            </div>
            <div>
              <dt>
                {$t('frameleaf_clients_invoice_tax_amount', { values: { rate: String(invoice.taxBasisPoints / 100) } })}
              </dt>
              <dd>{money(invoice.tax)}</dd>
            </div>
            <div>
              <dt>{$t('total')}</dt>
              <dd>{money(invoice.total)}</dd>
            </div>
          </dl>
          {#if !invoice.next}
            <div class="paid" role="status">
              <h2>{$t('frameleaf_clients_invoice_paid_heading')}</h2>
              <p>{$t('frameleaf_clients_invoice_paid_body')}</p>
            </div>
          {:else}
            <p role="status">
              {invoice.paid > 0
                ? $t('frameleaf_clients_invoice_part_paid', {
                    values: { amount: money(invoice.next.amount), date: date(invoice.next.dueOn) },
                  })
                : $t('frameleaf_clients_invoice_due', {
                    values: { amount: money(invoice.next.amount), date: date(invoice.next.dueOn) },
                  })}
            </p>
            {#if failed}<p role="alert" class="error">{$t('frameleaf_clients_invoice_pay_error')}</p>{/if}
            {#if offline && !invoice.payOnline}<p role="alert" class="error">
                {$t('frameleaf_clients_pay_offline')}
              </p>{/if}
            {#if invoice.payOnline}
              <Button variant="primary" onclick={pay}
                >{$t('frameleaf_clients_invoice_pay', { values: { amount: money(invoice.next.amount) } })}</Button
              >
            {/if}
          {/if}
          <a href={withBase(`/api/photography/invoices/view/${token}/pdf`)} download
            >{$t('frameleaf_clients_invoice_pdf')}</a
          >
        {/if}
      </section>
      {#if invoice?.studio.email}
        <a class="contact" href="mailto:{invoice.studio.email}"
          >{$t('frameleaf_clients_contract_contact', { values: { studio: invoice.studio.name } })}</a
        >
      {/if}
    </div>
  </main>
{/if}

<style>
  .invoice {
    min-height: 100dvh;
    padding-block: clamp(var(--fl-space-5), 8vh, 80px) var(--fl-space-8); /* fl-tokens-allow: layout offset larger than the spacing scale */
    background: #f3f5f0; /* fl-tokens-allow: fixed studio palette, not the app theme */
    color: #1d1d1f; /* fl-tokens-allow: fixed studio palette, not the app theme */
    --fl-panel: #fff; /* fl-tokens-allow: fixed studio palette, not the app theme */
    --fl-raised: #f2f5ef; /* fl-tokens-allow: fixed studio palette, not the app theme */
  }
  .inner {
    max-width: 560px;
    margin: 0 auto;
    padding-inline: var(--fl-space-4);
    display: grid;
    gap: var(--fl-space-5);
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    font:
      1.25rem Georgia,
      serif;
  }
  header span {
    display: grid;
    place-items: center;
    width: 35px;
    height: 35px;
    border: 1px solid var(--fl-border);
    border-radius: 50%;
    color: var(--studio, inherit);
  }
  .card {
    display: grid;
    gap: var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    padding: clamp(var(--fl-space-5), 5vw, var(--fl-space-10));
  }
  h1 {
    margin: 0;
    font:
      2rem/1.15 Georgia,
      serif;
  }
  h2,
  p {
    margin: 0;
  }
  .lines {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .lines > li {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.9rem 1.1rem;
  }
  .lines > li + li {
    border-top: 1px solid var(--fl-border);
  }
  .lines small {
    display: block;
    color: var(--fl-muted);
  }
  dl {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    border-top: 1px solid var(--fl-border);
    padding-top: var(--fl-space-3);
  }
  dl > div {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  dd {
    margin: 0;
    font-weight: 600;
  }
  .paid {
    display: grid;
    gap: 0.5rem;
    padding: 1rem;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
  }
  a {
    color: var(--studio, var(--fl-accent));
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .contact {
    justify-self: center;
  }
  .error {
    color: var(--fl-error, #c23442); /* fl-tokens-allow: fixed studio palette, not the app theme */
  }
</style>
