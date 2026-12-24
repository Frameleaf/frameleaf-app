/**
 * FL-2415: makes a video file of something drawn on a canvas, with its recording, in the viewer's own browser.
 *
 * Browsers offer their video encoder only on secure pages. There each frame is drawn and encoded as fast as it goes.
 * On a server opened over plain http, the canvas is recorded while it plays instead, which takes as long as the video.
 */
const RATE = 30;
/** Enough for falling snow at 1080p. */
const BITRATE = 8_000_000;

export type Film = {
  canvas: HTMLCanvasElement;
  /** Draws the moment `time`, `step` seconds after the one before. */
  draw: (time: number, step: number) => void;
  /** Its length in seconds. */
  length: number;
  /** Address of the recording: AAC in an MP4 file, so it can be copied as it is. */
  sound: string;
  onProgress: (part: number) => void;
  signal: AbortSignal;
  /** Where frames cannot be encoded: made in the very click that asked for the video, or it may stay silent. */
  audio?: AudioContext;
};

/** Whether frames can be encoded faster than they play. */
export const canEncode = () => 'VideoEncoder' in globalThis;
export const canMakeVideo = () => canEncode() || 'MediaRecorder' in globalThis;

export async function makeVideo(film: Film): Promise<Blob> {
  const reply = await fetch(film.sound, { signal: film.signal });
  if (!reply.ok) {
    throw new Error(`The recording did not load: ${reply.status}`);
  }
  const sound = await reply.blob();
  return film.audio ? record(film, film.audio, sound) : encode(film, sound);
}

async function encode({ canvas, draw, length, onProgress, signal }: Film, sound: Blob) {
  const {
    BlobSource,
    BufferTarget,
    CanvasSource,
    EncodedAudioPacketSource,
    EncodedPacketSink,
    getFirstEncodableVideoCodec,
    Input,
    MP4,
    Mp4OutputFormat,
    Output,
  } = await import('mediabunny');
  const { width, height } = canvas;
  // H.264 plays everywhere; the others are for browsers built without it.
  const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'av1', 'vp9'], { width, height, bitrate: BITRATE });
  const track = await new Input({ source: new BlobSource(sound), formats: [MP4] }).getPrimaryAudioTrack();
  if (!codec || !track?.codec) {
    throw new Error('This browser cannot make a video');
  }
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const picture = new CanvasSource(canvas, { codec, bitrate: BITRATE });
  const voice = new EncodedAudioPacketSource(track.codec);
  output.addVideoTrack(picture, { frameRate: RATE });
  output.addAudioTrack(voice);
  await output.start();
  try {
    const decoderConfig = (await track.getDecoderConfig()) ?? undefined;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      await voice.add(packet, { decoderConfig });
    }
    voice.close();
    const frames = Math.round(length * RATE);
    for (let index = 0; index < frames; index++) {
      signal.throwIfAborted();
      draw(index / RATE, 1 / RATE);
      await picture.add(index / RATE, 1 / RATE);
      if (index % 6 === 0) {
        onProgress(index / frames);
        // Lets the page answer clicks. Timers crawl in a hidden tab, where there is nothing to click.
        if (!document.hidden) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    }
    await output.finalize();
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  }
  return new Blob([output.target.buffer!], { type: 'video/mp4' });
}

async function record({ canvas, draw, length, onProgress, signal }: Film, context: AudioContext, sound: Blob) {
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  // The page stops drawing while it is hidden, so the recording waits too.
  const hide = () => {
    if (recorder?.state === 'recording' && document.hidden) {
      recorder.pause();
      void context.suspend();
    } else if (recorder?.state === 'paused' && !document.hidden) {
      recorder.resume();
      void context.resume();
    }
  };
  try {
    const voice = context.createBufferSource();
    voice.buffer = await context.decodeAudioData(await sound.arrayBuffer());
    const heard = context.createMediaStreamDestination();
    voice.connect(heard);
    draw(0, 0);
    stream = new MediaStream([...canvas.captureStream(RATE).getTracks(), ...heard.stream.getTracks()]);
    const mimeType = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4', 'video/webm'].find((type) =>
      MediaRecorder.isTypeSupported(type),
    );
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: BITRATE });
    const parts: Blob[] = [];
    recorder.addEventListener('dataavailable', ({ data }) => {
      parts.push(data);
    });
    const stopped = new Promise((resolve, reject) => {
      recorder!.addEventListener('stop', resolve);
      recorder!.addEventListener('error', () => reject(new Error('The recording stopped')));
    });
    // A browser that keeps sound blocked never answers.
    await Promise.race([
      context.resume(),
      new Promise((_, reject) => {
        signal.addEventListener('abort', reject);
        setTimeout(() => reject(new Error('Sound is blocked')), 8000);
      }),
    ]);
    signal.throwIfAborted();
    recorder.start(1000);
    document.addEventListener('visibilitychange', hide);
    const began = context.currentTime;
    voice.start();
    let last = 0;
    await new Promise<void>((resolve, reject) => {
      const next = () => {
        const time = context.currentTime - began;
        if (signal.aborted || time >= length) {
          return signal.aborted ? reject(new DOMException('Cancelled', 'AbortError')) : resolve();
        }
        draw(time, Math.min(0.05, time - last));
        last = time;
        onProgress(time / length);
        requestAnimationFrame(next);
      };
      stopped.catch(reject);
      next();
    });
    recorder.stop();
    await stopped;
    return new Blob(parts, { type: recorder.mimeType.split(';', 1)[0] });
  } finally {
    document.removeEventListener('visibilitychange', hide);
    for (const track of stream?.getTracks() ?? []) {
      track.stop();
    }
  }
}

/** Hands the file over: to the share sheet on a phone, where that is how a video reaches the photo library. */
export async function handOver(blob: Blob, name: string) {
  const file = new File([blob], `${name}.${blob.type.endsWith('webm') ? 'webm' : 'mp4'}`, { type: blob.type });
  if (isShared(file)) {
    // Closing the share sheet is not a failure.
    // eslint-disable-next-line tscompat/tscompat -- isShared() checked for it
    await navigator.share({ files: [file] }).catch(() => {});
    return;
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** The share sheet opens only straight after a tap, so the viewer has to ask for it. */
export const isShared = (file: Blob) =>
  matchMedia('(pointer: coarse)').matches &&
  // eslint-disable-next-line tscompat/tscompat -- a browser without it downloads instead
  !!navigator.canShare?.({ files: [new File([file], 'video.mp4', { type: file.type })] });
