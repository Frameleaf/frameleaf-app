import { goto } from '$app/navigation';
import { page } from '$app/state';
import { printsApi, type PrintProject } from '$lib/frameleaf/prints/api';
import { Route } from '$lib/route';

/**
 * A book or calendar to edit. The server leaves Locked photos out of it until the PIN is entered (revision 0), and
 * editing that would lose them, so the PIN is asked first and the editor opens again after it.
 */
export async function openDraft(id: string): Promise<PrintProject> {
  const project = await printsApi.project(id);
  if (project.revision === 0) {
    await goto(Route.pinPrompt({ continue: page.url.pathname + page.url.search }));
    throw new Error('This draft needs the PIN');
  }
  return project;
}
