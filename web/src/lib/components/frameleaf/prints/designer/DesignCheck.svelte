<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import { sideName } from '$lib/components/frameleaf/prints/designer/side-names';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { t } from '$lib/frameleaf/american';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { printErrorCode, printsApi, type PrintProject } from '$lib/frameleaf/prints/api';
  import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
  import type { DesignState, PrintDesign } from '$lib/frameleaf/prints/design';
  import type { StoreProduct, StoreVariant } from '$lib/frameleaf/prints/design-store';
  import { locale } from '$lib/stores/preferences.store';
  import { getBaseUrl } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiArrowLeft, mdiCheckCircleOutline } from '@mdi/js';

  /**
   * Check your design (mock `review`): the pictures come from the server, drawn by what makes the print file, and
   * what is approved is exactly what they show. Only an approved design can be ordered.
   */
  let {
    project,
    product,
    variant,
    detail,
    country,
    currency,
    copies,
    onFix,
    onChanged,
    onDone,
  }: {
    project: PrintProject & { design: DesignState };
    product: StoreProduct;
    variant: StoreVariant;
    /** Its size and colour in words. */
    detail: string;
    country: string;
    currency: string;
    copies: number;
    /** Back to the design, on this side when one is named. */
    onFix: (sideIndex?: number) => void;
    /** The design or a photo in it changed: get it again. `save`: the product did, so it has to be saved again. */
    onChanged: (save: boolean) => Promise<void>;
    onDone: (added: boolean) => void;
  } = $props();

  const MAX_COPIES = 99;
  const OUT_OF_DATE = new Set(['revision', 'photos_changed', 'product_changed', 'unprintable']);
  const basket = printBasket();
  const line = $derived(basket.lines.find(({ projectId }) => projectId === project.id));
  const least = $derived(variant.minQuantity);
  let quantity = $derived(Math.max(least, line?.quantity ?? copies));
  /** What was ticked: another version has to be looked at again. */
  let ticked = $state('');
  let busy = $state(false);
  let problem = $state('');
  /** By version and side: whether its picture came. */
  let seen = $state<Record<string, 'loaded' | 'failed'>>({});
  /** A book has up to 100 pictures: the next one is asked for when one has come, to spare the server. */
  const AT_ONCE = 4;

  const design = $derived(project.design);
  const document = $derived(design.document as PrintDesign);
  const version = $derived(`${project.revision}-${design.version}`);
  const issues = $derived(design.issues ?? []);
  const stopped = $derived(issues.some(({ level }) => level === 'stop'));
  const name = (side: { areaId: string; page: number }) => sideName($t, document, side, $locale);
  const proof = (side: number) =>
    `${getBaseUrl()}/prints/designs/${project.id}/proof?${new URLSearchParams({
      side: String(side),
      revision: String(project.revision),
      version: design.version ?? '',
    })}`;
  const states = $derived(document.sides.map((_, side) => seen[`${version}-${side}`]));
  const settled = $derived(states.filter(Boolean).length);
  const ready = $derived(states.every((state) => state === 'loaded'));
  async function again() {
    problem = '';
    try {
      await onChanged(false);
      seen = Object.fromEntries(Object.entries(seen).filter(([, state]) => state === 'loaded'));
    } catch {
      problem = $t('frameleaf_prints_design_load_failed');
    }
  }
  const ISSUES = {
    empty: 'frameleaf_prints_design_issue_empty',
    'sample-text': 'frameleaf_prints_design_issue_sample',
    'small-photo': 'frameleaf_prints_design_issue_small',
    'near-edge': 'frameleaf_prints_design_issue_edge',
    'unprintable-text': 'frameleaf_prints_design_issue_characters',
  } as const;

  async function done() {
    busy = true;
    problem = '';
    try {
      if (!design.approved) {
        await printsApi.approveDesign(project.id, {
          country,
          revision: project.revision,
          version: design.version ?? '',
        });
      }
      const added = !line;
      if (line) {
        basket.update(line.id, { quantity, productId: product.id });
      } else {
        basket.add([{ projectId: project.id, productId: product.id, quantity }]);
      }
      onDone(added);
    } catch (error) {
      const code = printErrorCode(error);
      if (code === 'edit_pending') {
        problem = $t('frameleaf_prints_design_edit_pending');
      } else if (OUT_OF_DATE.has(code)) {
        ticked = '';
        problem = $t('frameleaf_prints_design_changed');
        try {
          await onChanged(code === 'product_changed');
        } catch {
          problem = $t('frameleaf_prints_design_approve_failed');
        }
      } else {
        problem = $t('frameleaf_prints_design_approve_failed');
      }
    } finally {
      busy = false;
    }
  }
