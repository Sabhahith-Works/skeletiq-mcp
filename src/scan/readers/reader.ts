/**
 * The contract every scan reader follows.
 *
 * A reader looks at the walked files it understands and returns what they declare. It never
 * throws on bad input: a file it cannot use goes under `skipped` with a reason.
 */

import type { ParsedYaml } from '../parsers.js'
import type { WalkedFile } from '../walk.js'
import type { ApiSpec, LineRef, ScanConnection, ScanSignal, ScanUnit, SkippedPath } from '../types.js'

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
    /** Unit key to the folders whose Dockerfile and manifest units that unit takes. */
    takes?: Record<string, string[]>
    /** Folders whose chart templates the reader stands in for: a templated file under one is not counted as unrendered. */
    renderedBy?: string[]
    skipped: ReaderSkipped[]
}

/**
 * The prefix of a connection target that names a unit by its name, not its key: `name:<host>`.
 * The scan resolves it to the unit with that name after merging, and drops the connection when
 * no unit has it.
 */
export const NAMED_TARGET_PREFIX = 'name:'

export type ReadFile = (rel: string) => Promise<string | null>

/** What a reader may know about the scan beyond the files: the name of the repo. */
export interface ReaderContext {
    repoName: string
}

export type Reader = (files: WalkedFile[], read: ReadFile, context?: ReaderContext) => Promise<ReaderResult>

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

const KEY_SCAN_LINES = 5

/** The span of the block at `keyPath`, widened upward to the line holding its key (the last entry of `keyPath`). */
export function keyedLines(rel: string, doc: ParsedYaml, keyPath: string[], textLines: string[]): LineRef | null {
    const span = doc.linesOf(keyPath)
    if (!span) return null
    const name = keyPath[keyPath.length - 1] ?? ''
    let start = span.start_line
    const keyLine = new RegExp(`^\\s*["']?${escapeRegExp(name)}["']?\\s*:`)
    if (!keyLine.test(textLines[start - 1] ?? '')) {
        for (let line = start - 1; line >= 1 && line >= start - KEY_SCAN_LINES; line--) {
            if (keyLine.test(textLines[line - 1] ?? '')) {
                start = line
                break
            }
        }
    }
    return { path: rel, start_line: start, end_line: Math.max(start, span.end_line) }
}

/** A case-insensitive pattern that matches `text` as a whole token: not preceded or followed by a word character or `$`. */
export function wholeToken(text: string): RegExp {
    return new RegExp(`(?<![\\w$])${escapeRegExp(text)}(?![\\w$])`, 'i')
}

/** The depth of a repo-relative folder: 0 for `.`, else its number of path segments. */
export function depth(dir: string): number {
    return dir === '.' ? 0 : dir.split('/').length
}

/** Whether the repo-relative folder `dir` is `rel` or holds it. */
export function holds(dir: string, rel: string): boolean {
    return dir === '.' || rel === dir || rel.startsWith(`${dir}/`)
}

/** The deepest of `dirs` that holds `rel` (the first listed among equally deep ones), or null when none does. */
export function deepestHolder(dirs: string[], rel: string): string | null {
    let best: string | null = null
    for (const dir of dirs) {
        if (holds(dir, rel) && (best === null || depth(dir) > depth(best))) best = dir
    }
    return best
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
