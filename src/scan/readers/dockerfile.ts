/**
 * Reads Dockerfiles: one unit per directory that holds a `Dockerfile*`, keyed `dockerfile:<dir>`.
 * The final stage's `FROM`, `EXPOSE` and `CMD` lines are the evidence; a multi-stage file is one
 * unit. When a directory holds several Dockerfiles, the first by path is read.
 */

import path from 'node:path'

import { classifyImage } from '../rules/technologies.js'
import type { LineRef, ScanUnit } from '../types.js'
import { emptyResult, errorCode, imageName } from './reader.js'
import type { Reader } from './reader.js'

const SOURCE = 'dockerfile'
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
            const all = instructions(text.split(/\r?\n/))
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
            const cite = (i: Instruction): LineRef => ({ path: rel, start_line: i.start, end_line: i.end })
            const evidence = [cite(lastFrom), ...stage.map(cite)]
            const key = `dockerfile:${dir}`
            const unit: ScanUnit = {
                key,
                canonical_key: key,
                identity: 'weak',
                kind: image?.kind ?? 'service',
                name: dir === '.' ? 'root' : path.posix.basename(dir),
                technology: image?.technology ?? imageName(base),
                state: 'declared',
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
