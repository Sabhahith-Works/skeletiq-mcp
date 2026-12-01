/**
 * The connector's import request, checked against the API's written statement of what it accepts.
 *
 * `src/scan/types.ts` states the body `propose_import` sends as strict zod objects, one per API
 * request model, with the API's caps. The API generates `tests/contract/import-request-contract.json`
 * from its pydantic models: each field's `required`, `nullable`, `kind`, `item`, `enum`, `limits`
 * and `item_limits`, and a `constants` block. This file compares the two, so a change on either side
 * turns this suite red.
 *
 * Unlike the response contract (`wire-contract.test.ts`), this one is two-directional: the
 * connector's objects are strict, so a field the API adds that the connector does not name, and a
 * field the connector names that the API does not accept, are both mismatches.
 *
 * Every expected value is read from the contract file; none is typed into this test.
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import * as z from 'zod/v4'

import * as scan from '../src/scan/types.js'

const { REQUEST_SCHEMAS } = scan

// ─── The contract ────────────────────────────────────────────────────

type Limits = Partial<Record<'min_length' | 'max_length' | 'ge' | 'le' | 'pattern', number | string>>

interface RequestField {
    required: boolean
    nullable: boolean
    kind: 'scalar' | 'list' | 'map' | 'object' | 'union' | 'any'
    item: string | null
    enum: (string | number | boolean)[] | null
    limits: Limits
    item_limits: Limits
}

interface RequestContract {
    contract_version: number
    constants: Record<string, number>
    requests: Record<string, Record<string, RequestField>>
}

const CONTRACT_URL = new URL('./contract/import-request-contract.json', import.meta.url)

/** Reads the contract; a missing file is an error, never a skip. */
function loadRequestContract(url: URL): RequestContract {
    const path = fileURLToPath(url)
    if (!existsSync(path)) {
        throw new Error(`import-request-contract.json not found at ${path}: regenerate it with the API's generator`)
    }
    return JSON.parse(readFileSync(path, 'utf8')) as RequestContract
}

/**
 * Constants the API states that the connector does not export, each with the reason. The contract's
 * constant names minus the connector's exported ones must be exactly these.
 */
const CONSTANTS_NOT_MIRRORED: Record<string, string> = {
    MAX_IMPORT_DECISIONS: 'Caps the decisions a person makes on the review page; the connector sends no decisions.',
}

/** The connector's exported constants, read from the module by their API-style names. */
function exportedConstants(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [name, value] of Object.entries(scan)) {
        if ((name === 'IMPORT_SCHEMA_VERSION' || name.startsWith('MAX_IMPORT_')) && typeof value === 'number') {
            out[name] = value
        }
    }
    return out
}

// ─── Reading zod ─────────────────────────────────────────────────────

interface ZodDefLike {
    type: string
    innerType?: z.ZodType
    checks?: { _zod: { def: Record<string, unknown> } }[]
    entries?: Record<string, string | number>
    values?: (string | number | boolean)[]
    element?: z.ZodType
    valueType?: z.ZodType
}

const defOf = (schema: z.ZodType): ZodDefLike => schema._zod.def as unknown as ZodDefLike

/** Strips `optional` and `nullable` wrappers; says whether one of them was `nullable`. */
function unwrap(schema: z.ZodType): { inner: z.ZodType; nullable: boolean } {
    let current = schema
    let nullable = false
    for (;;) {
        const def = defOf(current)
        if ((def.type === 'optional' || def.type === 'nullable') && def.innerType) {
            nullable ||= def.type === 'nullable'
            current = def.innerType
            continue
        }
        return { inner: current, nullable }
    }
}

/** The five cap kinds the contract has keys for, read from a schema's checks. Others are ignored. */
function capsOf(schema: z.ZodType): Limits {
    const caps: Limits = {}
    for (const check of defOf(schema).checks ?? []) {
        const def = check._zod.def
        if (def.check === 'min_length') caps.min_length = def.minimum as number
        else if (def.check === 'max_length') caps.max_length = def.maximum as number
        else if (def.check === 'greater_than' && def.inclusive === true) caps.ge = def.value as number
        else if (def.check === 'less_than' && def.inclusive === true) caps.le = def.value as number
        else if (def.check === 'string_format' && def.format === 'regex') caps.pattern = (def.pattern as RegExp).source
    }
    return caps
}

