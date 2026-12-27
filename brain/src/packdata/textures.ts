// The atlas of block textures: one large image put together from the block textures images.sqlite holds, with which
// texture is in which cell. The panel's 3D preview and the first-person view use it to give blocks their real
// textures. The brain puts the image together when it is first asked for and tells the panel which cell each block
// uses.

export interface TextureAtlas {
  /** Side length of one texture cell (pixels). */
  tile: number
  /** Columns and rows of the atlas; cell n is in column n % columns, row floor(n / columns). */
  columns: number
  rows: number
  /** Texture name (a block color's tex / texTop) → which cell. */
  tiles: Map<string, number>
  /**
   * What tells this atlas from another. The panel includes it in the URL, so that with a new dataset the browser
   * doesn't go on using the old one.
   */
  version: string
  /** The atlas as a PNG. */
  readPng(): Buffer
}
