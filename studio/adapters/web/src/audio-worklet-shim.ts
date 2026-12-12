/**
 * The preview's sound on a page opened over plain http (FL-2063).
 *
 * Browsers withhold `AudioWorklet` from a page that is not a secure context, and the editor sends all
 * of its sound through worklets, so the preview played in silence. This runs the same processor code
 * on the page itself, through `ScriptProcessorNode`, which every browser still offers there.
 *
 * ponytail: the main thread makes the sound, so each processor adds one block (about 20 ms) and a busy
 * page can crackle. Opening Frameleaf over https gets the real worklet.
 */
const BLOCK = 1024

interface Processor {
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean
}

interface WorkletScope {
  AudioWorkletNode?: unknown
  AudioWorkletProcessor?: unknown
  registerProcessor?: (name: string, processor: new (options: AudioWorkletNodeOptions) => Processor) => void
  BaseAudioContext?: { prototype: object }
  currentFrame?: number
  sampleRate?: number
}

const planes = (buffer: AudioBuffer | null | undefined): Float32Array[] =>
  buffer ? Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel)) : []

export function installAudioWorkletShim(
  target: typeof globalThis = globalThis,
  load: (url: string) => Promise<unknown> = (url) => import(/* @vite-ignore */ new URL(url, document.baseURI).href),
): void {
  const scope = target as unknown as WorkletScope
  // Chromium withholds `context.audioWorklet` but leaves the `AudioWorkletNode` name in place.
  if (!scope.BaseAudioContext || 'audioWorklet' in scope.BaseAudioContext.prototype) return

  const processors = new Map<string, new (options: AudioWorkletNodeOptions) => Processor>()
  let constructing: MessagePort | undefined

  // What a worklet module expects to find around it.
  scope.registerProcessor = (name, processor) => void processors.set(name, processor)
  scope.AudioWorkletProcessor = class {
    readonly port = constructing
  }

  scope.AudioWorkletNode = class {
    constructor(context: BaseAudioContext, name: string, options: AudioWorkletNodeOptions = {}) {
      const Registered = processors.get(name)
      if (!Registered) throw new DOMException(`No processor is registered as ${name}`, 'InvalidStateError')
      const channels = options.outputChannelCount?.[0] ?? Math.max(2, context.destination.channelCount)
      const channel = new MessageChannel()
      constructing = channel.port2
      scope.sampleRate = context.sampleRate
      const processor = new Registered(options)
      constructing = undefined

      const node = Object.assign(
        context.createScriptProcessor(BLOCK, options.numberOfInputs === 0 ? 0 : channels, channels),
        { port: channel.port1, onprocessorerror: null as ((event: Event) => void) | null },
      )
      node.onaudioprocess = ({ inputBuffer, outputBuffer, playbackTime }) => {
        scope.sampleRate = context.sampleRate
        scope.currentFrame = Math.round(playbackTime * context.sampleRate)
        try {
          processor.process([planes(inputBuffer)], [planes(outputBuffer)], {})
        } catch (error) {
          // As the platform does: a processor that throws is silent from then on.
          node.onaudioprocess = null
          console.error(`The audio processor ${name} stopped`, error)
          node.onprocessorerror?.(new Event('processorerror'))
        }
      }
      // The node itself is returned, so it connects like any other.
      return node
    }
  }

  Object.defineProperty(scope.BaseAudioContext.prototype, 'audioWorklet', {
    configurable: true,
    value: { addModule: async (url: string | URL) => void (await load(String(url))) },
  })
}
