import { sdkMock } from '$lib/__mocks__/sdk.mock';
import {
  computeCoverScale,
  depthMapUrl,
  ellipticalOffset,
  FrameBudget,
  LOW_END_FRAME_MS,
  PARALLAX_ELLIPSE_Y_RATIO,
  PARALLAX_MAX_OFFSET,
  PARALLAX_PERIOD_MS,
  TARGET_FPS_HIGH,
  TARGET_FPS_LOW,
} from '$lib/frameleaf/frame-parallax';

describe('frame-parallax helpers (FL-1029)', () => {
  beforeEach(() => {
    void sdkMock;
  });

  describe('ellipticalOffset', () => {
    it('stays within the 2% max offset bound across the full orbit', () => {
      for (let t = 0; t <= PARALLAX_PERIOD_MS; t += 250) {
        const { x, y } = ellipticalOffset(t);
        expect(Math.abs(x)).toBeLessThanOrEqual(PARALLAX_MAX_OFFSET + 1e-12);
        expect(Math.abs(y)).toBeLessThanOrEqual(PARALLAX_MAX_OFFSET * PARALLAX_ELLIPSE_Y_RATIO + 1e-12);
        expect(Math.hypot(x, y)).toBeLessThanOrEqual(PARALLAX_MAX_OFFSET + 1e-12);
      }
    });

    it('traces a closed elliptical loop over PARALLAX_PERIOD_MS', () => {
      const start = ellipticalOffset(0);
      const quarter = ellipticalOffset(PARALLAX_PERIOD_MS / 4);
      const half = ellipticalOffset(PARALLAX_PERIOD_MS / 2);
      const end = ellipticalOffset(PARALLAX_PERIOD_MS);

      expect(start.x).toBeCloseTo(PARALLAX_MAX_OFFSET, 6);
      expect(start.y).toBeCloseTo(0, 6);
      expect(quarter.x).toBeCloseTo(0, 6);
      expect(quarter.y).toBeCloseTo(PARALLAX_MAX_OFFSET * PARALLAX_ELLIPSE_Y_RATIO, 6);
      expect(half.x).toBeCloseTo(-PARALLAX_MAX_OFFSET, 6);
      expect(end.x).toBeCloseTo(start.x, 6);
      expect(end.y).toBeCloseTo(start.y, 6);
    });
  });

  describe('computeCoverScale', () => {
    it('returns unit scale when aspect ratios match or dimensions are invalid', () => {
      expect(computeCoverScale(1600, 900, 1920, 1080)).toEqual({ scaleX: 1, scaleY: 1 });
      expect(computeCoverScale(0, 0, 1920, 1080)).toEqual({ scaleX: 1, scaleY: 1 });
    });

    it('crops vertically when viewport is wider than image', () => {
      const { scaleX, scaleY } = computeCoverScale(1000, 1000, 2000, 1000);
      expect(scaleX).toBe(1);
      expect(scaleY).toBeCloseTo(0.5, 6);
    });

    it('crops horizontally when viewport is taller than image', () => {
      const { scaleX, scaleY } = computeCoverScale(2000, 1000, 1000, 1000);
      expect(scaleX).toBeCloseTo(0.5, 6);
      expect(scaleY).toBe(1);
    });
  });

  describe('FrameBudget', () => {
    it('stays at 60 fps on smooth 16.6ms frames', () => {
      const budget = new FrameBudget();
      let now = 0;
      for (let i = 0; i < 20; i++) {
        expect(budget.shouldDraw(now)).toBe(true);
        now += 16.67;
      }
      expect(budget.targetFps).toBe(TARGET_FPS_HIGH);
    });

    it('drops to 30 fps on slow devices and skips intermediate frames', () => {
      const budget = new FrameBudget();
      let now = 0;
      const slowDelta = LOW_END_FRAME_MS + 6; // 30ms per frame
      for (let i = 0; i < 15; i++) {
        budget.shouldDraw(now);
        now += slowDelta;
      }
      expect(budget.targetFps).toBe(TARGET_FPS_LOW);

      // Once at 30 fps, draw a frame at `now`, then a frame 16ms later should be skipped, while 34ms later draws
      expect(budget.shouldDraw(now)).toBe(true);
      expect(budget.shouldDraw(now + 16)).toBe(false);
      expect(budget.shouldDraw(now + 34)).toBe(true);
    });

    it('ignores long hidden-tab gaps after reset so it does not falsely drop to 30 fps', () => {
      const budget = new FrameBudget();
      budget.shouldDraw(0);
      budget.reset();
      budget.shouldDraw(60_000);
      expect(budget.targetFps).toBe(TARGET_FPS_HIGH);
    });
  });

  describe('depthMapUrl', () => {
    it('builds the signed-in and paired frame depth endpoints', () => {
      expect(depthMapUrl('asset-1', false)).toMatch(/\/frames\/assets\/asset-1\/depth$/);
      expect(depthMapUrl('asset-1', true)).toMatch(/\/frames\/v1\/assets\/asset-1\/depth$/);
    });
  });
});
