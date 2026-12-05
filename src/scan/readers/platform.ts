/**
 * Reads platform deploy files: `Procfile`, `Procfile.dev` and `fly.toml`.
 *
 * - Each `name: command` line of a `Procfile` is a `service` unit keyed `platform:<dir>:<name>`, with
 *   the line as its evidence. In a folder it is named `<folder>-<name>` (the folder alone for `web`).
 *   At the root it is named by the process name, and `web` by the repo name. The command is read as
 *   text and never run. A line with no colon is ignored. `Procfile.dev` is read the same way; a
 *   process in both files is one unit.
 * - A process that a compose file in the same folder also declares, under the same name, is that
 *   service: the line is added to the compose unit's evidence and makes no unit of its own.
 * - A `fly.toml` is one `service` unit keyed `platform:<dir>:fly`, named by its `app` key; when it
 *   has a `[processes]` table, one unit per entry instead, keyed `platform:<dir>:fly-<process>`. A
 *   `[mounts]` table makes nothing.
 *
 * `takes` names, per folder, the unit that takes the folder's Dockerfile and manifest units: the
 * `fly.toml` unit (the first process when there are several), else the `Procfile`'s `web` process,
 * else its first process. A folder with the root path is named by the repo name.
 */

import path from 'node:path'

import { composeKey } from '../keys.js'
import { ParseError, parseToml, parseYamlDocuments } from '../parsers.js'
import type { LineRef, ScanUnit } from '../types.js'
import type { WalkedFile } from '../walk.js'
import { composeServices, definesService, isComposeFile } from './compose.js'
import { emptyResult, errorCode, escapeRegExp, isRecord } from './reader.js'
import type { ReadFile, Reader, ReaderResult } from './reader.js'

const SOURCE = 'platform'
const PROCFILE_LINE = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(\S.*)$/

/** Whether a walked path is a `Procfile`, a `Procfile.dev` or a `fly.toml`. */
export const isPlatformFile = (rel: string) => /(^|\/)(Procfile(\.dev)?|fly\.toml)$/.test(rel)

function folderName(dir: string, repoName: string): string {
    return dir === '.' ? repoName : path.posix.basename(dir)
}

function unit(key: string, name: string, identity: ScanUnit['identity'], evidence: LineRef): ScanUnit {
    return {
        key,
        canonical_key: key,
        identity,
        kind: 'service',
        name,
        technology: null,
        state: 'declared',
        source: SOURCE,
        evidence: [evidence],
    }
}

/** The 1-based line of the first line matching `pattern`, or 1 when none does. */
function lineMatching(lines: string[], pattern: RegExp, from = 0): number {
    for (let i = from; i < lines.length; i++) if (pattern.test(lines[i] ?? '')) return i + 1
    return 1
}

/** The services the compose files of each folder in `dirs` define, by folder. */
async function composeNames(files: WalkedFile[], dirs: ReadonlySet<string>, read: ReadFile): Promise<Map<string, Set<string>>> {
    const names = new Map<string, Set<string>>()
    for (const file of files) {
        const dir = path.posix.dirname(file.path)
        if (!dirs.has(dir) || !isComposeFile(file.path)) continue
        const text = await read(file.path)
        if (text === null) continue
        try {
            for (const doc of parseYamlDocuments(text)) {
                for (const [name, body] of Object.entries(composeServices(doc.value)?.services ?? {})) {
                    if (definesService(body)) names.set(dir, (names.get(dir) ?? new Set()).add(name))
                }
            }
        } catch (error) {
            // The compose reader reports the file.
            if (!(error instanceof ParseError)) throw error
        }
    }
    return names
}

