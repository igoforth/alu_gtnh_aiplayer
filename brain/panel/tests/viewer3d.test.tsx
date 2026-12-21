// The 3D viewer (src/render/viewer3d.js) inside the panel: it speaks the translator it is given (the panel's, through
// <Viewer3D>), and English without one. jsdom has no WebGL, so what it shows is its "cannot run WebGL" sentence.

import assert from 'node:assert/strict'
import { render } from '@testing-library/react'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import { Viewer3D } from '@/components/viewer3d'
import { createViewer } from '../../src/render/viewer3d.js'
import { useLanguage } from './catalog'

const scene = { size: { x: 1, y: 1, z: 1 } }

beforeAll(() => {
  // jsdom has no canvas contexts at all; say so quietly instead of through its "not implemented" error
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterAll(() => vi.restoreAllMocks())

describe('the 3D viewer in English', () => {
  it('speaks the translator it is given, and English without one', async () => {
    await useLanguage('eng')
    const { container } = render(<Viewer3D scene={scene} />)
    assert.equal(container.textContent, "This browser cannot run WebGL, so the 3D preview is unavailable; see the brain's pictures below.")
    const root = document.createElement('div')
    assert.equal(createViewer(root, scene), null)
    assert.equal(root.textContent, "This browser cannot run WebGL, so the 3D preview is unavailable; see the brain's pictures below.")
  })
})

describe('the 3D viewer in Chinese', () => {
  it('is given the panel translator', async () => {
    await useLanguage('zho')
    const { container } = render(<Viewer3D scene={scene} className="stage" />)
    assert.equal(container.textContent, '这个浏览器开不了 WebGL，三维预览用不了；看下面大脑画的图。')
    assert.equal(container.querySelector('div.stage > p.muted')?.textContent, '这个浏览器开不了 WebGL，三维预览用不了；看下面大脑画的图。')
  })
})
