<script lang="ts">
  import type { Snippet } from 'svelte';
  import { json, locale as i18nLocale, type Translations } from 'svelte-i18n';
  import { createMessageFormatter, type InterpolationValues } from '$lib/elements/format-message';
  import { handleMissingMessage } from '$lib/utils/i18n';

  interface Props {
    key: Translations;
    values?: InterpolationValues;
    children?: Snippet<[{ tag?: string; message?: string }]>;
  }

  let { key, values = {}, children }: Props = $props();

  const resolveLocale = (currentLocale: string | null | undefined): string => {
    if (!currentLocale) {
      throw new Error('Cannot format a message without first setting the initial locale.');
    }
    return currentLocale;
  };

  const rawMessage = $derived(($json(key) as string) || key);
  const activeLocale = $derived(resolveLocale($i18nLocale));
  const formatMessage = $derived(createMessageFormatter(rawMessage, activeLocale));

  // Notify the missing-message hook because `$json` does not trigger `$t`'s missing lookup handler.
  $effect(() => {
    if (!$json(key)) {
      handleMissingMessage({ id: key });
    }
  });

  const parts = $derived.by(() => {
    // Evaluate formatter before entering try/catch so missing-locale errors propagate.
    const format = formatMessage;
    try {
      return format(values);
    } catch (error) {
      if (error instanceof Error) {
        console.warn(`Message "${key}" has syntax error:`, error.message);
      }
      return [{ message: rawMessage, tag: undefined }];
    }
  });
</script>

<!--
@component
Formats an ICU message containing lightweight markup tags, delegating each tagged
segment to the `children` snippet while rendering untagged text safely.
-->
<!-- eslint-disable-next-line svelte/require-each-key -->
{#each parts as part}
  {#if part.tag && children}
    {@render children({ tag: part.tag, message: part.message })}
  {:else}
    {part.message}
  {/if}
{/each}
