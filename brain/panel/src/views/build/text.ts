// Small pieces of the Build page's text, shared by its sub-tabs.

import { _ } from '@/i18n'
import { ApiError } from '@/lib/api'
import type { RGB, Size } from './types'

/** East–west × height × north–south: 9×7×7. */
export const sizeText = (s: Size | undefined): string => (s ? `${s.x}×${s.y}×${s.z}` : '')

export const rgb = (c: RGB): string => `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`

/** How many kinds of block: “1 kind”, “12 kinds”. */
export const kindsText = (n: number): string => (n === 1 ? _('1 kind') : _('{{n}} kinds', { n }))

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Why a schematic could not be read: not being connected to the game is said plainly. */
export function blueprintProblem(e: unknown): string {
  const status = e instanceof ApiError ? e.status : 0
  const message = errorMessage(e)
  if (status === 503) return _('Not connected to the game; schematics are stored on the game server, so it cannot be read now. ({{message}})', { message })
  if (status === 404) return _('This version of the brain cannot read the cells of a schematic yet.')
  return _('Could not read this schematic: {{message}}', { message })
}

/** Why the 3D preview's data did not come. */
export function modelProblem(kind: 'draft' | 'blueprint', e: unknown): string {
  return _('Could not load the 3D preview data: {{message}}', { message: kind === 'blueprint' ? blueprintProblem(e) : errorMessage(e) })
}

/** Why a multiblock machine's structure did not load. */
export function structureProblem(e: unknown): string {
  return _("Could not load this machine's structure: {{message}}", { message: errorMessage(e) })
}

/** The block-by-hand note under a material list: how many kinds it leaves for people, and why. */
export function byHandText(n: number): string {
  return n === 1
    ? _('It leaves 1 kind of block for people to place (blocks with contents or a facing: chests, stairs, machines and the like). Hover over it to see why.')
    : _(
        'It leaves {{n}} kinds of block for people to place (blocks with contents or a facing: chests, stairs, machines and the like). Hover over them to see why.',
        { n },
      )
}
