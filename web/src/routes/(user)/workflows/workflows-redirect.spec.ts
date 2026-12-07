import { load as workflows } from './+page';
import { load as viewWorkflow } from './[workflowId]/+page';

const auth = vi.hoisted(() => ({ authenticate: vi.fn() }));
vi.mock('$lib/utils/auth', () => auth);

const at = (path: string) => new URL(`https://example.test${path}`);

/** FL-1969: Workflows became Automations, a page of its own; the old addresses only redirect. */
describe('old Workflows addresses', () => {
  it.each([
    ['/workflows', () => workflows({ url: at('/workflows') } as never), '/automations'],
    [
      '/workflows/abc',
      () => viewWorkflow({ url: at('/workflows/abc'), params: { workflowId: 'abc' } } as never),
      '/automations?automation=abc',
    ],
    [
      '/workflows?workflowQuery=…&workflowName=…',
      () => workflows({ url: at('/workflows?workflowQuery=%7B%7D&workflowName=Dogs') } as never),
      '/automations?automation=new&workflowQuery=%7B%7D&workflowName=Dogs',
    ],
    [
      '/workflows/abc?workflowQuery=…',
      () => viewWorkflow({ url: at('/workflows/abc?workflowQuery=%7B%7D'), params: { workflowId: 'abc' } } as never),
      '/automations?automation=abc&workflowQuery=%7B%7D',
    ],
  ])('%s redirects to the Automations page', async (_, load, location) => {
    await expect(load()).rejects.toMatchObject({ status: 307, location });
    expect(auth.authenticate).toHaveBeenCalled();
  });
});