function readProcfile(result: ReaderResult, takes: Record<string, string[]>, rel: string, text: string, repoName: string, deployed: ReadonlySet<string>): void {
    const dir = path.posix.dirname(rel)
    const folder = folderName(dir, repoName)
    const seen = new Set<string>()
    let first: string | null = null
    let web: string | null = null
    text.split(/\r?\n/).forEach((raw, index) => {
        if (/^\s*#/.test(raw)) return
        const found = PROCFILE_LINE.exec(raw)
        const process = found?.[1]
        if (process === undefined || seen.has(process)) return
        seen.add(process)
        const line: LineRef = { path: rel, start_line: index + 1, end_line: index + 1 }
        if (deployed.has(process)) {
            result.units.push(unit(composeKey(dir, process), process, 'weak', line))
            return
        }
        const key = `platform:${dir}:${process}`
        const name = process === 'web' ? folder : dir === '.' ? process : `${folder}-${process}`
        const at: LineRef = name === process ? line : { ...line, match: { token: process, in: 'lines' } }
        result.units.push(unit(key, name, 'weak', at))
        first ??= key
        if (process === 'web') web = key
    })
    const taker = web ?? first
    if (taker !== null) takes[taker] = [...(takes[taker] ?? []), dir]
}

function readFly(result: ReaderResult, takes: Record<string, string[]>, rel: string, text: string, repoName: string): void {
    const parsed = parseToml(text)
    if (!isRecord(parsed)) return
    const dir = path.posix.dirname(rel)
    const lines = text.split(/\r?\n/)
    const app = typeof parsed.app === 'string' && parsed.app.trim() !== '' ? parsed.app.trim() : null
    const appName = app ?? folderName(dir, repoName)
    const appLine = app === null ? 1 : lineMatching(lines, /^\s*app\s*=/)
    const processes = isRecord(parsed.processes) ? Object.keys(parsed.processes) : []
    if (processes.length === 0) {
        const key = `platform:${dir}:fly`
        const at: LineRef = { path: rel, start_line: appLine, end_line: appLine }
        result.units.push(unit(key, appName, app === null ? 'weak' : 'strong', at))
        takes[key] = [...(takes[key] ?? []), dir]
        return
    }
    const start = lineMatching(lines, /^\s*\[processes\]/) - 1
    processes.forEach((process, index) => {
        const key = `platform:${dir}:fly-${process}`
        const line = lineMatching(lines, new RegExp(`^\\s*["']?${escapeRegExp(process)}["']?\\s*=`), start)
        const at: LineRef = { path: rel, start_line: line, end_line: line, match: { token: process, in: 'lines' } }
        result.units.push(unit(key, `${appName}-${process}`, app === null ? 'weak' : 'strong', at))
        if (index === 0) takes[key] = [...(takes[key] ?? []), dir]
    })
}

export const readPlatformFiles: Reader = async (files, read, context) => {
    const repoName = context?.repoName ?? 'root'
    const result: ReaderResult = emptyResult()
    const takes: Record<string, string[]> = {}
    const found = files.filter((f) => isPlatformFile(f.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const procfileDirs = new Set(found.filter((f) => path.posix.basename(f.path) !== 'fly.toml').map((f) => path.posix.dirname(f.path)))
    const deployed = await composeNames(files, procfileDirs, read)
    for (const file of found) {
        const text = await read(file.path)
        if (text === null) {
            result.skipped.push({ path: file.path, reason: 'unreadable' })
            continue
        }
        // A folder holding both files is taken by the `fly.toml` unit alone.
        const own: Record<string, string[]> = {}
        const before = result.units.length
        try {
            if (path.posix.basename(file.path) !== 'fly.toml') {
                readProcfile(result, own, file.path, text, repoName, deployed.get(path.posix.dirname(file.path)) ?? new Set())
            } else readFly(result, own, file.path, text, repoName)
        } catch (error) {
            result.units.length = before
            if (error instanceof ParseError) {
                result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                continue
            }
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            continue
        }
        const isFly = path.posix.basename(file.path) === 'fly.toml'
        for (const [key, dirs] of Object.entries(own)) {
            for (const dir of dirs) {
                const clash = Object.entries(takes).find(([k, d]) => k !== key && d.includes(dir))
                if (clash === undefined) takes[key] = [...(takes[key] ?? []), dir]
                else if (isFly) {
                    takes[clash[0]] = clash[1].filter((d) => d !== dir)
                    takes[key] = [...(takes[key] ?? []), dir]
                }
            }
        }
    }
    if (Object.keys(takes).length > 0) result.takes = takes
    return result
}
