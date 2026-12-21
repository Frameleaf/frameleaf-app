<script lang="ts">
  import { LoadingSpinner } from '@frameleaf/ui';
</script>

<div class="spinner-gate absolute inset-0 flex size-full items-center justify-center">
  <LoadingSpinner />
</div>

<style>
  .spinner-gate {
    visibility: hidden;
    animation: reveal-spinner 0s linear 400ms forwards;
  }

  @keyframes reveal-spinner {
    to {
      visibility: visible;
    }
  }
</style>
