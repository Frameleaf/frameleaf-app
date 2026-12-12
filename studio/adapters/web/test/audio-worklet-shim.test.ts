import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { installAudioWorkletShim } from '../src/audio-worklet-shim'

const buffer = (...channels: number[][]) => {
  const data = channels.map((channel) => Float32Array.from(channel))
  return { numberOfChannels: data.length, getChannelData: (channel: number) => data[channel]! }
}

/** A window opened over plain http: the context has no `audioWorklet` (FL-2063). */
const insecureScope = () => {
  class BaseAudioContext {
    sampleRate = 48_000
    destination = { channelCount: 2 }
    createScriptProcessor = vi.fn(() => ({ onaudioprocess: null }) as unknown as ScriptProcessorNode)
  }
  const scope = { BaseAudioContext } as unknown as typeof globalThis & Record<string, any>
  const context = new BaseAudioContext() as unknown as AudioContext
  return { scope, context }
}

describe('preview sound on a page that is not a secure context', () => {
  afterEach(() => vi.restoreAllMocks())

  it('runs the registered processor, with its messages and its clock', async () => {
    const { scope, context } = insecureScope()
    installAudioWorkletShim(scope, async () => {
      scope.registerProcessor(
        'gain',
        class extends scope.AudioWorkletProcessor {
          gain = 0
          constructor(options: AudioWorkletNodeOptions) {
            super()
            this.port.onmessage = (event: MessageEvent<number>) => {
              this.gain = event.data
              this.port.postMessage([options.processorOptions, scope.currentFrame, scope.sampleRate])
            }
          }
          process([input]: Float32Array[][], [output]: Float32Array[][]) {
            output!.forEach((plane, channel) => plane.set(input![channel]!.map((sample) => sample * this.gain)))
            return true
          }
        },
      )
    })
    await context.audioWorklet.addModule('gain.js')
    const node: AudioWorkletNode & ScriptProcessorNode = new scope.AudioWorkletNode(context, 'gain', {
      processorOptions: 'root',
    })
    expect(context.createScriptProcessor).toHaveBeenCalledWith(1024, 2, 2)

    const run = () => {
      const outputBuffer = buffer([9, 9], [9, 9])
      node.onaudioprocess!({ inputBuffer: buffer([1, 2], [3, 4]), outputBuffer, playbackTime: 0.5 } as never)
      return [0, 1].map((channel) => [...outputBuffer.getChannelData(channel)])
    }
    expect(run()).toEqual([[0, 0], [0, 0]])
    const reply = new Promise((resolve) => (node.port.onmessage = (event) => resolve(event.data)))
    node.port.postMessage(2)
    expect(await reply).toEqual(['root', 24_000, 48_000])
    expect(run()).toEqual([[2, 4], [6, 8]])
    node.port.close()
  })

  it('reports a processor that throws, once, and stops it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { scope, context } = insecureScope()
    installAudioWorkletShim(scope, async () =>
      scope.registerProcessor('broken', class { process() { throw new Error('bad block') } } as never))
    await context.audioWorklet.addModule('broken.js')
    const node: AudioWorkletNode & ScriptProcessorNode = new scope.AudioWorkletNode(context, 'broken', {
      numberOfInputs: 0,
      outputChannelCount: [1],
    })
    expect(context.createScriptProcessor).toHaveBeenCalledWith(1024, 0, 1)
    node.onprocessorerror = vi.fn()
    node.onaudioprocess!({ inputBuffer: null, outputBuffer: buffer([0]), playbackTime: 0 } as never)
    expect(node.onprocessorerror).toHaveBeenCalledOnce()
    expect(node.onaudioprocess).toBeNull()
    expect(logged).toHaveBeenCalledOnce()
  })

  it('leaves a browser with real worklets alone', () => {
    const { scope, context } = insecureScope()
    const own = { addModule: vi.fn() }
    Object.defineProperty(scope.BaseAudioContext.prototype, 'audioWorklet', { value: own })
    installAudioWorkletShim(scope)
    expect(context.audioWorklet).toBe(own)
    expect(scope.AudioWorkletNode).toBeUndefined()
  })
})
