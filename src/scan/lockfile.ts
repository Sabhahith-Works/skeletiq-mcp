/**
 * The scan lockfile: hashes of cited lines, kept in the user's repo.
 *
 * This is the only code under `src/` that writes a file, and it writes one path inside the repo
 * root. The file holds paths, line numbers and hashes, never a quote.
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { readLines } from './anchor.js'
import { MAX_SCAN_FILE_BYTES } from './limits.js'
import { isRecord } from './readers/reader.js'
import type { LineRef } from './types.js'
import { readFileNoFollow, stripLeadingBom } from './walk.js'

export const LOCKFILE_PATH = '.skeletiq/scan.lock.json'
export const LOCKFILE_VERSION = 1 as const

export interface LockEntry extends LineRef {
    sha256: string
}

/** How a signal was settled; kept as written by the caller. */
export interface Resolution {
    kind: 'connection' | 'dismissed' | 'open_question'
    reason?: string
    [field: string]: unknown
}

export interface Lockfile {
    version: typeof LOCKFILE_VERSION
    commit: string | null
    last_proposal_id: string | null
    project_id: string | null
    entries: Record<string, LockEntry[]>
    resolutions: Record<string, Resolution>
}

/** SHA-256 of cited lines, line endings already normalised to `\n`. */
export function hashLines(lines: string): string {
    return createHash('sha256').update(lines.replace(/\r\n|\r/g, '\n')).digest('hex')
}

function isEntry(value: unknown): value is LockEntry {
    return (
        isRecord(value) &&
        typeof value.path === 'string' &&
        Number.isInteger(value.start_line) &&
        Number.isInteger(value.end_line) &&
        typeof value.sha256 === 'string'
    )
}

/** The path of every entry in the lockfile; empty when there is none. */
export function citedPaths(lock: Lockfile | null): Set<string> {
    const paths = new Set<string>()
    if (lock === null) return paths
    for (const entries of Object.values(lock.entries)) {
        for (const entry of entries) paths.add(entry.path)
    }
    return paths
}

export async function readLockfile(root: string): Promise<{ lock: Lockfile | null; problem: string | null }> {
    const file = path.join(root, LOCKFILE_PATH)
    try {
        if ((await lstat(path.dirname(file))).isSymbolicLink()) {
            return { lock: null, problem: 'The lockfile folder .skeletiq is a symbolic link, so it was not read.' }
        }
        if ((await lstat(file)).isSymbolicLink()) {
            return { lock: null, problem: `The lockfile ${LOCKFILE_PATH} is a symbolic link, so it was not read.` }
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return { lock: null, problem: null }
        return { lock: null, problem: `${LOCKFILE_PATH} could not be read (${code ?? 'unknown error'}); it will be replaced on the next send` }
    }
    const buffer = await readFileNoFollow(file, MAX_SCAN_FILE_BYTES)
    if (buffer === null) return { lock: null, problem: `${LOCKFILE_PATH} could not be read (it must be a readable, regular file of at most ${MAX_SCAN_FILE_BYTES.toLocaleString('en-US')} bytes); it will be replaced on the next send` }
    const text = stripLeadingBom(buffer.toString('utf8'))
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        return { lock: null, problem: `${LOCKFILE_PATH} is not valid JSON; it will be replaced on the next send` }
    }
    if (!isRecord(parsed)) return { lock: null, problem: `${LOCKFILE_PATH} is not a lockfile; it will be replaced on the next send` }
    if (parsed.version !== LOCKFILE_VERSION) {
        return {
            lock: null,
            problem: `${LOCKFILE_PATH} has version ${String(parsed.version)}, which this connector does not know; it is left as is until the next send replaces it`,
        }
    }
    const { entries, resolutions } = parsed
    const good =
        isRecord(entries) &&
        Object.values(entries).every((list) => Array.isArray(list) && list.every(isEntry)) &&
        isRecord(resolutions) &&
        (parsed.commit === null || typeof parsed.commit === 'string') &&
        (parsed.last_proposal_id === null || typeof parsed.last_proposal_id === 'string') &&
        (parsed.project_id === null || typeof parsed.project_id === 'string')
    if (!good) return { lock: null, problem: `${LOCKFILE_PATH} has an unexpected shape; it will be replaced on the next send` }
    return { lock: parsed as unknown as Lockfile, problem: null }
}

function codeOf(error: unknown): string {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return typeof code === 'string' ? code : 'unknown'
}

/** Writes a temp file beside the lockfile, then renames it over it. Throws with the error code. */
export async function writeLockfile(root: string, lock: Lockfile): Promise<void> {
    const target = path.join(root, LOCKFILE_PATH)
    const dir = path.dirname(target)
    const temp = path.join(dir, `.scan.lock.${randomBytes(6).toString('hex')}.tmp`)
    try {
        await mkdir(dir, { recursive: true })
        if ((await lstat(dir)).isSymbolicLink()) throw Object.assign(new Error('link'), { code: 'ELOOP' })
        await writeFile(temp, JSON.stringify(lock, null, 2) + '\n', { flag: 'wx' })
        await rename(temp, target)
    } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined)
        throw new Error(`${LOCKFILE_PATH} could not be written (${codeOf(error)}); check that the repo folder is writable and that .skeletiq is a plain folder, then send again`)
    }
}

/** Keys of the entries whose cited lines no longer hash to the saved value, or cannot be read. */
export async function staleEntries(root: string, lock: Lockfile): Promise<string[]> {
    const stale: string[] = []
    for (const [itemKey, entries] of Object.entries(lock.entries)) {
        for (const entry of entries) {
            const lines = await readLines(root, entry)
            if (lines === null || hashLines(lines) !== entry.sha256) {
                stale.push(itemKey)
                break
            }
        }
    }
    return stale
}
