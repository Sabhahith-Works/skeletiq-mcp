import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import { inside, resolveRepoRoot } from '../lib/evidence.js'
import {
    ALWAYS_SKIPPED_DIRS,
    ENV_TEMPLATE_SUFFIXES,
    ENV_TEMPLATE_TAILS,
    MAX_SCAN_DEPTH,
    MAX_SCAN_FILE_BYTES,
    MAX_SCAN_FILES,
    SCAN_DEADLINE_MS,
    SECRET_FILE_PATTERNS,
    TEST_FIXTURE_DIRS,
    type SkipReason,
} from './limits.js'
import { createIgnore, createIgnoreTest } from './parsers.js'
import type { SkippedPath } from './types.js'

export interface WalkedFile {
    path: string
    size: number
}

export interface Skipped extends SkippedPath {
    reason: SkipReason
    code?: string
}

export interface WalkResult {
    files: WalkedFile[]
    skipped: Skipped[]
    truncated: boolean
    /** Which limit cut the walk short; null when it was not cut. */
    cause: 'file_cap' | 'deadline' | null
}

export interface WalkOptions {
    scopePath?: string
    now?: () => number
    /** Whether an oversized file counts as a read error (`too_large`) rather than `large_unread`. */
    isReadError?: (rel: string) => boolean
}

const IGNORE_FILES = ['.gitignore', '.skeletiq/import-ignore']
const SKIPPED_DIRS = new Set(ALWAYS_SKIPPED_DIRS)
const FIXTURE_DIRS = new Set(TEST_FIXTURE_DIRS)
const IMPORT_IGNORE_FILE = '.skeletiq/import-ignore'

const isSecretName = createIgnore([...SECRET_FILE_PATTERNS])

function matchesSecret(name: string): boolean {
    return isSecretName(name)
}

function templateBase(name: string): string | null {
    const lower = name.toLowerCase()
    for (const suffix of ENV_TEMPLATE_SUFFIXES) {
        if (lower.endsWith(suffix) && name.length > suffix.length) return name.slice(0, -suffix.length)
    }
    if (lower.startsWith('.env')) {
        for (const suffix of ENV_TEMPLATE_SUFFIXES) {
            for (const tail of ENV_TEMPLATE_TAILS) {
                const ending = `${suffix}.${tail.toLowerCase()}`
                if (lower.endsWith(ending) && name.length > ending.length) return name.slice(0, -ending.length)
            }
        }
    }
    return null
}

/** True for a secret-named file that is a template, such as `.env.example`. */
export function isEnvTemplate(rel: string): boolean {
    const name = path.posix.basename(rel.split(path.sep).join('/'))
    const base = templateBase(name)
    return base !== null && matchesSecret(base)
}

function isSecretFile(rel: string): boolean {
    const name = path.posix.basename(rel.split(path.sep).join('/'))
    return matchesSecret(name) && !isEnvTemplate(rel)
}

function codeOf(error: unknown): string {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return typeof code === 'string' ? code : 'UNKNOWN'
}

function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

interface IgnoreLayer {
    base: string
    ignores: (rel: string) => boolean
    /** Whether a `!` line in this directory's `.skeletiq/import-ignore` matches the path. */
    unignores: (rel: string) => boolean
}

/** The text without a leading U+FEFF character. */
export function stripLeadingBom(text: string): string {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR'])

/** The layer for one directory, or the error code of an ignore file that exists but could not be read. */
async function loadIgnoreLayer(
    realRoot: string,
    dirRel: string,
): Promise<{ layer: IgnoreLayer | null; failure: string | null }> {
    const patterns: string[] = []
    const importPatterns: string[] = []
    for (const file of IGNORE_FILES) {
        try {
            const target = path.join(realRoot, dirRel, file)
            if (file === IMPORT_IGNORE_FILE && (await lstat(path.dirname(target))).isSymbolicLink()) continue
            const info = await lstat(target)
            if (!info.isFile() || info.size > MAX_SCAN_FILE_BYTES) continue
            const lines = stripLeadingBom(await readFile(target, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })).split(/\r?\n/)
            patterns.push(...lines)
            if (file === IMPORT_IGNORE_FILE) importPatterns.push(...lines)
        } catch (error) {
            const code = codeOf(error)
            if (!ABSENT_CODES.has(code)) return { layer: null, failure: code }
        }
    }
    if (patterns.length === 0) return { layer: null, failure: null }
    const test = createIgnoreTest(importPatterns)
    const layer: IgnoreLayer = {
        base: dirRel,
        ignores: createIgnore(patterns),
        unignores: (rel) => test(rel).unignored,
    }
    return { layer, failure: null }
}

function isIgnored(layers: IgnoreLayer[], rel: string, isDir: boolean): boolean {
    for (const layer of layers) {
        const within = layer.base === '' ? rel : rel.slice(layer.base.length + 1)
        if (within === '') continue
        if (layer.ignores(isDir ? `${within}/` : within)) return true
    }
    return false
}

function isUnignored(layers: IgnoreLayer[], rel: string): boolean {
    for (const layer of layers) {
        const within = layer.base === '' ? rel : rel.slice(layer.base.length + 1)
        if (within !== '' && layer.unignores(`${within}/`)) return true
    }
    return false
}

