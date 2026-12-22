import {
  DOUBLE_TAP_MS,
  filmstripFrameAt,
  formatClock,
  returnFocusToViewer,
  tapZone,
  VideoTaps,
  type TapContext,
} from '$lib/frameleaf/video-controls';

describe('formatClock', () => {
  it('writes minutes and seconds, and hours from an hour', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(65.9)).toBe('1:05');
    expect(formatClock(3725)).toBe('1:02:05');
    expect(formatClock(-3)).toBe('0:00');
    expect(formatClock(NaN)).toBe('0:00');
  });
});

describe('tapZone', () => {
  it('splits the picture into thirds', () => {
    const box = { left: 100, width: 300 };
    expect(tapZone(150, box)).toBe('back');
    expect(tapZone(250, box)).toBe('middle');
    expect(tapZone(390, box)).toBe('forward');
    expect(tapZone(10, { left: 0, width: 0 })).toBe('middle');
  });
});

describe('filmstripFrameAt', () => {
  const filmstrip = {
    durationMs: 10_000,
    frameWidth: 320,
    frameHeight: 180,
    frames: [
      { index: 0, timeMs: 1250, x: 0, y: 0 },
      { index: 1, timeMs: 3750, x: 320, y: 0 },
      { index: 2, timeMs: 6250, x: 0, y: 180 },
      { index: 3, timeMs: 8750, x: 320, y: 180 },
    ],
  };

  it('gives the tile of the slice of the video a time falls in', () => {
    expect(filmstripFrameAt(filmstrip, 'sprite', 0)).toEqual({ url: 'sprite', x: 0, y: 0, width: 320, height: 180 });
    expect(filmstripFrameAt(filmstrip, 'sprite', 5)).toMatchObject({ x: 0, y: 180 });
    expect(filmstripFrameAt(filmstrip, 'sprite', 60)).toMatchObject({ x: 320, y: 180 });
  });

  it('has nothing without frames', () => {
    expect(filmstripFrameAt({ ...filmstrip, frames: [] }, 'sprite', 1)).toBeUndefined();
  });
});

describe('VideoTaps', () => {
  const context = (zone: TapContext['zone'], extra: Partial<TapContext> = {}): TapContext => ({
    zone,
    canSkip: true,
    middleDouble: false,
    ...extra,
  });
  let now = 1000;
  const press = (pointerType = 'touch', clientX = 50, at = now) => ({
    pointerId: 1,
    pointerType,
    clientX,
    clientY: 50,
    timeStamp: at,
  });
  const tap = (taps: VideoTaps, ctx: TapContext, pointerType = 'touch') => {
    taps.down(press(pointerType));
    const result = taps.up(press(pointerType), ctx);
    now += 100;
    return result;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1000;
  });
  afterEach(() => vi.useRealTimers());

  it('waits for a second touch on a side before playing or pausing', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    expect(tap(taps, context('forward'))).toBe(true);
    expect(actions.toggle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DOUBLE_TAP_MS);
    expect(actions.toggle).toHaveBeenCalledTimes(1);
  });

  it('skips on a double touch on a side and keeps skipping while the taps come', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    tap(taps, context('back'));
    tap(taps, context('back'));
    tap(taps, context('back'));
    vi.advanceTimersByTime(DOUBLE_TAP_MS * 2);
    expect(actions.skip.mock.calls).toEqual([[-10], [-10]]);
    expect(actions.toggle).not.toHaveBeenCalled();
  });

  it('keeps a waiting single tap when the next tap lands on another side', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    tap(taps, context('back'));
    tap(taps, context('forward'));
    vi.advanceTimersByTime(DOUBLE_TAP_MS);
    expect(actions.toggle).toHaveBeenCalledTimes(2);
    expect(actions.skip).not.toHaveBeenCalled();
  });

  it('plays or pauses at once in the middle when a double tap there means nothing', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    tap(taps, context('middle'));
    tap(taps, context('middle'));
    expect(actions.toggle).toHaveBeenCalledTimes(2);
    expect(actions.skip).not.toHaveBeenCalled();
  });

  it('leaves a double tap in the middle to the zoom', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    tap(taps, context('middle', { middleDouble: true }));
    tap(taps, context('middle', { middleDouble: true }));
    vi.advanceTimersByTime(DOUBLE_TAP_MS * 2);
    expect(actions.toggle).not.toHaveBeenCalled();
    expect(actions.skip).not.toHaveBeenCalled();
  });

  it('does not skip while zoomed in', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    tap(taps, context('forward', { canSkip: false }));
    tap(taps, context('forward', { canSkip: false }));
    expect(actions.skip).not.toHaveBeenCalled();
    expect(actions.toggle).toHaveBeenCalledTimes(2);
  });

  it('plays a mouse click at once, and a double click skips and puts the play state back', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    tap(taps, context('forward'), 'mouse');
    expect(actions.toggle).toHaveBeenCalledTimes(1);
    tap(taps, context('forward'), 'mouse');
    expect(actions.toggle).toHaveBeenCalledTimes(2);
    expect(actions.skip).toHaveBeenCalledWith(10);
    tap(taps, context('forward'), 'mouse');
    expect(actions.toggle).toHaveBeenCalledTimes(2);
    expect(actions.skip).toHaveBeenCalledTimes(2);
  });

  it('is not a tap when the press moved, lasted, or a second finger came down', () => {
    const actions = { toggle: vi.fn(), skip: vi.fn() };
    const taps = new VideoTaps(actions);
    taps.down(press('touch', 50));
    expect(taps.up(press('touch', 90), context('middle'))).toBe(false);
    taps.down(press('touch', 50, 0));
    expect(taps.up(press('touch', 50, 900), context('middle'))).toBe(false);
    taps.down(press());
    taps.down({ ...press(), pointerId: 2 });
    expect(taps.up(press(), context('middle'))).toBe(false);
    expect(actions.toggle).not.toHaveBeenCalled();
  });
});

describe('returnFocusToViewer', () => {
  afterEach(() => document.body.replaceChildren());

  it('focuses the viewer frame, or lets go of the control outside a viewer', () => {
    const frame = document.createElement('section');
    frame.id = 'frameleaf-asset-viewer';
    frame.tabIndex = -1;
    const button = document.createElement('button');
    frame.append(button);
    document.body.append(frame);
    button.focus();
    returnFocusToViewer(button);
    expect(document.activeElement).toBe(frame);

    const alone = document.createElement('button');
    document.body.append(alone);
    alone.focus();
    returnFocusToViewer(alone);
    expect(document.activeElement).not.toBe(alone);
  });
});
