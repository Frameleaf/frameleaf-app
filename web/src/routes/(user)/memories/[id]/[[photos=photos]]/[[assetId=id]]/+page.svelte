<script lang="ts">
  import { afterNavigate, beforeNavigate } from '$app/navigation';
  import MemoryPlayerPanel from '$lib/components/frameleaf/MemoryPlayerPanel.svelte';
  import { HERO_PAGE_ATTRIBUTE, HERO_SHARED_ATTRIBUTE } from '$lib/frameleaf/motion';

  const HERO_ORIGIN_ROUTES = new Set(['/(user)/memories', '/(user)/explore']);

  function matchesOriginRoute(routeId: string | null | undefined): boolean {
    return routeId !== null && routeId !== undefined && HERO_ORIGIN_ROUTES.has(routeId);
  }

  function applyHeroStageMarkers(): HTMLElement | null {
    const stageElement = document.querySelector<HTMLElement>('[data-fl-memory-stage]');
    const memoryId = stageElement?.dataset.flMemoryStage;
    if (!stageElement || !memoryId) {
      return null;
    }

    stageElement.setAttribute(HERO_SHARED_ATTRIBUTE, `memory:${memoryId}`);
    stageElement.setAttribute(HERO_PAGE_ATTRIBUTE, '');
    return stageElement;
  }

  function clearHeroStageMarkers(stageElement: HTMLElement | null): void {
    if (!stageElement) {
      return;
    }
    stageElement.removeAttribute(HERO_SHARED_ATTRIBUTE);
    stageElement.removeAttribute(HERO_PAGE_ATTRIBUTE);
  }

  beforeNavigate((navigation) => {
    if (matchesOriginRoute(navigation.to?.route.id)) {
      applyHeroStageMarkers();
    }
  });

  afterNavigate((navigation) => {
    if (!matchesOriginRoute(navigation.from?.route.id)) {
      return;
    }
    const markedStage = applyHeroStageMarkers();
    setTimeout(() => clearHeroStageMarkers(markedStage), 0);
  });
</script>

<MemoryPlayerPanel />
