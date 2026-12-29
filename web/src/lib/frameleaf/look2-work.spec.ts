import { describe, expect, it } from 'vitest';
import { workGroup, workPercent } from '$lib/frameleaf/look2-work';

describe('Background Work groups in 2.0 (FL-2491)', () => {
  const idle = { running: false, left: 0, paused: false, unknown: false };
  it('puts each feature where people look for it', () => {
    expect(workGroup({ ...idle, running: true, left: 3 })).toBe('now');
    expect(workGroup({ ...idle, left: 3 })).toBe('waiting');
    expect(workGroup(idle)).toBe('done');
  });
  it('never calls a paused feature, or one that could not be read, up to date', () => {
    expect(workGroup({ ...idle, paused: true })).toBe('waiting');
    expect(workGroup({ ...idle, unknown: true })).toBe('waiting');
  });
  it('never calls a feature that is turned off up to date, or waiting, but shows a job still running', () => {
    expect(workGroup({ ...idle, off: true })).toBe('off');
    expect(workGroup({ ...idle, off: true, left: 3, paused: true })).toBe('off');
    expect(workGroup({ ...idle, off: true, running: true })).toBe('now');
  });
  it('never fills the bar while work is left', () => {
    expect(workPercent(0, 5)).toBe(0);
    expect(workPercent(9999, 1)).toBe(99);
    expect(workPercent(5, 0)).toBe(100);
  });
});
