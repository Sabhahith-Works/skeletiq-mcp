/**
 * Reads Docker Compose files: one unit per `services` key (or, in a version 1 file with no
 * `services` key, per top-level key), with `depends_on` and `links` as declared connections.
 * Environment values are read to find hosts that name another service and are never stored;
 * only the variable name is.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ParsedYaml } from '../parsers.js'
import type { LineRef, ScanConnection, ScanSignal, ScanUnit } from '../types.js'
import { classifyImage, commandText, isHelper } from '../rules/technologies.js'
import { isEnvTemplate } from '../walk.js'
import { emptyResult, errorCode, escapeRegExp, imageName, isRecord, usesTemplate } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const COMPOSE_FILE = /^(docker-)?compose.*\.ya?ml$/i
const SOURCE = 'compose'
const KEY_SCAN_LINES = 5

function isComposeFile(rel: string): boolean {
    return COMPOSE_FILE.test(path.posix.basename(rel))
}

/** The services a compose document declares, and the key path that holds them. */
export interface ComposeServices {
    services: Record<string, unknown>
    /** `['services']`, or `[]` for a version 1 file whose services sit at the top level. */
    prefix: string[]
}

/** Whether a service entry says what to run: an `image`, a `build` or an `extends`. */
export function definesService(body: unknown): boolean {
    return isRecord(body) && ('image' in body || 'build' in body || 'extends' in body)
}

/**
 * The `services` mapping of a compose document. A document with no `services` and no `version`
 * key is read as a version 1 file when every top-level key not starting with `x-` holds a
 * mapping with `image`, `build` or `extends`.
 */
export function composeServices(value: unknown): ComposeServices | null {
    if (!isRecord(value)) return null
    if ('services' in value) return isRecord(value.services) ? { services: value.services, prefix: ['services'] } : null
    if ('version' in value) return null
    const services: Record<string, unknown> = {}
    for (const [name, body] of Object.entries(value)) {
        if (name.startsWith('x-')) continue
        if (!definesService(body)) return null
        services[name] = body
    }
    return Object.keys(services).length === 0 ? null : { services, prefix: [] }
}

/** The span of a service block, widened upward to the line holding its key. */
function serviceLines(rel: string, doc: ParsedYaml, prefix: string[], name: string, textLines: string[]): LineRef | null {
    const span = doc.linesOf([...prefix, name])
    if (!span) return null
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

function stringsOf(value: unknown): string[] {
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
    if (typeof value === 'string') return [value]
    return []
}

/** The host a value points at, or null when it has none. */
function hostOf(value: string): { host: string; scheme: boolean } | null {
    const trimmed = value.trim()
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        try {
            const host = new URL(trimmed).hostname
            return host === '' ? null : { host: host.toLowerCase(), scheme: true }
        } catch {
            return null
        }
    }
    const host = trimmed.split(/[:/]/, 1)[0] ?? ''
    return host === '' ? null : { host: host.toLowerCase(), scheme: false }
}

/** Environment entries as name, optional value and the key path to the entry. */
function environmentEntries(
    environment: unknown,
): { name: string; value: string | null; path: (string | number)[] }[] {
    const entries: { name: string; value: string | null; path: (string | number)[] }[] = []
    if (Array.isArray(environment)) {
        environment.forEach((item, index) => {
            if (typeof item !== 'string') return
            const eq = item.indexOf('=')
            const name = (eq === -1 ? item : item.slice(0, eq)).trim()
            if (name === '') return
            entries.push({ name, value: eq === -1 ? null : item.slice(eq + 1), path: [index] })
        })
    } else if (isRecord(environment)) {
        for (const [name, value] of Object.entries(environment)) {
            entries.push({
                name,
                value: typeof value === 'string' || typeof value === 'number' ? String(value) : null,
                path: [name],
            })
        }
    }
    return entries
}

function envFilePaths(envFile: unknown): string[] {
    if (typeof envFile === 'string') return [envFile]
    if (!Array.isArray(envFile)) return []
    const out: string[] = []
    for (const item of envFile) {
        if (typeof item === 'string') out.push(item)
        else if (isRecord(item) && typeof item.path === 'string') out.push(item.path)
    }
    return out
}

function variableNames(text: string): string[] {
    const names: string[] = []
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line)
        if (match?.[1]) names.push(match[1])
    }
    return names
}

interface ParsedFile {
    path: string
    textLines: string[]
    docs: ParsedYaml[]
}

