import type { MaintenanceAuthDto, MaintenanceStatusResponseDto } from '@frameleaf/sdk';
import { writable, type Writable } from 'svelte/store';

export interface MaintenanceStore {
  auth: Writable<MaintenanceAuthDto>;
  status: Writable<MaintenanceStatusResponseDto | undefined>;
}

export const maintenanceStore: MaintenanceStore = {
  auth: writable<MaintenanceAuthDto>(),
  status: writable<MaintenanceStatusResponseDto | undefined>(undefined),
};
