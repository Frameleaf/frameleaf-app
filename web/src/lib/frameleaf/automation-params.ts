// Kept apart from automations.ts so the old Workflows addresses and Settings can redirect without
// loading the Automations wording (it belongs to the Automations page's message bundle).

/**
 * The Automations page's address parameters for an old Workflows address: the automation it opened
 * (`workflowId`), or a new one copied from a search or an album, with the same values.
 */
export function automationParamsFromWorkflows(search: Pick<URLSearchParams, 'get'>, id = search.get('workflowId')) {
  const workflowQuery = search.get('workflowQuery') || undefined;
  const workflowAlbum = search.get('workflowAlbum') || undefined;
  return {
    automation: id || (workflowQuery || workflowAlbum ? 'new' : undefined),
    workflowQuery,
    workflowName: search.get('workflowName') || undefined,
    workflowAlbum,
  };
}
