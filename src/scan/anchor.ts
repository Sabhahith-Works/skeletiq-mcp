/**
 * Checking, on this machine, that a cited span of lines holds the name a claim depends on.
 *
 * The lines and the name stay in this process: only the path, the outcome and the line numbers go
 * into the evidence a proposal carries.
 */

import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

import { inside } from '../lib/evidence.js'
import { MAX_SCAN_FILE_BYTES } from './limits.js'
import { wholeToken } from './readers/reader.js'
import type { LineRef } from './types.js'
import { readRepoFile } from './walk.js'

export const MAX_CITED_LINES = 200
const MAX_REASON = 200
const MAX_CITED_PATH = 512

export interface CitationResult {
    path: string
    start_line: number
    end_line: number
    status: 'verified' | 'failed'
    reason?: string
}

export interface AnchorInput {
    sourceRefs: LineRef[]
    sourceName: string
    targetRefs: LineRef[]
    targetName: string
}

export interface AnchorResult {
    state: 'anchored' | 'proposed'
    /** Whether a line cited for that side holds its name. */
    sourceHolds: boolean
    targetHolds: boolean
    evidence: CitationResult[]
}

/** Why a span cannot be read as asked, or null when its numbers are acceptable. */
function rangeProblem(ref: LineRef): string | null {
    if (!Number.isInteger(ref.start_line) || !Number.isInteger(ref.end_line)) return 'line numbers must be whole numbers'
    if (ref.start_line < 1 || ref.end_line < ref.start_line) return 'line range is not valid (1-based, start at or before end)'
    if (ref.end_line - ref.start_line + 1 > MAX_CITED_LINES) {
        return `line range too wide (over ${MAX_CITED_LINES} lines): cite the lines that hold the name`
    }
    return null
}

/** Lines `start_line` to `end_line` (1-based, inclusive) joined with `\n`, or null when they cannot be read. */
export async function readLines(root: string, ref: LineRef): Promise<string | null> {
    if (rangeProblem(ref) !== null) return null
    const text = await readRepoFile(root, ref.path)
    if (text === null) return null
    const lines = text.split(/\r\n|\r|\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (ref.end_line > lines.length) return null
    return lines.slice(ref.start_line - 1, ref.end_line).join('\n')
}

async function whyUnreadable(root: string, ref: LineRef): Promise<string> {
    try {
        const realRoot = await realpath(root)
        const lexical = path.resolve(realRoot, ref.path)
        if (lexical === realRoot || !inside(realRoot, lexical)) return 'outside the repository'
        let size: number
        try {
            size = (await lstat(lexical)).size
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'file not found'
            throw error
        }
        if (size > MAX_SCAN_FILE_BYTES) return `file too large (over ${MAX_SCAN_FILE_BYTES} bytes)`
        const text = await readRepoFile(root, ref.path)
        if (text === null) return 'file is secret-named, a link, or not readable text'
        return 'cited lines are past the end of the file'
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        return typeof code === 'string' ? `file could not be read (${code})` : 'file could not be read'
    }
}

function cited(ref: LineRef): Pick<CitationResult, 'path' | 'start_line' | 'end_line'> {
    return { path: ref.path.slice(0, MAX_CITED_PATH), start_line: ref.start_line, end_line: ref.end_line }
}

function failedCitation(ref: LineRef, reason: string): CitationResult {
    return { ...cited(ref), status: 'failed', reason: reason.slice(0, MAX_REASON) }
}

/** Checks only that the cited lines can be read: `verified` when they can, otherwise `failed` with the reason. */
export async function checkReadable(root: string, ref: LineRef): Promise<CitationResult> {
    const problem = rangeProblem(ref)
    if (problem !== null) return failedCitation(ref, problem)
    if ((await readLines(root, ref)) === null) return failedCitation(ref, await whyUnreadable(root, ref))
    return { ...cited(ref), status: 'verified' }
}

/**
 * Checks a citation against the token the scan matched (`ref.match`), or against `name` when the
 * citation has no `match`. A token or name `in: 'lines'` must appear in the cited lines as a whole
 * token, ignoring case; a token `in: 'path'` must be a folder name in the cited file's path,
 * ignoring case, and the cited lines must still be readable. Anything else is `failed`.
 */
export async function checkCitation(root: string, ref: LineRef, name: string): Promise<CitationResult> {
    const base = cited(ref)
    const failed = (reason: string): CitationResult => failedCitation(ref, reason)

    const problem = rangeProblem(ref)
    if (problem !== null) return failed(problem)
    const match = ref.match
    const trimmed = (match === undefined ? name : match.token).trim()
    if (trimmed === '') return failed(match === undefined ? 'nothing to look for: the name is empty' : 'nothing to look for: the token is empty')

    const lines = await readLines(root, ref)
    if (lines === null) return failed(await whyUnreadable(root, ref))

    if (match?.in === 'path') {
        const folders = path.posix.dirname(ref.path).split('/')
        if (!folders.some((folder) => folder.toLowerCase() === trimmed.toLowerCase())) return failed('folder not in the cited path')
        return { ...base, status: 'verified' }
    }
    const pattern = wholeToken(trimmed)
    if (!pattern.test(lines)) return failed(match === undefined ? 'name not found in the cited lines' : 'token not found in the cited lines')
    return { ...base, status: 'verified' }
}

/** `anchored` when the name holds in cited lines at both ends; otherwise `proposed`. */
export async function checkAnchor(root: string, input: AnchorInput): Promise<AnchorResult> {
    const side = (refs: LineRef[], name: string): Promise<CitationResult[]> =>
        Promise.all(refs.map((ref) => checkCitation(root, ref, name)))
    const [source, target] = await Promise.all([
        side(input.sourceRefs, input.sourceName),
        side(input.targetRefs, input.targetName),
    ])
    const holds = (results: CitationResult[]): boolean => results.some((r) => r.status === 'verified')
    const sourceHolds = holds(source)
    const targetHolds = holds(target)
    return { state: sourceHolds && targetHolds ? 'anchored' : 'proposed', sourceHolds, targetHolds, evidence: [...source, ...target] }
}
