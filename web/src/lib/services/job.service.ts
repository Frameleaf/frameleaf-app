import { createJob, type JobCreateDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

export async function handleCreateJob(dto: JobCreateDto): Promise<boolean | undefined> {
  const format = await getFormatter();

  try {
    await createJob({ jobCreateDto: dto });
    eventManager.emit('JobCreate', { dto });
    toastManager.primary(format('admin.job_created'));
    return true;
  } catch (error) {
    handleError(error, format('errors.unable_to_submit_job'));
    return undefined;
  }
}
