/**
 * Reads Dockerfiles: one unit per directory that holds a `Dockerfile*`, keyed `dockerfile:<dir>`.
 * The final stage's `FROM`, `EXPOSE` and `CMD` lines are the evidence, with the first line that
 * holds the unit's name; a multi-stage file is one unit. When a directory holds several
 * Dockerfiles, the first by path is read.
 *
 * The unit is named after its directory, skipping build-layout directories (`src/main/docker`
 * names the module above it). No line states that name, so the unit is `observed`. Its `FROM`,
 * `EXPOSE` and `CMD` citations carry that folder name as their `match`.
 */

import path from 'node:path'

import { classifyImage } from '../rules/technologies.js'
import type { LineRef, ScanUnit } from '../types.js'
import { emptyResult, errorCode, imageName, wholeToken } from './reader.js'
import type { Reader } from './reader.js'

const SOURCE = 'dockerfile'

/** Directory names that say where a build keeps a file, not which deployable it builds. */
export const LAYOUT_DIRECTORIES: readonly string[] = ['src', 'main', 'resources', 'docker', 'build', 'target', 'dist']

/** The name of the deployable a Dockerfile in `dir` builds: the nearest directory not in `LAYOUT_DIRECTORIES`. */
export function dockerfileUnitName(dir: string): string {
    if (dir === '.') return 'root'
    const parts = dir.split('/')
    for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i] ?? ''
        if (!LAYOUT_DIRECTORIES.includes(part.toLowerCase())) return part
    }
    return parts[parts.length - 1] ?? dir
}
const INSTRUCTION = /^\s*(FROM|EXPOSE|CMD)\b\s*(.*)$/i

interface Instruction {
    word: string
    args: string
    start: number
    end: number
}

function isDockerfile(rel: string): boolean {
    return path.posix.basename(rel).startsWith('Dockerfile')
}

/** The instructions of interest, with a trailing-backslash continuation joined into one span. */
function instructions(lines: string[]): Instruction[] {
    const found: Instruction[] = []
    for (let i = 0; i < lines.length; i++) {
        const match = INSTRUCTION.exec(lines[i] ?? '')
        if (!match) continue
        let end = i
        let args = (match[2] ?? '').trim()
        while (args.endsWith('\\') && end + 1 < lines.length) {
            end++
            args = `${args.slice(0, -1).trim()} ${(lines[end] ?? '').trim()}`.trim()
        }
        found.push({ word: (match[1] ?? '').toUpperCase(), args, start: i + 1, end: end + 1 })
        i = end
    }
    return found
}

export const readDockerfiles: Reader = async (files, read) => {
    const result = emptyResult()
    const byDir = new Map<string, string>()
    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
        if (!isDockerfile(file.path)) continue
        const dir = path.posix.dirname(file.path)
        if (!byDir.has(dir)) byDir.set(dir, file.path)
    }

    for (const [dir, rel] of byDir) {
        try {
            const text = await read(rel)
            if (text === null) {
                result.skipped.push({ path: rel, reason: 'unreadable' })
                continue
            }
            const lines = text.split(/\r?\n/)
            const all = instructions(lines)
            const froms = all.filter((i) => i.word === 'FROM')
            if (froms.length === 0) {
                result.skipped.push({ path: rel, reason: 'unparseable', line: 1 })
                continue
            }
            const aliases = new Map<string, string | null>()
            let lastFrom = froms[0] as Instruction
            let base: string | null = null
            for (const from of froms) {
                const tokens = from.args.split(/\s+/).filter((t) => t !== '' && !t.startsWith('--'))
                const ref = tokens[0] ?? ''
                const alias = tokens[1]?.toLowerCase() === 'as' ? tokens[2] : undefined
                const known = aliases.get(ref.toLowerCase())
                base = known !== undefined ? known : ref.includes('$') ? null : ref
                lastFrom = from
                if (alias) aliases.set(alias.toLowerCase(), base)
            }
            const image = base ? classifyImage(base) : null
            const stage = all.filter((i) => i.start >= lastFrom.start && i.word !== 'FROM')
            const name = dockerfileUnitName(dir)
            // The folder that names the unit is the token these lines are checked against.
            const cite = (i: Instruction): LineRef =>
                dir === '.'
                    ? { path: rel, start_line: i.start, end_line: i.end }
                    : { path: rel, start_line: i.start, end_line: i.end, match: { token: name, in: 'path' } }
            const evidence = [cite(lastFrom), ...stage.map(cite)]
            const naming = wholeToken(name)
            const named = lines.findIndex((line) => naming.test(line))
            if (dir !== '.' && named !== -1 && !evidence.some((ref) => ref.start_line <= named + 1 && named + 1 <= ref.end_line)) {
                evidence.push({ path: rel, start_line: named + 1, end_line: named + 1 })
            }
            const key = `dockerfile:${dir}`
            const unit: ScanUnit = {
                key,
                canonical_key: key,
                identity: 'weak',
                kind: image?.kind ?? 'service',
                name,
                technology: image?.technology ?? imageName(base),
                state: 'observed',
                source: SOURCE,
                evidence,
            }
            result.units.push(unit)
        } catch (error) {
            result.skipped.push({ path: rel, reason: 'reader_failed', code: errorCode(error) })
        }
    }
    return result
}
