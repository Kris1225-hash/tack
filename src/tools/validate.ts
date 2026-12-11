// tiny json-schema validator for tool inputs. with eager input streaming the api no
// longer validates tool input, and the sdk's tolerant parser can hand back a silently
// truncated object, so every call is checked here before it runs.
import type { JSONSchema } from '../types.ts'

function typeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function typeMatches(want: string, v: unknown): boolean {
  const got = typeOf(v)
  if (want === 'number') return got === 'number' || got === 'integer'
  return want === got
}

/** returns a list of problems; empty means valid. messages are written for the model */
export function validate(schema: JSONSchema, value: unknown, path = 'input'): string[] {
  const errs: string[] = []
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((t) => typeMatches(t, value))) {
      errs.push(`${path} should be ${types.join(' or ')}, got ${typeOf(value)}`)
      return errs
    }
  }
  if (schema.enum && !schema.enum.includes(value as never)) {
    errs.push(`${path} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}; got ${JSON.stringify(value)}`)
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path} must be >= ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path} must be <= ${schema.maximum}`)
  }
  if (typeof value === 'string' && schema.minLength !== undefined && value.length < schema.minLength) {
    errs.push(`${path} must not be empty`)
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${path} needs at least ${schema.minItems} item(s)`)
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${path} allows at most ${schema.maxItems} item(s)`)
    if (schema.items) value.forEach((item, i) => errs.push(...validate(schema.items!, item, `${path}[${i}]`)))
  }
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (!(key in obj) || obj[key] === undefined) errs.push(`${path}.${key} is required`)
    }
    const props = schema.properties ?? {}
    for (const [key, v] of Object.entries(obj)) {
      if (props[key]) errs.push(...validate(props[key], v, `${path}.${key}`))
      else if (schema.additionalProperties === false) {
        errs.push(`${path}.${key} is not a known parameter (known: ${Object.keys(props).join(', ') || 'none'})`)
      }
    }
  }
  return errs
}
