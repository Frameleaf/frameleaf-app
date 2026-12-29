// Its own file: the 2.0 notification bell is on every page and must not bring the automation editor's words along.
import type { WorkflowApprovalResponseDto } from '@frameleaf/sdk';

/** FL-2017: one automation's photos waiting at an Ask me first block. */
export type ApprovalGroup = {
  id: string;
  name: string;
  requests: WorkflowApprovalResponseDto[];
  /** The earliest deadline: the first photo the automation gives up on. */
  answerBy: string;
};

/**
 * FL-2017 (prototype `approvalGroups`): requests grouped by automation, in the order "Your automations"
 * lists them and under the name it shows; one the list does not have comes last, under the server's name.
 */
export function approvalGroups(
  requests: WorkflowApprovalResponseDto[],
  order: ReadonlyArray<{ id: string; name: string | null }>,
): ApprovalGroup[] {
  const groups = new Map<string, ApprovalGroup>();
  for (const request of requests) {
    const group = groups.get(request.workflowId);
    if (!group) {
      const listed = order.find((item) => item.id === request.workflowId);
      groups.set(request.workflowId, {
        id: request.workflowId,
        name: listed ? (listed.name ?? '') : request.workflowName,
        requests: [request],
        answerBy: request.answerBy,
      });
      continue;
    }
    group.requests.push(request);
    // blocks can wait for different times, so it is not always the oldest request's (ISO times sort as text)
    if (request.answerBy < group.answerBy) {
      group.answerBy = request.answerBy;
    }
  }
  const rank = (id: string) => {
    const index = order.findIndex((item) => item.id === id);
    return index === -1 ? order.length : index;
  };
  return [...groups.values()].sort((a, b) => rank(a.id) - rank(b.id));
}
