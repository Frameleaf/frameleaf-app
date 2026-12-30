import { goto } from '$app/navigation';
import { page } from '$app/state';
import { PrintError, printsApi, type PrintProject, type PrintProjectUpdate } from '$lib/frameleaf/prints/api';
import { Route } from '$lib/route';

/**
 * A book or calendar to edit. The server leaves Locked photos out of it until the PIN is entered (revision 0), and
 * editing that would lose them, so the PIN is asked first and the editor opens again after it. With edits on the page,
 * `askPin` asks there instead.
 */
export async function openDraft(id: string, askPin?: () => void): Promise<PrintProject> {
  const project = await printsApi.project(id);
  if (project.revision === 0) {
    await (askPin
      ? askPin()
      : goto(Route.pinPrompt({ continue: page.url.pathname + page.url.search }), { replaceState: true }));
    throw new Error('This draft needs the PIN');
  }
  return project;
}

/** Saves a draft. One that has a Locked photo by now needs the PIN: `askPin` asks for it, and the edits wait. */
export async function saveDraft(id: string, body: PrintProjectUpdate, askPin: () => void): Promise<PrintProject> {
  try {
    return await printsApi.saveProject(id, body);
  } catch (error) {
    if (error instanceof PrintError && error.status === 401) {
      askPin();
    }
    throw error;
  }
}
