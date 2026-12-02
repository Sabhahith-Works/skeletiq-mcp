/**
 * Reads environment-variable names from env templates (`.env.example`, `.env.sample`,
 * `.env.template`). Only files `isEnvTemplate` accepts are opened, and only the name and line of
 * each assignment is kept: no value is stored.
 *
 * A name that starts with a known service prefix yields an `observed` unit keyed
 * `third-party:<service>`. A name that ends `_URL`, `_HOST`, `_ENDPOINT`, `_DSN`, `_BROKER` or
 * `_ADDR` and matches no service yields a signal. A line that is not blank, a comment or an
 * assignment is skipped with reason `unparseable_line`.
 */

import path from 'node:path'

import { matchEnvName } from '../rules/third-party.js'
import type { LineRef, ScanSignal, ScanUnit } from '../types.js'
import { isEnvTemplate } from '../walk.js'
import { emptyResult, errorCode } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'env'
const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/

const SIGNAL_SUFFIXES: { suffix: string; kind: ScanSignal['kind'] }[] = [
    { suffix: '_URL', kind: 'env_url' },
    { suffix: '_ENDPOINT', kind: 'env_url' },
    { suffix: '_DSN', kind: 'env_url' },
    { suffix: '_HOST', kind: 'env_host' },
    { suffix: '_BROKER', kind: 'env_host' },
    { suffix: '_ADDR', kind: 'env_host' },
]

export const readEnvNames: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const units = new Map<string, ScanUnit>()
    const names = new Set<string>()

    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
        if (!isEnvTemplate(file.path)) continue
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            const dir = path.posix.dirname(file.path)
            const lines = text.split(/\r?\n/)
            lines.forEach((raw, index) => {
                const trimmed = raw.trim()
                if (trimmed === '' || trimmed.startsWith('#')) return
                const match = ASSIGNMENT.exec(raw)
                const name = match?.[1]
                if (!name) {
                    result.skipped.push({ path: file.path, reason: 'unparseable_line', line: index + 1 })
                    return
                }
                names.add(name)
                const ref: LineRef = { path: file.path, start_line: index + 1, end_line: index + 1 }
                const service = matchEnvName(name)
                if (service) {
                    const key = `third-party:${service.name}`
                    // The variable name is what matched the service; the citation is checked against it.
                    const cited: LineRef = { ...ref, match: { token: name, in: 'lines' } }
                    const existing = units.get(key)
                    if (existing) existing.evidence.push(cited)
                    else {
                        units.set(key, {
                            key,
                            canonical_key: key,
                            identity: 'strong',
                            kind: 'external',
                            name: service.name,
                            technology: null,
                            state: 'observed',
                            source: SOURCE,
                            evidence: [cited],
                        })
                    }
                    return
                }
                const upper = name.toUpperCase()
                const rule = SIGNAL_SUFFIXES.find((s) => upper.endsWith(s.suffix))
                if (rule) {
                    result.signals.push({
                        key: `signal:manifest:${dir}:${rule.kind}:${name}`,
                        from: `manifest:${dir}`,
                        kind: rule.kind,
                        name,
                        hint: null,
                        evidence: [ref],
                    })
                }
            })
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
        }
    }
    result.units.push(...units.values())
    result.envNames = [...names].sort()
    return result
}
