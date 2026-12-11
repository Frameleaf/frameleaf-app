import { defaults, getBaseUrl, type WorkflowIssueDto, type WorkflowPreviewDto } from '@frameleaf/sdk';

/** FL-1977: what `POST /workflows/test-run` answers; nothing runs and nothing changes. */
export type WorkflowTestRunResponseDto = {
  /** Photos that match Which photos today. */
  count: number;
  evaluatedAt: string;
  issues: WorkflowIssueDto[];
  /** Every action and block, in definition order. */
  nodes: Array<{
    id: string;
    /** Photos that reach it. */
    reached: number;
    /** An earlier step can stop a photo, so `reached` is the most it can be. */
    upTo: boolean;
    /** A run pauses here (Wait, Ask me first, At most); the test passes straight through. */
    wouldWait: boolean;
    paths: Array<{ id: string; count: number }>;
  }>;
};

/**
 * A test run of a draft (FL-1977).
 *
 * ponytail: a hand-written call until the SDK is regenerated with the test-run endpoint; then swap it for the
 * generated `testRunWorkflow({ workflowPreviewDto })` and its `WorkflowTestRunResponseDto`. It sends the same
 * request through the SDK's own defaults (base address, headers, fetch), so only the types can drift.
 */
export async function testRunWorkflow({
  workflowPreviewDto,
}: {
  workflowPreviewDto: WorkflowPreviewDto;
}): Promise<WorkflowTestRunResponseDto> {
  const { fetch: request = fetch, headers } = defaults;
  const sent = new Headers();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value !== undefined && value !== null) {
      sent.set(name, String(value));
    }
  }
  sent.set('Content-Type', 'application/json');
  sent.set('Accept', 'application/json');
  const response = await request(`${getBaseUrl()}/workflows/test-run`, {
    method: 'POST',
    headers: sent,
    body: JSON.stringify(workflowPreviewDto),
  });
  if (!response.ok) {
    throw new Error(`Test run failed with status ${response.status}`);
  }
  return (await response.json()) as WorkflowTestRunResponseDto;
}
