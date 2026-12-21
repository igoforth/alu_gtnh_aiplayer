// Images are scaled in the browser before they are sent: at most maxSide pixels on the longest side, as PNG.

import { _ } from '@/i18n'

export interface Shrunk {
  /** The PNG, base64 without the data: prefix. */
  data: string
  width: number
  height: number
  /** The original size, "W×H". */
  from: string
}

/** One already small enough is drawn as it is, not resampled, so pixel art stays sharp. */
export async function shrinkToPng(file: Blob, maxSide: number): Promise<Shrunk> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error(_('The browser does not recognize this file as an image'))
  }
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = scale < 1
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  const from = `${bitmap.width}×${bitmap.height}`
  bitmap.close()
  const url = canvas.toDataURL('image/png')
  return { data: url.slice(url.indexOf(',') + 1), width: canvas.width, height: canvas.height, from }
}
