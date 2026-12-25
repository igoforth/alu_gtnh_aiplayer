// How tool parameter schemas are written and checked. Supports only the small part of JSON Schema that the tool
// definitions actually use.
// Before the check the input is repaired (repair): a value written as a string where the schema takes no string is
// read as what it stands for: a number ("64"), a boolean ("true"), or an object or array written as JSON text
// ("[{\"id\":\"minecraft:dirt\"}]"). Models do this mostly when they call a tool without its schema in front of them.

export type Schema =
  | { type: 'string'; description?: string; enum?: string[]; minLength?: number; maxLength?: number }
  | { type: 'number' | 'integer'; description?: string; minimum?: number; maximum?: number }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; description?: string; items: Schema; minItems?: number; maxItems?: number }
  | ObjectSchema

export interface ObjectSchema {
  type: 'object'
  description?: string
  properties: Record<string, Schema>
  required?: string[]
  /** Explicit true preserves opaque JSON payloads; the owning tool validates their native format. */
  additionalProperties?: boolean
}

// ── Small helpers for writing schemas ──
// Descriptions are sent to the model every turn: parameters whose name says enough (x, y, z, id, meta, …) may go
// without one (leave it out or give an empty string),
// and how to write them is explained by the description of the parameter one level up ("each {id, meta?, count?}").

/** A field of an object that has to be given. */
interface Needed {
  needed: Schema
}
export const must = (schema: Schema): Needed => ({ needed: schema })

export function obj(fields: Record<string, Schema | Needed>, description?: string): ObjectSchema {
  const isNeeded = (field: Schema | Needed): field is Needed => 'needed' in field
  const s: ObjectSchema = {
    type: 'object',
    properties: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, isNeeded(field) ? field.needed : field])),
    required: Object.keys(fields).filter((name) => isNeeded(fields[name]!)),
    additionalProperties: false,
  }
  if (description !== undefined) s.description = description
  return s
}

/** Sets the fields of a schema that have a value, in this order. */
function schema(type: Schema['type'], description: string | undefined, fields: Record<string, unknown> = {}): Schema {
  return Object.fromEntries(Object.entries({ type, description: description || undefined, ...fields }).filter(([, v]) => v !== undefined)) as unknown as Schema
}

interface Range {
  min?: number
  max?: number
}

export const int = (description?: string, range: Range = {}): Schema => schema('integer', description, { minimum: range.min, maximum: range.max })

export const num = (description?: string, range: Range = {}): Schema => schema('number', description, { minimum: range.min, maximum: range.max })

export const str = (description?: string, opts: { enum?: string[]; maxLength?: number } = {}): Schema => schema('string', description, { minLength: 1, enum: opts.enum, maxLength: opts.maxLength })

export const bool = (description?: string): Schema => schema('boolean', description)

export const arr = (description: string | undefined, items: Schema, range: Range = {}): Schema => schema('array', description, { items, minItems: range.min, maxItems: range.max })

/** A block's position {x, y, z} (integers). */
export function pos(description?: string): ObjectSchema {
  return obj({ x: must(int()), y: must(int()), z: must(int()) }, description)
}

// ── Repairing ──

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The input as the schema means it, where a value was written as a string in a place that takes no string: JSON text
 * of an object or an array where one is expected, a number where a number is, "true"/"false" where a boolean is.
 * A string in a place that takes a string is never touched, and a string that does not stand for the expected kind
 * stays as it is for the check to report. Objects and arrays are gone through by their own schemas.
 */
export function repair(schema: Schema, value: unknown): unknown {
  switch (schema.type) {
    case 'string':
      return value
    case 'number':
    case 'integer':
      return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value
    case 'boolean':
      return value === 'true' ? true : value === 'false' ? false : value
    case 'array': {
      if (typeof value === 'string') {
        const read = parsed(value)
        if (!Array.isArray(read)) return value
        value = read
      }
      return Array.isArray(value) ? value.map((item) => repair(schema.items, item)) : value
    }
    case 'object': {
      if (typeof value === 'string') {
        const read = parsed(value)
        if (!isRecord(read)) return value
        value = read
      }
      if (!isRecord(value)) return value
      // fromEntries creates own data properties (including a literal __proto__ key), not prototype assignments.
      const out: Record<string, unknown> = Object.fromEntries(Object.entries(value))
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(out, key) || out[key] === undefined || out[key] === null) continue
        Object.defineProperty(out, key, { value: repair(sub, out[key]), enumerable: true, configurable: true, writable: true })
      }
      return out
    }
  }
}

// ── Checking ──

export type ValidationResult = { ok: true; value: unknown } | { ok: false; errors: string[] }

function check(schema: Schema, value: unknown, path: string, errors: string[]): unknown {
  const where = path || 'input'
  switch (schema.type) {
    case 'string': {
      if (typeof value === 'number' || typeof value === 'boolean') value = String(value)
      if (typeof value !== 'string') {
        errors.push(`${where} must be a string`)
        return value
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${where} must not be empty`)
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        errors.push(`${where} is too long (max ${schema.maxLength} characters)`)
      }
      if (schema.enum && !schema.enum.includes(value)) errors.push(`${where} must be one of: ${schema.enum.join(', ')}`)
      return value
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${where} must be a number`)
        return value
      }
      if (schema.type === 'integer' && !Number.isInteger(value)) {
        errors.push(`${where} must be an integer`)
        return value
      }
      if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${where} must be >= ${schema.minimum}`)
      if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${where} must be <= ${schema.maximum}`)
      return value
    }
    case 'boolean': {
      if (typeof value !== 'boolean') errors.push(`${where} must be true or false`)
      return value
    }
    case 'array': {
      if (!Array.isArray(value)) {
        errors.push(`${where} must be an array`)
        return value
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push(`${where} needs at least ${schema.minItems} item(s)`)
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        errors.push(`${where} has ${value.length} items, at most ${schema.maxItems} allowed`)
        return value
      }
      return value.map((item, i) => check(schema.items, item, `${path}[${i}]`, errors))
    }
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${where} must be an object`)
        return value
      }
      const input = value as Record<string, unknown>
      // fromEntries creates own data properties (including a literal __proto__ key), not prototype assignments.
      const out: Record<string, unknown> = schema.additionalProperties === true ? Object.fromEntries(Object.entries(input)) : {}
      for (const key of schema.required ?? []) {
        if (input[key] === undefined || input[key] === null) errors.push(`${path ? `${path}.` : ''}${key} is required`)
      }
      for (const [key, sub] of Object.entries(schema.properties)) {
        const v = input[key]
        if (v === undefined || v === null) {
          delete out[key]
          continue
        }
        Object.defineProperty(out, key, { value: check(sub, v, path ? `${path}.${key}` : key, errors), enumerable: true, configurable: true, writable: true })
      }
      // Extra fields are ignored by default; a native JSON payload is only kept when additionalProperties:true is
      // stated explicitly.
      return out
    }
  }
}

/** Checks the arguments and returns them repaired and tidied up (extra fields removed). */
export function validate(schema: Schema, input: unknown): ValidationResult {
  const errors: string[] = []
  const value = check(schema, repair(schema, input ?? {}), '', errors)
  return errors.length > 0 ? { ok: false, errors: errors.slice(0, 8) } : { ok: true, value }
}
