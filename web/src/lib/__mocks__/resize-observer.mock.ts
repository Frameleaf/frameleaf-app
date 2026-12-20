import { vi } from 'vitest';

const createResizeObserverStub = () => ({
  observe: vi.fn(),
  unobserve: vi.fn(),
  disconnect: vi.fn(),
});

export function getResizeObserverMock() {
  return vi.fn(function MockResizeObserver() {
    return createResizeObserverStub();
  });
}
