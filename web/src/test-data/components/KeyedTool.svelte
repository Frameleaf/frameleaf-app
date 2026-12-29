<!-- A tool that acts on a key pressed anywhere, as the duplicate review does, with a search field, a filter and a form. -->
<script lang="ts">
  let kept = $state(0);
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === 'k' && !(event.target as Element).closest?.('input')) {
      kept++;
      document.body.dataset.kept = String(kept);
    }
  }}
/>
<input type="search" aria-label="Find a group" />
<div data-filter>
  <select aria-label="Show"><option>Open</option><option>All</option></select>
  <button type="button" aria-pressed="false">Everyone</button>
</div>
<input aria-label="Group name" />
<button type="button" role="switch" aria-checked="false" aria-label="Turned on">On</button>
<button type="button">Refresh</button>
