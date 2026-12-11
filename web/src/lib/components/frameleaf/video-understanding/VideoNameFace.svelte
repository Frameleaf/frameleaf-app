<script lang="ts">
  /**
   * "Add a name" for a face Frameleaf found in a video but has no name for (owner decision 7). The
   * picker opens with the cursor in its search field; a typed name that matches nobody makes a new
   * person.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PersonPicker from '$lib/components/frameleaf/people/PersonPicker.svelte';
  import { videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountPlusOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = { assetId: string; clusterKey: string };

  let { assetId, clusterKey }: Props = $props();

  let naming = $state(false);
  let saving = $state(false);

  const name = async (who: { personId: string } | { name: string }) => {
    if (saving) {
      return;
    }
    saving = true;
    try {
      await videoUnderstanding.nameFace(assetId, clusterKey, who);
      naming = false;
    } catch (error) {
      handleError(error, $t('frameleaf_video_name_failed'));
    } finally {
      saving = false;
    }
  };
</script>

{#if naming}
  <PersonPicker
    label={$t('frameleaf_video_who_is_this')}
    searchLabel={$t('frameleaf_video_search_or_type_name')}
    newLabel={(typed) => $t('frameleaf_video_new_person', { values: { name: typed } })}
    namedOnly
    onPick={(person) => void name({ personId: person.id })}
    onNew={(typed) => void name({ name: typed })}
    onCancel={() => (naming = false)}
  />
{:else}
  <Button onclick={() => (naming = true)}>
    <Icon icon={mdiAccountPlusOutline} size="16" aria-hidden />
    {$t('frameleaf_video_add_name')}
  </Button>
{/if}
