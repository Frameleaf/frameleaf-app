import { defaults, getBaseUrl } from '@frameleaf/sdk';

/** FL-1979: a template suggested for the person's library, and how many of their photos it would help with. */
export type WorkflowSuggestionResponseDto = { templateKey: string; count: number };

/**
 * ponytail: hand-written calls until the SDK is regenerated with the suggestions endpoints; then swap them for the
 * generated `getWorkflowSuggestions()` and `dismissWorkflowSuggestion({ workflowSuggestionDismissDto })`. They
 * send through the SDK's own defaults (base address, headers, fetch), as `workflow-test-run.ts` does.
 */
const send = async (path: string, init: { method: string; body?: unknown }) => {
  const { fetch: request = fetch, headers } = defaults;
  const sent = new Headers();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value !== undefined && value !== null) {
      sent.set(name, String(value));
    }
  }
  sent.set('Accept', 'application/json');
  if (init.body !== undefined) {
    sent.set('Content-Type', 'application/json');
  }
  const response = await request(`${getBaseUrl()}${path}`, {
    method: init.method,
    headers: sent,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!response.ok) {
    throw new Error(`${init.method} ${path} failed with status ${response.status}`);
  }
  return response;
};

/** Up to three templates, best first; empty while the server is still counting. */
export async function getWorkflowSuggestions(): Promise<WorkflowSuggestionResponseDto[]> {
  return (await (await send('/workflows/suggestions', { method: 'GET' })).json()) as WorkflowSuggestionResponseDto[];
}

/** Stop suggesting a template. */
export async function dismissWorkflowSuggestion({
  workflowSuggestionDismissDto,
}: {
  workflowSuggestionDismissDto: { templateKey: string };
}): Promise<void> {
  await send('/workflows/suggestions/dismiss', { method: 'POST', body: workflowSuggestionDismissDto });
}