/** An enum's or a literal's values; null for anything else. */
function enumOf(schema: z.ZodType): (string | number | boolean)[] | null {
    const def = defOf(schema)
    if (def.type === 'enum' && def.entries) return Object.values(def.entries)
    if (def.type === 'literal' && def.values) return [...def.values]
    return null
}

const show = (value: unknown): string => JSON.stringify(value)

function compareCaps(where: string, contract: Limits, zod: Limits, out: string[]): void {
    const names = new Set([...Object.keys(contract), ...Object.keys(zod)] as (keyof Limits)[])
    for (const name of [...names].sort()) {
        if (contract[name] !== zod[name]) {
            out.push(`${where} ${name}: API ${show(contract[name] ?? null)}, connector ${show(zod[name] ?? null)}`)
        }
    }
}

/** A map's size cap has no zod check to read, so it is probed by parsing records at the edge. */
function probeMapSize(where: string, limits: Limits, schema: z.ZodType, out: string[]): void {
    const record = (size: number) => Object.fromEntries(Array.from({ length: size }, (_, i) => [`k${i}`, 0]))
    for (const [name, value] of Object.entries(limits)) {
        if (name === 'max_length' && typeof value === 'number') {
            if (!schema.safeParse(record(value)).success) {
                out.push(`${where} max_length: API ${value}, connector rejects ${value} keys`)
            }
            if (schema.safeParse(record(value + 1)).success) {
                out.push(`${where} max_length: API ${value}, connector accepts ${value + 1} keys`)
            }
        } else if (name === 'min_length' && typeof value === 'number') {
            if (!schema.safeParse(record(value)).success) {
                out.push(`${where} min_length: API ${value}, connector rejects ${value} keys`)
            }
            if (value > 0 && schema.safeParse(record(value - 1)).success) {
                out.push(`${where} min_length: API ${value}, connector accepts ${value - 1} keys`)
            }
        } else {
            out.push(`${where} ${name}: API ${show(value)} on a map, which this comparison cannot check`)
        }
    }
}

/** The zod type a contract `kind` must be; kinds not listed here are not checked. */
const ZOD_TYPE_OF_KIND: Partial<Record<RequestField['kind'], string>> = { list: 'array', map: 'record', object: 'object' }

const sameSet = (a: unknown[], b: unknown[]): boolean => a.length === b.length && a.every((v) => b.includes(v))

function compareField(
    model: string,
    name: string,
    field: RequestField,
    schema: z.ZodType,
    schemas: Record<string, z.ZodObject>,
    out: string[],
): void {
    const where = `${model}.${name}`
    const { inner, nullable } = unwrap(schema)
    const type = defOf(inner).type

    if (field.required && schema._zod.optin === 'optional') {
        out.push(`${where}: API required true, connector optional`)
    }
    if (nullable && !field.nullable) {
        out.push(`${where}: API nullable false, connector nullable`)
    }

    const zodEnum = enumOf(inner)
    if (field.enum === null || zodEnum === null) {
        if (field.enum !== zodEnum) out.push(`${where} enum: API ${show(field.enum)}, connector ${show(zodEnum)}`)
    } else if (name === 'schema_version') {
        // D58: the connector may send fewer schema versions than the API accepts, never one it does not.
        const apiEnum = field.enum
        if (zodEnum.length === 0 || !zodEnum.every((v) => apiEnum.includes(v))) {
            out.push(`${where} enum: API ${show(apiEnum)}, connector ${show(zodEnum)} is not a subset`)
        }
    } else if (!sameSet(field.enum, zodEnum)) {
        out.push(`${where} enum: API ${show(field.enum)}, connector ${show(zodEnum)}`)
    }

    const expectedType = ZOD_TYPE_OF_KIND[field.kind]
    if (expectedType !== undefined && type !== expectedType) {
        out.push(`${where} kind: API ${field.kind}, connector ${type}`)
    }

    if (field.kind === 'map') {
        probeMapSize(where, field.limits, schema, out)
    } else {
        compareCaps(where, field.limits, capsOf(inner), out)
    }

    const def = defOf(inner)
    const item = def.element ?? def.valueType
    compareCaps(`${where} item`, field.item_limits, item ? capsOf(unwrap(item).inner) : {}, out)

    if (field.item !== null) {
        const nested = field.kind === 'object' ? inner : item
        const expected = schemas[field.item]
        if (expected === undefined) {
            out.push(`${where} item: API ${field.item}, connector has no schema of that name`)
        } else if (nested === undefined || unwrap(nested).inner !== expected) {
            out.push(`${where} item: API ${field.item}, connector uses a different schema`)
        }
    }
}

