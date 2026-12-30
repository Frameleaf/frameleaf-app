import { MediaOperationDestination, RenderWorkerStatus, type RenderWorkerDto } from '@frameleaf/sdk';
import { render, screen } from '@testing-library/svelte';
import RenderWorkersPanel from './RenderWorkersPanel.svelte';

const worker = (overrides: Partial<RenderWorkerDto> = {}) =>
  ({
    id: 'worker-1',
    name: 'Studio worker',
    status: RenderWorkerStatus.Active,
    destination: MediaOperationDestination.Local,
    operationKinds: [],
    lastSeenAt: null,
    gpuMemoryBytes: null,
    maxWallClockMs: null,
    maxOutputBytes: null,
    ...overrides,
  }) as unknown as RenderWorkerDto;
const show = (row: RenderWorkerDto) =>
  render(RenderWorkersPanel, {
    workers: [row],
    now: new Date(),
    onEnrol: vi.fn(),
    onEdit: vi.fn(),
    onRevoke: vi.fn(),
  });

it('says beside the worker that it is older than the server, and what to update (FL-2511)', () => {
  show(worker({ engineOutdated: true }));
  expect(screen.getByTestId('render-worker-outdated')).toHaveTextContent('frameleaf_render_workers_outdated');
});

it('says nothing for a worker with the same code, or when it is not known', () => {
  show(worker());
  expect(screen.queryByTestId('render-worker-outdated')).not.toBeInTheDocument();
});
