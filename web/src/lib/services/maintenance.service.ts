import { setMaintenanceMode, type SetMaintenanceModeDto } from '@frameleaf/sdk';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

export async function handleSetMaintenanceMode(dto: SetMaintenanceModeDto): Promise<void> {
  const format = await getFormatter();

  try {
    await setMaintenanceMode({ setMaintenanceModeDto: dto });
  } catch (error) {
    handleError(error, format('admin.maintenance_start_error'));
  }
}
