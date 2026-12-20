import { get } from 'svelte/store';
import { PlacesGroupBy, placesViewSettings, type PlacesViewSettings } from '$lib/stores/preferences.store';

export const isPlacesGroupCollapsed = (settings: PlacesViewSettings, groupId: string): boolean => {
  if (settings.groupBy === PlacesGroupBy.None) {
    return false;
  }
  const collapsed = settings.collapsedGroups?.[settings.groupBy];
  return collapsed ? collapsed.includes(groupId) : false;
};

export const togglePlacesGroupCollapsing = (groupId: string): void => {
  const current = get(placesViewSettings);
  if (current.groupBy === PlacesGroupBy.None) {
    return;
  }

  const groupMap = current.collapsedGroups ?? {};
  const existing = groupMap[current.groupBy] ?? [];
  const nextGroup = existing.includes(groupId) ? existing.filter((id) => id !== groupId) : [...existing, groupId];

  placesViewSettings.set({
    ...current,
    collapsedGroups: {
      ...groupMap,
      [current.groupBy]: nextGroup,
    },
  });
};

export const collapseAllPlacesGroups = (groupIds: string[]): void => {
  placesViewSettings.update((current) => ({
    ...current,
    collapsedGroups: {
      ...current.collapsedGroups,
      [current.groupBy]: [...groupIds],
    },
  }));
};

export const expandAllPlacesGroups = (): void => {
  collapseAllPlacesGroups([]);
};
