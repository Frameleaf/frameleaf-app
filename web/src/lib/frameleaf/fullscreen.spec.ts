import { enterSystemVideoFullscreen } from '$lib/frameleaf/fullscreen';

describe('enterSystemVideoFullscreen', () => {
  const root = (html: string) => {
    const host = document.createElement('div');
    host.innerHTML = html;
    return host;
  };

  it('hands the video to the system player where the browser has one', () => {
    const host = root('<video></video>');
    const enter = vi.fn();
    Object.assign(host.querySelector('video')!, { webkitEnterFullscreen: enter });
    expect(enterSystemVideoFullscreen(host)).toBe(true);
    expect(enter).toHaveBeenCalledOnce();
  });

  it('reaches the real video inside a streaming player', () => {
    const host = root('<hls-video></hls-video>');
    const enter = vi.fn();
    Object.assign(host.querySelector('hls-video')!, { nativeEl: { webkitEnterFullscreen: enter } });
    expect(enterSystemVideoFullscreen(host)).toBe(true);
    expect(enter).toHaveBeenCalledOnce();
  });

  it('says no when there is no video, no system player, or the player refuses', () => {
    expect(enterSystemVideoFullscreen(undefined)).toBe(false);
    expect(enterSystemVideoFullscreen(root('<img />'))).toBe(false);
    expect(enterSystemVideoFullscreen(root('<video></video>'))).toBe(false);

    const host = root('<video></video>');
    Object.assign(host.querySelector('video')!, {
      webkitEnterFullscreen: () => {
        throw new DOMException('not ready', 'InvalidStateError');
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(enterSystemVideoFullscreen(host)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
