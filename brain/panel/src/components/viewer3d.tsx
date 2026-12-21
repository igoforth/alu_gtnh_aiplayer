'use client'

// The 3D preview (drag to turn, scroll to zoom, cut layer by layer) inside a React tree. The viewer itself is the
// brain's src/render/viewer3d.js, plain WebGL shared with the vision renderer: it fills the element it is given and
// is destroyed when the component goes away or the scene changes.

import { useEffect, useRef } from 'react'
import { useTranslation } from '@/i18n'
import { createViewer } from '../../../src/render/viewer3d.js'

/** A scene as the brain sends it (/api/drafts/model, /api/pictures/model…; src/render/scene.ts). */
export type Scene = Parameters<typeof createViewer>[1]

export function Viewer3D({ scene, className }: { scene: Scene; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  // biome-ignore lint/correctness/useExhaustiveDependencies: the translator is the same for the page's whole life
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const viewer = createViewer(root, scene, t)
    return () => {
      viewer?.destroy()
      root.replaceChildren()
    }
  }, [scene])
  return <div ref={ref} className={className} />
}