/**
 * Every mismatch between the API's request contract and the connector's request schemas and
 * constants, one message each, naming the model and the field (or the constant) and both values.
 */
function compareRequestContract(
    contract: RequestContract,
    schemas: Record<string, z.ZodObject>,
    constants: Record<string, number>,
): string[] {
    const out: string[] = []

    for (const model of Object.keys(contract.requests).sort()) {
        if (!(model in schemas)) out.push(`${model}: in the API's contract, no connector schema`)
    }
    for (const model of Object.keys(schemas).sort()) {
        const fields = contract.requests[model]
        const schema = schemas[model]
        if (fields === undefined || schema === undefined) {
            out.push(`${model}: connector schema, not in the API's contract`)
            continue
        }
        const shape = schema.shape as Record<string, z.ZodType>
        for (const name of Object.keys(fields).sort()) {
            if (!(name in shape)) out.push(`${model}.${name}: in the API's contract, not in the connector's schema`)
        }
        for (const name of Object.keys(shape).sort()) {
            const field = fields[name]
            const fieldSchema = shape[name]
            if (field === undefined || fieldSchema === undefined) {
                out.push(`${model}.${name}: in the connector's schema, not in the API's contract`)
                continue
            }
            compareField(model, name, field, fieldSchema, schemas, out)
        }
    }

    for (const name of Object.keys(constants).sort()) {
        if (!(name in contract.constants)) {
            out.push(`${name}: connector ${constants[name]}, not in the API's contract`)
        } else if (contract.constants[name] !== constants[name]) {
            out.push(`${name}: API ${contract.constants[name]}, connector ${constants[name]}`)
        }
    }
    const notMirrored = Object.keys(contract.constants)
        .filter((name) => !(name in constants))
        .sort()
    const allowed = Object.keys(CONSTANTS_NOT_MIRRORED).sort()
    if (show(notMirrored) !== show(allowed)) {
        out.push(`constants not mirrored: API leaves ${show(notMirrored)}, connector allows ${show(allowed)}`)
    }

    return out
}

// ─── Tests ───────────────────────────────────────────────────────────

const contract = loadRequestContract(CONTRACT_URL)

/** A deep copy of the committed contract, changed by `edit`. */
function mutated(edit: (copy: RequestContract) => void): RequestContract {
    const copy = structuredClone(contract)
    edit(copy)
    return copy
}

const fieldOf = (c: RequestContract, model: string, name: string): RequestField => {
    const field = c.requests[model]?.[name]
    if (field === undefined) throw new Error(`no ${model}.${name} in the contract`)
    return field
}

describe('the import request contract', () => {
    it('is read from the committed file, and a missing file says how to regenerate it', () => {
        expect(contract.contract_version).toBe(1)
        expect(() => loadRequestContract(new URL('./contract/no-such-file.json', import.meta.url))).toThrow(
            /import-request-contract\.json not found at .*no-such-file\.json: regenerate it with the API's generator/,
        )
    })

    it('matches the connector field for field, cap for cap and constant for constant', () => {
        expect(compareRequestContract(contract, REQUEST_SCHEMAS, exportedConstants())).toEqual([])
    })

    it('compares all eleven exported constants', () => {
        expect(Object.keys(exportedConstants()).sort()).toEqual([
            'IMPORT_SCHEMA_VERSION',
            'MAX_IMPORT_COMPONENTS',
            'MAX_IMPORT_CONNECTIONS',
            'MAX_IMPORT_ENV_NAMES',
            'MAX_IMPORT_EVIDENCE',
            'MAX_IMPORT_PAYLOAD_BYTES',
            'MAX_IMPORT_QUESTIONS',
            'MAX_IMPORT_SKIP_REASONS',
            'MAX_IMPORT_UNITS',
            'MAX_IMPORT_UNIT_CONNECTIONS',
            'MAX_IMPORT_UNIT_KEYS_PER_COMPONENT',
        ])
    })

    it('holds skipped_counts to the API map cap, checked by parsing', () => {
        const cap = fieldOf(contract, 'ImportProposalRequest', 'skipped_counts').limits.max_length
        expect(cap).toBe(contract.constants.MAX_IMPORT_SKIP_REASONS)
        const schema = REQUEST_SCHEMAS.ImportProposalRequest?.shape.skipped_counts as z.ZodType
        const record = (size: number) => Object.fromEntries(Array.from({ length: size }, (_, i) => [`reason_${i}`, 1]))
        expect(schema.safeParse(record(cap as number)).success).toBe(true)
        expect(schema.safeParse(record((cap as number) + 1)).success).toBe(false)
    })

    it('has no signals and no skipped paths in the request', () => {
        const shape = REQUEST_SCHEMAS.ImportProposalRequest?.shape ?? {}
        expect(Object.keys(shape)).not.toContain('signals')
        expect(Object.keys(shape)).not.toContain('skipped')
        expect(Object.keys(shape)).toEqual(expect.arrayContaining(['coverage', 'skipped_counts']))
    })
})