export async function walkRepo(root: string, options: WalkOptions = {}): Promise<WalkResult> {
    const now = options.now ?? Date.now
    const isReadError = options.isReadError ?? (() => true)
    const started = now()
    const realRoot = await resolveRepoRoot(root)
    if (realRoot === null) throw new Error('repository not found')

    let startRel = ''
    if (options.scopePath !== undefined && options.scopePath !== '') {
        const lexical = path.resolve(realRoot, options.scopePath)
        if (!inside(realRoot, lexical)) throw new Error('scope_path is outside the repository')
        startRel = path.relative(realRoot, lexical).split(path.sep).join('/')
        let real: string
        try {
            real = await realpath(lexical)
        } catch (error) {
            throw new Error(`scope_path could not be read (${codeOf(error)})`)
        }
        if (!inside(realRoot, real)) throw new Error('scope_path is outside the repository')
    }

    const files: WalkedFile[] = []
    const skipped: Skipped[] = []
    let cause: WalkResult['cause'] = null
    const dropped = (reason: SkipReason, rel: string, code?: string) =>
        skipped.push(code === undefined ? { path: rel, reason } : { path: rel, reason, code })

    // Ignore files from the root down to the starting directory also apply.
    const baseLayers: IgnoreLayer[] = []
    const segments = startRel === '' ? [] : startRel.split('/')
    let baseFailed = false
    for (let i = 0; i <= segments.length; i++) {
        const dirRel = segments.slice(0, i).join('/')
        const { layer, failure } = await loadIgnoreLayer(realRoot, dirRel)
        if (failure !== null) {
            dropped('unreadable', dirRel, failure)
            baseFailed = true
            break
        }
        if (layer) baseLayers.push(layer)
    }

    const stack: { rel: string; depth: number; layers: IgnoreLayer[] }[] = baseFailed
        ? []
        : [{ rel: startRel, depth: 0, layers: baseLayers }]

    while (stack.length > 0) {
        if (now() - started > SCAN_DEADLINE_MS) {
            cause = 'deadline'
            for (const pending of stack) dropped('deadline', pending.rel)
            break
        }
        const dir = stack.pop()!
        let entries
        try {
            entries = await readdir(path.join(realRoot, dir.rel), { withFileTypes: true })
        } catch (error) {
            dropped('unreadable', dir.rel, codeOf(error))
            continue
        }
        entries.sort((a, b) => compare(a.name, b.name))

        let layers = dir.layers
        if (dir.rel !== startRel) {
            const { layer: own, failure } = await loadIgnoreLayer(realRoot, dir.rel)
            if (failure !== null) {
                dropped('unreadable', dir.rel, failure)
                continue
            }
            if (own) layers = [...layers, own]
        }

        for (const entry of entries) {
            const rel = dir.rel === '' ? entry.name : `${dir.rel}/${entry.name}`
            if (entry.isSymbolicLink()) {
                dropped('symlink', rel)
                continue
            }
            if (entry.isDirectory()) {
                if (SKIPPED_DIRS.has(entry.name) || isIgnored(layers, rel, true)) continue
                if (FIXTURE_DIRS.has(entry.name) && !isUnignored(layers, rel)) {
                    dropped('test_fixture', rel)
                    continue
                }
                if (dir.depth + 1 > MAX_SCAN_DEPTH) {
                    dropped('too_deep', rel)
                    continue
                }
                stack.push({ rel, depth: dir.depth + 1, layers })
                continue
            }
            if (!entry.isFile()) continue
            if (isSecretFile(rel)) {
                // Counted, never named.
                dropped('secret_file', '')
                continue
            }
            if (isIgnored(layers, rel, false)) continue
            if (files.length >= MAX_SCAN_FILES) {
                cause ??= 'file_cap'
                dropped('file_cap', rel)
                continue
            }
            try {
                const info = await lstat(path.join(realRoot, rel))
                if (info.isSymbolicLink()) dropped('symlink', rel)
                else if (!info.isFile()) continue
                else if (info.size > MAX_SCAN_FILE_BYTES) dropped(isReadError(rel) ? 'too_large' : 'large_unread', rel)
                else files.push({ path: rel, size: info.size })
            } catch (error) {
                dropped('unreadable', rel, codeOf(error))
            }
        }
    }

    files.sort((a, b) => compare(a.path, b.path))
    skipped.sort((a, b) => compare(a.path, b.path) || compare(a.reason, b.reason))
    return { files, skipped, truncated: cause !== null, cause }
}

/** The file's bytes, or null for a symlink, a non-regular file, a file over `maxBytes`, or a file swapped between the look and the open. */
export async function readFileNoFollow(file: string, maxBytes: number): Promise<Buffer | null> {
    try {
        const info = await lstat(file)
        if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return null
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
        let buffer: Buffer
        try {
            const opened = await handle.stat()
            if (opened.dev !== info.dev || opened.ino !== info.ino) return null
            buffer = await handle.readFile()
        } finally {
            await handle.close()
        }
        if (buffer.length > maxBytes) return null
        return buffer
    } catch {
        return null
    }
}

/** The file's text, or null when it is refused: secret-named, a symlink, outside the root, too large, or not UTF-8. */
export async function readRepoFile(root: string, rel: string): Promise<string | null> {
    try {
        const realRoot = await realpath(root)
        const lexical = path.resolve(realRoot, rel)
        if (lexical === realRoot || !inside(realRoot, lexical)) return null
        if (isSecretFile(path.relative(realRoot, lexical))) return null
        // A link in any parent directory makes the real path differ from the lexical one.
        if ((await realpath(lexical)) !== lexical) return null
        const buffer = await readFileNoFollow(lexical, MAX_SCAN_FILE_BYTES)
        if (buffer === null) return null
        // A parent folder swapped for a link during the read makes the real path differ again.
        if ((await realpath(lexical)) !== lexical) return null
        // The decoder's default drops a leading byte-order mark, so the text matches the same file without one.
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
        return null
    }
}
