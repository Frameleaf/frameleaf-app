<script lang="ts">
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';

  const store = getSystemConfigDraft()!;
</script>

<p data-testid="days">{store.draft.trash.days}</p>
<p data-testid="revision">{store.revision}</p>
<p data-testid="notice">{store.notice?.code ?? ''}</p>
<button type="button" onclick={() => (store.draft.trash.days = 60)}>edit</button>
<button type="button" onclick={() => (store.draft.trash.days = 90)}>edit more</button>
<button type="button" onclick={() => void store.save()}>save</button>