</script>

<header class="pb-design-head">
  <button type="button" class="pb-link" onclick={() => onFix()}
    ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{$t('frameleaf_prints_design_keep')}</button
  >
  <div>
    <h1>{$headingName($t('frameleaf_prints_design_check'))}</h1>
    <p class="pb-muted">{product.name}{detail ? `, ${detail}` : ''}</p>
  </div>
</header>
<div class="pb-review">
  <div class="pb-proofs" class:is-solo={document.sides.length === 1} class:is-many={document.sides.length > 4}>
    {#each document.sides as side, index (index)}
      {@const key = `${version}-${index}`}
      <figure>
        {#if seen[key] === 'failed'}
          <div class="pb-proof-failed">
            <InlineError compact message={$t('frameleaf_prints_design_proof_failed')} onRetry={() => void again()} />
          </div>
        {:else if seen[key] || index < settled + AT_ONCE}
          <img
            src={proof(index)}
            alt={name(side)}
            onload={() => (seen[key] = 'loaded')}
            onerror={() => (seen[key] = 'failed')}
          />
        {:else}
          <div class="pb-proof-failed"></div>
        {/if}
        <figcaption>
          {name(side)}
          <button type="button" class="pb-link" onclick={() => onFix(index)}
            >{$t('frameleaf_prints_design_change')}</button
          >
        </figcaption>
      </figure>
    {/each}
  </div>
  <aside class="pb-card">
    <h2>
      {$headingName(
        stopped
          ? $t('frameleaf_prints_design_almost')
          : issues.length > 0
            ? $t('frameleaf_prints_design_worth')
            : $t('frameleaf_prints_design_good'),
      )}
    </h2>
    {#if issues.length > 0}
      <ul class="pb-issues">
        {#each issues as issue, index (index)}
          <li>
            <Icon icon={mdiAlertCircleOutline} size="20" aria-hidden={true} />
            <span
              >{$t(ISSUES[issue.code as keyof typeof ISSUES], {
                values: { side: name(issue), characters: issue.characters ?? '' },
              })}
              <button type="button" class="pb-link" onclick={() => onFix(Math.max(0, issue.sideIndex))}
                >{$t('frameleaf_prints_design_fix')}</button
              ></span
            >
          </li>
        {/each}
      </ul>
    {:else}
      <p class="pb-sharp">
        <Icon icon={mdiCheckCircleOutline} size="20" aria-hidden={true} />{$t('frameleaf_prints_design_good_text')}
      </p>
    {/if}
    {#if problem}<PrintsNotice tone="warning" title={problem} />{/if}
    {#if settled < states.length}<p class="pb-muted" role="status">{$t('loading')}</p>{/if}
    <label class="pb-approve">
      <input
        type="checkbox"
        checked={ticked === version}
        disabled={stopped || busy || !ready}
        onchange={(event) => (ticked = event.currentTarget.checked ? version : '')}
      />
      {$t('frameleaf_prints_design_approve')}
    </label>
    <div class="pb-buy">
      <PrintsQty
        label={$t('frameleaf_prints_copies_of', { values: { name: product.name } })}
        value={quantity}
        min={least}
        max={MAX_COPIES}
        onChange={(next) => (quantity = next)}
      />
      <span class="pb-price">{formatMoney(variant.price * quantity, currency, $locale)}</span>
    </div>
    <Button variant="primary" disabled={stopped || busy || !ready || ticked !== version} onclick={() => void done()}
      >{line ? $t('frameleaf_prints_design_save_changes') : $t('frameleaf_prints_add_to_basket')}</Button
    >
    <p class="pb-muted">{$t('frameleaf_prints_design_made_to_order')}</p>
  </aside>
</div>
