/**
 * The contract every scan reader follows.
 *
 * A reader looks at the walked files it understands and returns what they declare. It never
 * throws on bad input: a file it cannot use goes under `skipped` with a reason.
 */

import type { WalkedFile } from '../walk.js'
import type { ApiSpec, ScanConnection, ScanSignal, ScanUnit, SkippedPath } from '../types.js'

export interface ReaderSkipped extends SkippedPath {
    /** The line the parse failed on, for an `unparseable` file. */
    line?: number
    /** The error class or code, for a `reader_failed` file. */
    code?: string
}

export interface ReaderResult {
    units: ScanUnit[]
    connections: ScanConnection[]
    signals: ScanSignal[]
    envNames: string[]
    /** OpenAPI and Swagger files found, one record per file. */
    apiSpecs?: ApiSpec[]
    skipped: ReaderSkipped[]
}

export type ReadFile = (rel: string) => Promise<string | null>

export type Reader = (files: WalkedFile[], read: ReadFile) => Promise<ReaderResult>

export function emptyResult(): ReaderResult {
    return { units: [], connections: [], signals: [], envNames: [], skipped: [] }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An image reference without its tag or digest: `ghcr.io/acme/api:1.2` becomes `ghcr.io/acme/api`. */
export function imageName(image: unknown): string | null {
    if (typeof image !== 'string' || image.trim() === '') return null
    const noDigest = image.trim().split('@')[0] ?? ''
    const slash = noDigest.lastIndexOf('/')
    const colon = noDigest.indexOf(':', slash + 1)
    const name = colon === -1 ? noDigest : noDigest.slice(0, colon)
    return name === '' ? null : name
}

/** The text with every regular-expression metacharacter escaped. */
export function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A short code for a thrown value: its `code` when it has a string one, else its class name. */
export function errorCode(error: unknown): string {
    if (isRecord(error) || error instanceof Error) {
        const code = (error as { code?: unknown }).code
        if (typeof code === 'string' && code !== '') return code
        if (error instanceof Error) return error.name
    }
    return 'unknown'
}

/**
 * Whether any value a reader uses carries a template expression. A string holding `{{` counts;
 * so does a string holding a brace, or a non-string where text was expected, when the file
 * contains `{{` at all (the YAML parser turns an unquoted `{{ x }}` into a mapping).
 */
export function usesTemplate(values: unknown[], text: string): boolean {
    for (const value of values) {
        if (value === undefined || value === null) continue
        if (typeof value === 'string') {
            if (value.includes('{{') || (text.includes('{{') && /[{}]/.test(value))) return true
        } else if (typeof value === 'object' && text.includes('{{')) {
            return true
        }
    }
    return false
}

/** The 1-based line a `JSON.parse` failure points at, from its message; 1 when it names none. */
export function jsonErrorLine(error: unknown, text: string): number {
    const message = error instanceof Error ? error.message : ''
    const lineMatch = /line (\d+)/.exec(message)
    if (lineMatch) return Number(lineMatch[1])
    const posMatch = /position (\d+)/.exec(message)
    if (posMatch) return text.slice(0, Number(posMatch[1])).split('\n').length
    return 1
}