describe('the comparison names what drifted', () => {
    const compare = (c: RequestContract) => compareRequestContract(c, REQUEST_SCHEMAS, exportedConstants())

    it('names an enum value the API dropped', () => {
        const c = mutated((copy) => {
            const field = fieldOf(copy, 'ScanUnit', 'state')
            field.enum = (field.enum ?? []).filter((v) => v !== 'observed')
        })
        expect(compare(c)).toEqual(['ScanUnit.state enum: API ["declared"], connector ["declared","observed"]'])
    })

    it('names a changed cap', () => {
        const c = mutated((copy) => {
            fieldOf(copy, 'ImportProposalRequest', 'components').limits.max_length = 199
        })
        expect(compare(c)).toEqual(['ImportProposalRequest.components max_length: API 199, connector 200'])
    })

    it('names a map cap the connector exceeds, found by parsing', () => {
        const c = mutated((copy) => {
            fieldOf(copy, 'ImportProposalRequest', 'skipped_counts').limits.max_length = 99
        })
        expect(compare(c)).toEqual(['ImportProposalRequest.skipped_counts max_length: API 99, connector accepts 100 keys'])
    })

    it('names a map cap the connector falls short of, found by parsing', () => {
        const c = mutated((copy) => {
            fieldOf(copy, 'ImportProposalRequest', 'skipped_counts').limits.max_length = 101
        })
        expect(compare(c)).toEqual(['ImportProposalRequest.skipped_counts max_length: API 101, connector rejects 101 keys'])
    })

    it('names a changed constant', () => {
        const c = mutated((copy) => {
            copy.constants.MAX_IMPORT_EVIDENCE = 6
        })
        expect(compare(c)).toEqual(['MAX_IMPORT_EVIDENCE: API 6, connector 5'])
    })

    it('names a field the API no longer has', () => {
        const c = mutated((copy) => {
            delete copy.requests.ProposedComponent?.description
        })
        expect(compare(c)).toEqual([
            "ProposedComponent.description: in the connector's schema, not in the API's contract",
        ])
    })

    const pair = (overrides: Partial<Record<'a' | 'b', Partial<RequestField>>>): RequestContract => {
        const base: RequestField = {
            required: false,
            nullable: false,
            kind: 'scalar',
            item: null,
            enum: null,
            limits: {},
            item_limits: {},
        }
        return {
            contract_version: 1,
            constants: {},
            requests: { Pair: { a: { ...base, ...overrides.a }, b: { ...base, ...overrides.b } } },
        }
    }

    it('names a required field the connector makes optional', () => {
        const schemas = { Pair: z.strictObject({ a: z.string(), b: z.string().optional() }) }
        expect(compareRequestContract(pair({ a: { required: true } }), schemas, {}).filter((m) => m.startsWith('Pair'))).toEqual([])
        expect(
            compareRequestContract(pair({ a: { required: true }, b: { required: true } }), schemas, {}).filter((m) =>
                m.startsWith('Pair'),
            ),
        ).toEqual(['Pair.b: API required true, connector optional'])
    })

    it('names a field the connector lets be null where the API does not', () => {
        const schemas = { Pair: z.strictObject({ a: z.string().nullable(), b: z.string().nullable().optional() }) }
        expect(compareRequestContract(pair({ a: { nullable: true }, b: { nullable: true } }), schemas, {}).filter((m) => m.startsWith('Pair'))).toEqual([])
        expect(compareRequestContract(pair({ a: { nullable: true } }), schemas, {}).filter((m) => m.startsWith('Pair'))).toEqual([
            'Pair.b: API nullable false, connector nullable',
        ])
    })
})
