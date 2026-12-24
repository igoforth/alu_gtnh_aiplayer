// Reading saved analyses, whose reports and explanations are JSON of no checked shape.

import { isRecord } from '../util.ts'

/** The value when it is an object, otherwise an empty one. */
export const object = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})
/** The value when it is a list, otherwise an empty one. */
export const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** The totals an explanation gives of what a plan draws, in the order they are reported. */
export const ENERGY_TOTALS = ['totalEuT', 'averageEuT', 'buildPeakEuT', 'averageSteamMbPerSecond', 'buildPeakSteamMbPerSecond'] as const
type EnergyTotal = (typeof ENERGY_TOTALS)[number]

/** Those of the totals that are there and that is accepts. */
export function energyTotals<T = unknown>(explanation: Record<string, unknown>, is: (value: unknown) => value is T = (value): value is T => value !== undefined): Partial<Record<EnergyTotal, T>> {
  return Object.fromEntries(ENERGY_TOTALS.flatMap((key) => (is(explanation[key]) ? [[key, explanation[key]]] : [])))
}
