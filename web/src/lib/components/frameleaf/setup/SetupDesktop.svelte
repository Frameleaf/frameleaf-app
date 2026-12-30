<script lang="ts">
  /**
   * Frameleaf Desktop, before anything is scanned (FL-2378; the prototype's `DesktopStep`). Compares
   * the first scan on this server alone with a Mac or PC that has a GPU, walks through install and
   * sign-in, and waits for a Desktop to sign in to this server. Going on without it takes a second,
   * explicit choice: hold the scan until Desktop signs in (recommended), or scan on this server anyway.
   */
  import SetupRadio from '$lib/components/frameleaf/setup/SetupRadio.svelte';
  import SetupRecommended from '$lib/components/frameleaf/setup/SetupRecommended.svelte';
  import {
    modelTiers,
    scanDuration,
    type DesktopState,
    type ModelTier,
    type SetupDesktop,
    type SetupFlow,
  } from '$lib/frameleaf/first-run-setup';
  import { Icon } from '@frameleaf/ui';
  import { mdiApple, mdiCheckCircle, mdiLaptop, mdiMicrosoftWindows, mdiServerOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** Where Frameleaf Desktop is downloaded; shown as text for a computer other than this one. */
  const DESKTOP_DOWNLOAD = 'frameleaf.app/desktop';

  type Scan = { tier: ModelTier; hours: number; measured?: boolean };
  type Props = {
    flow: SetupFlow;
    status: DesktopState;
    /** The first scan on this server alone and with a Desktop (`scanComparison`). */
    comparison: { server: Scan; desktop: Scan };
    /** The library's size in words: "your 48,210 items" or "every 10,000 photos". */
    library: string;
    /** This server's graphics card, or empty when it has none. */
    serverGpu: string;
    /** This server's processor and memory (e.g. "Intel Celeron J4125 · 8 GB"), or empty when unknown. */
    serverSpecs?: string;
    /** The address Desktop signs in to. */
    address: string;
    /** The Desktop that signed in, once one has. */
    computer: SetupDesktop | null;
    onset: (status: DesktopState) => void;
    /** "Use another computer": pass over the connected one and wait again. */
    onanother: () => void;
  };
  const {
    flow,
    status,
    comparison,
    library,
    serverGpu,
    serverSpecs = '',
    address,
    computer,
    onset,
    onanother,
  }: Props = $props();

  const tierLabel = (id: ModelTier) => $t(modelTiers.find((entry) => entry.id === id)!.label);
  const about = (hours: number) => {
    const { key, values } = scanDuration(hours);
    return $t(key, { values });
  };
  const computerGpu = $derived(computer?.hardwareProfile?.gpus?.[0]?.name ?? '');
  const serverLine = $derived(
    serverGpu
      ? [serverGpu, serverSpecs].filter(Boolean).join(' · ')
      : serverSpecs
        ? `${serverSpecs} · ${$t('frameleaf_setup_desktop_no_gpu')}`
        : $t('frameleaf_setup_desktop_no_gpu'),
  );
  const desktopLine = $derived(
    computer ? [computer.name, computerGpu].filter(Boolean).join(' · ') : $t('frameleaf_setup_desktop_same_network'),
  );
</script>

<p class="frs-lead">
  {serverGpu ? $t('frameleaf_setup_desktop_lead_gpu') : $t('frameleaf_setup_desktop_lead')}
</p>
<div class="frs-compare" role="group" aria-label={$t('frameleaf_setup_desktop_compare_label', { values: { library } })}>
  <div class="frs-compare-card">
    <span class="frs-compare-who">
      <Icon icon={mdiServerOutline} size="18" aria-hidden={true} />{$t('frameleaf_setup_desktop_server_alone')}
    </span>
    <strong>{about(comparison.server.hours)}</strong>
    <span>
      {$t(serverGpu ? 'frameleaf_setup_tier_models' : 'frameleaf_setup_desktop_server_models', {
        values: { tier: tierLabel(comparison.server.tier) },
      })}
    </span>
    <small>{serverLine}</small>
    {#if !comparison.server.measured}
      <small>{$t('frameleaf_setup_estimate_rough_guide')}</small>
    {/if}
  </div>
  <div class="frs-compare-card best">
    <span class="frs-compare-who">
      <Icon icon={mdiLaptop} size="18" aria-hidden={true} />{$t('frameleaf_setup_desktop_with')}
      <SetupRecommended />
    </span>
    <strong>{about(comparison.desktop.hours)}</strong>
    <span>
      {$t('frameleaf_setup_desktop_computer_models', { values: { tier: tierLabel(comparison.desktop.tier) } })}
    </span>
    <small>{desktopLine}</small>
    {#if !comparison.desktop.measured}
      <small>{$t('frameleaf_setup_estimate_rough_guide')}</small>
    {/if}
  </div>
</div>
<p class="auth-note frs-compare-note">
  {$t(
    comparison.server.measured && comparison.desktop.measured
      ? 'frameleaf_setup_desktop_estimate_note'
      : 'frameleaf_setup_desktop_estimate_note_rough',
    { values: { library } },
  )}
</p>

{#if status === 'connected'}
  <section class="frs-desktop-done" aria-live="polite">
    <span class="frs-desktop-done-icon"><Icon icon={mdiCheckCircle} size="26" aria-hidden={true} /></span>
    <div>
      <strong>
        {computer
          ? $t('frameleaf_setup_desktop_signed_in', { values: { name: computer.name } })
          : $t('frameleaf_setup_desktop_signed_in_unnamed')}
      </strong>
      <span>
        {computerGpu
          ? $t('frameleaf_setup_desktop_ready_gpu', { values: { gpu: computerGpu } })
          : $t('frameleaf_setup_desktop_ready')}
      </span>
    </div>
    <button type="button" class="button" onclick={onanother}>{$t('frameleaf_setup_desktop_another')}</button>
  </section>
{:else}
  <ol class="frs-desktop-steps">
    <li>
      <div>
        <strong>{$t('frameleaf_setup_desktop_install')}</strong>
        <span>{$t('frameleaf_setup_desktop_install_body', { values: { address: DESKTOP_DOWNLOAD } })}</span>
      </div>
      <div class="frs-desktop-buttons">
        <a class="button primary" href="https://{DESKTOP_DOWNLOAD}" target="_blank" rel="noopener noreferrer">
          <Icon icon={mdiApple} size="16" aria-hidden={true} />{$t('frameleaf_setup_desktop_download_mac')}
        </a>
        <a class="button" href="https://{DESKTOP_DOWNLOAD}" target="_blank" rel="noopener noreferrer">
          <Icon icon={mdiMicrosoftWindows} size="16" aria-hidden={true} />{$t(
            'frameleaf_setup_desktop_download_windows',
          )}
        </a>
      </div>
    </li>
    <li>
      <div>
        <strong>{$t('frameleaf_setup_desktop_sign_in')}</strong>
        <span>
          {flow === 'existing'
            ? $t('frameleaf_setup_desktop_sign_in_body_existing')
            : $t('frameleaf_setup_desktop_sign_in_body')}
        </span>
      </div>
      <code class="frs-desktop-address">{address}</code>
    </li>
    <li class="frs-desktop-wait" aria-live="polite">
      <span class="frs-desktop-spinner" aria-hidden="true"></span>
      <div>
        <strong>{$t('frameleaf_setup_desktop_waiting')}</strong>
        <span>{$t('frameleaf_setup_desktop_waiting_body')}</span>
      </div>
    </li>
  </ol>
{/if}

{#if status === 'hold' || status === 'skip'}
  <section class="frs-desktop-skip" aria-labelledby="frs-desktop-skip">
    <h2 id="frs-desktop-skip">{$t('frameleaf_setup_desktop_without')}</h2>
    <div class="frs-radios" role="radiogroup" aria-labelledby="frs-desktop-skip">
      <SetupRadio
        name="frs-desktop-skip"
        value="hold"
        checked={status === 'hold'}
        onchange={() => onset('hold')}
        title={$t('frameleaf_setup_desktop_hold')}
        detail={$t('frameleaf_setup_desktop_hold_body')}
        recommended
      />
      <SetupRadio
        name="frs-desktop-skip"
        value="skip"
        checked={status === 'skip'}
        onchange={() => onset('skip')}
        title={$t('frameleaf_setup_desktop_skip')}
        detail={$t('frameleaf_setup_desktop_skip_body', {
          values: {
            time: about(comparison.server.hours),
            library,
            tier: tierLabel(comparison.server.tier),
          },
        })}
      />
    </div>
  </section>
{/if}
