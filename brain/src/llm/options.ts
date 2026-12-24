// How an adapter describes its own options (Adapter.options): the panel draws its form from this.

import type { AdapterOptionInfo } from './types.ts'

/** One of several words; the first is the default. */
export const choice = (key: string, description: string, values: readonly string[]): AdapterOptionInfo => ({ key, description, type: 'enum', values: [...values], default: values[0]! })

export const toggle = (key: string, description: string, byDefault: boolean): AdapterOptionInfo => ({ key, description, type: 'boolean', default: byDefault })