export const readCompose: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const envNames = new Set<string>()

    // First pass: read and parse every compose file, and collect the service names per directory.
    const parsed: ParsedFile[] = []
    const namesByDir = new Map<string, Set<string>>()
    // Names some file gives an image, a build or an extends. An entry with none of the three is
    // only an override of one of these; on its own it is not a service.
    const defined = new Set<string>()
    for (const file of files) {
        if (!isComposeFile(file.path)) continue
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            let docs: ParsedYaml[]
            try {
                docs = parseYamlDocuments(text)
            } catch (error) {
                if (error instanceof ParseError) {
                    if (text.includes('{{')) result.skipped.push({ path: file.path, reason: 'unrendered' })
                    else result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                    continue
                }
                throw error
            }
            const used: unknown[] = []
            for (const doc of docs) {
                const found = composeServices(doc.value)
                if (!found) continue
                for (const [name, service] of Object.entries(found.services)) {
                    used.push(name, isRecord(service) ? service.image : undefined)
                }
            }
            if (usesTemplate(used, text)) {
                result.skipped.push({ path: file.path, reason: 'unrendered' })
                continue
            }
            const dir = path.posix.dirname(file.path)
            const names = namesByDir.get(dir) ?? new Set<string>()
            for (const doc of docs) {
                const found = composeServices(doc.value)
                if (!found) continue
                for (const [name, body] of Object.entries(found.services)) {
                    names.add(name)
                    if (definesService(body)) defined.add(name)
                }
            }
            namesByDir.set(dir, names)
            parsed.push({ path: file.path, textLines: text.split(/\r?\n/), docs })
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
        }
    }

    // Second pass: units, connections and signals, kept per file until the file finishes.
    for (const file of parsed) {
        const units: ScanUnit[] = []
        const connections: ScanConnection[] = []
        const signals: ScanSignal[] = []
        const fileEnvNames = new Set<string>()
        try {
            const known = namesByDir.get(path.posix.dirname(file.path)) ?? new Set<string>()
            for (const doc of file.docs) {
                const found = composeServices(doc.value)
                if (!found) continue
                const { services, prefix } = found
                for (const name of Object.keys(services)) {
                    const service = services[name]
                    if (!defined.has(name)) continue
                    const evidence = serviceLines(file.path, doc, prefix, name, file.textLines)
                    if (!evidence) continue
                    const body = isRecord(service) ? service : {}
                    const unitKey = `compose:${name}`
                    const imageText = typeof body.image === 'string' ? body.image : null
                    const image = imageText !== null ? classifyImage(imageText) : null
                    const helper = imageText !== null && isHelper(imageText, commandText(body.command))
                    units.push({
                        key: unitKey,
                        canonical_key: unitKey,
                        identity: 'weak',
                        kind: helper ? 'service' : (image?.kind ?? 'service'),
                        name,
                        technology: image?.technology ?? imageName(body.image),
                        state: 'declared',
                        source: SOURCE,
                        evidence: [evidence],
                    })

                    const targets: { target: string; path: (string | number)[] }[] = []
                    const dependsOn = body.depends_on
                    if (Array.isArray(dependsOn)) {
                        for (const target of stringsOf(dependsOn)) targets.push({ target, path: ['depends_on'] })
                    } else if (isRecord(dependsOn)) {
                        for (const target of Object.keys(dependsOn)) targets.push({ target, path: ['depends_on'] })
                    }
                    for (const link of stringsOf(body.links)) {
                        targets.push({ target: link.split(':', 1)[0] ?? '', path: ['links'] })
                    }
                    const seen = new Set<string>()
                    for (const { target, path: keyPath } of targets) {
                        if (target === name || !known.has(target) || !defined.has(target)) continue
                        const connectionKey = `${unitKey}->compose:${target}`
                        if (seen.has(connectionKey)) continue
                        seen.add(connectionKey)
                        const span = doc.linesOf([...prefix, name, ...keyPath]) ?? evidence
                        connections.push({
                            key: connectionKey,
                            source: unitKey,
                            target: `compose:${target}`,
                            protocol: null,
                            evidence: [{ path: file.path, start_line: span.start_line, end_line: span.end_line }],
                        })
                    }

                    for (const entry of environmentEntries(body.environment)) {
                        fileEnvNames.add(entry.name)
                        if (entry.value === null) continue
                        const host = hostOf(entry.value)
                        if (!host || host.host === name.toLowerCase()) continue
                        const target = [...known].find((n) => n.toLowerCase() === host.host && defined.has(n))
                        if (!target || target === name) continue
                        const span = doc.linesOf([...prefix, name, 'environment', ...entry.path]) ?? evidence
                        signals.push({
                            key: `signal:${unitKey}:${entry.name}`,
                            from: unitKey,
                            kind: host.scheme ? 'env_url' : 'env_host',
                            name: entry.name,
                            hint: `compose:${target}`,
                            evidence: [{ path: file.path, start_line: span.start_line, end_line: span.end_line }],
                        })
                    }

                    for (const envFile of envFilePaths(body.env_file)) {
                        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), envFile))
                        if (!isEnvTemplate(rel)) continue
                        const envText = await read(rel)
                        if (envText === null) continue
                        for (const envName of variableNames(envText)) fileEnvNames.add(envName)
                    }
                }
            }
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            continue
        }
        result.units.push(...units)
        result.connections.push(...connections)
        result.signals.push(...signals)
        for (const name of fileEnvNames) envNames.add(name)
    }
    result.envNames = [...envNames]
    return result
}
