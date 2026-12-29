<script lang="ts">
  /**
   * "Suggested for your library" (FL-1979, prototype Automations.jsx `Home`): up to three templates the server
   * ranked by how many of the person's photos they would help with. Set up opens the template as the gallery
   * does; Dismiss takes the card away at once and asks the server not to suggest it again. Nothing to suggest
   * (or nothing the server could say) shows nothing.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { templateIcon } from './AutomationTemplates.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { templateText } from '$lib/frameleaf/automations';
  import {
    dismissWorkflowSuggestion,
    getWorkflowSuggestions,
    type PluginTemplateResponseDto,
    type WorkflowSuggestionResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiStarFourPointsOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    templates,
    onChoose,
  }: {
    /** The templates this server can run; a suggestion for any other is left out. */
    templates: PluginTemplateResponseDto[];
    onChoose: (template: PluginTemplateResponseDto) => void;
  } = $props();

  const id = $props.id();
  let suggestions = $state<WorkflowSuggestionResponseDto[]>([]);
  const cards = $derived(
    suggestions.flatMap(({ templateKey, count }) => {
      const template = templates.find((item) => item.key === templateKey);
      return template ? [{ template, count, text: templateText(template, $t) }] : [];
    }),
  );

  onMount(() => {
    // suggestions are extra: when they cannot be read the section stays away
    getWorkflowSuggestions()
      .then((list) => (suggestions = list))
      .catch(() => {});
  });

  const dismiss = (templateKey: string) => {
    suggestions = suggestions.filter((item) => item.templateKey !== templateKey);
    // ponytail: a dismissal the server did not take comes back on the next visit; no retry or message
    dismissWorkflowSuggestion({ workflowSuggestionDismissDto: { templateKey } }).catch(() => {});
  };
</script>

{#if cards.length > 0}
  <section aria-labelledby="{id}-heading">
    <h2 id="{id}-heading">
      <Icon icon={mdiStarFourPointsOutline} size="22" aria-hidden />
      {$headingName($t('automation_suggested'))}
    </h2>
    <ul class="suggestions">
      {#each cards as { template, count, text } (template.key)}
        <li>
          <span class="icon" aria-hidden="true"><Icon icon={templateIcon(template.icon)} size="22" /></span>
          <div class="text">
            <strong>{text.title}</strong>
            <p>{$t('automation_suggestion_reason', { values: { count } })}</p>
          </div>
          <div class="actions">
            <Button
              variant="quiet"
              label={$t('automation_suggestion_dismiss_named', { values: { name: text.title } })}
              onclick={() => dismiss(template.key)}
            >
              {$t('automation_suggestion_dismiss')}
            </Button>
            <Button
              variant="primary"
              label={$t('automation_suggestion_set_up_named', { values: { name: text.title } })}
              onclick={() => onChoose(template)}
            >
              {$t('automation_suggestion_set_up')}
            </Button>
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  /* prototype automations.css `.au-suggestions` and `.au-suggestion`, on the app's tokens */
  h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-4);
    font-size: var(--fl-font-headline);
  }
  .suggestions {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
    gap: var(--fl-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-4);
    padding: var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .text {
    flex: 1 1 160px;
    min-width: 0;
  }
  strong {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-inline-start: auto;
  }
</style>
