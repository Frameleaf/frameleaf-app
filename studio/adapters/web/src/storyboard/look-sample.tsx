/** A look on the clip's own picture (FL-2495), drawn with the effects the preview and the export use. */
import { useEffect, useRef, useState } from 'react'
import { EffectThumbnail } from '@/features/editor/deps/effects-contract'
import { ensureEffectPreviewPipeline } from '@/features/effects/components/effect-thumbnail/engine'
import type { LOOKS } from './story-look'

const WIDTH = 160
const HEIGHT = 90

/** The middle of the picture at the size of a sample, once for all the looks. */
export function useSample(poster: string | undefined): OffscreenCanvas | null {
  const [sample, setSample] = useState<OffscreenCanvas | null>(null)
  useEffect(() => {
    setSample(null)
    if (!poster || typeof OffscreenCanvas === 'undefined') return
    let current = true
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.src = poster
    image.decode().then(
      () => {
        const canvas = new OffscreenCanvas(WIDTH, HEIGHT)
        const scale = Math.max(WIDTH / image.naturalWidth, HEIGHT / image.naturalHeight)
        const [width, height] = [image.naturalWidth * scale, image.naturalHeight * scale]
        canvas.getContext('2d')?.drawImage(image, (WIDTH - width) / 2, (HEIGHT - height) / 2, width, height)
        if (current) setSample(canvas)
      },
      () => undefined, // The editor's own sample shows instead.
    )
    return () => {
      current = false
    }
  }, [poster])
  return sample
}

export function LookSample({ sample, effects }: { sample: OffscreenCanvas | null; effects: (typeof LOOKS)[number]['effects'] }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!sample || !context) return
    let current = true
    context.drawImage(sample, 0, 0)
    if (effects.length > 0) {
      void ensureEffectPreviewPipeline().then((pipeline) => {
        const drawn =
          current &&
          pipeline?.applyEffectsToCanvas(
            sample,
            effects.map(({ gpuEffectType, params }, index) => ({
              id: `look-${index}`,
              type: gpuEffectType,
              name: gpuEffectType,
              enabled: true,
              params,
            })),
          )
        if (drawn) context.drawImage(drawn, 0, 0, WIDTH, HEIGHT)
      })
    }
    return () => {
      current = false
    }
  }, [sample, effects])
  return sample ? <canvas ref={canvas} width={WIDTH} height={HEIGHT} aria-hidden /> : <EffectThumbnail effects={effects} active={false} />
}
