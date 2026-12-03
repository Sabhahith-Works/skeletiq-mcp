/**
 * Reads OpenAPI and Swagger files: a `.json`, `.yaml` or `.yml` file whose top-level key is
 * `openapi` or `swagger`. Each file yields one `ApiSpec` in `apiSpecs` with `unit_key` null; it
 * yields no unit, connection or signal. Only the host name of each server is kept, never the
 * full URL.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ApiSpec } from '../types.js'
import { emptyResult, errorCode, isRecord, jsonErrorLine } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

/** Characters kept of a spec's title and version. */
const SPEC_TEXT_MAX = 120

const SPEC_EXTENSIONS = new Set(['.json', '.yaml', '.yml'])
/** A YAML line starting with an `openapi` or `swagger` key, so other YAML files are never parsed. */
const YAML_HINT = /^\s*["']?(openapi|swagger)["']?\s*:/m
/** The word `openapi` or `swagger` anywhere in a JSON text; the parse then checks the top-level key. */
const JSON_HINT = /"(openapi|swagger)"/

function isJson(rel: string): boolean {
    return path.posix.extname(rel).toLowerCase() === '.json'
}

/** The version as text: a string or a finite number, with a YAML number read from its source line. */
function versionOf(value: unknown, line: string | null): string | null {
    if (typeof value === 'string') return value === '' ? null : value
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    const source = line === null ? null : /^\s*version\s*:\s*([^\s#]+)/.exec(line)?.[1]
    return source ?? String(value)
}

/** The host name of a server URL or host, or null when it is relative or templated. */
function hostOf(value: unknown, swagger2: boolean): string | null {
    if (typeof value !== 'string') return null
    const text = value.trim()
    if (text === '' || text.includes('{')) return null
    try {
        if (swagger2) return new URL(`http://${text}`).hostname || null
        if (text.startsWith('//')) return new URL(`http:${text}`).hostname || null
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null
        return new URL(text).hostname || null
    } catch {
        return null
    }
}

function parseSpec(rel: string, text: string): unknown {
    if (isJson(rel)) {
        try {
            return JSON.parse(text)
        } catch (error) {
            throw new ParseError(error instanceof Error ? error.message : 'json', jsonErrorLine(error, text))
        }
    }
    return parseYamlDocuments(text)[0]?.value
}

export const readOpenApi: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const specs: ApiSpec[] = []

    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
        if (!SPEC_EXTENSIONS.has(path.posix.extname(file.path).toLowerCase())) continue
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            if (!(isJson(file.path) ? JSON_HINT : YAML_HINT).test(text)) continue
            let value: unknown
            try {
                value = parseSpec(file.path, text)
            } catch (error) {
                if (error instanceof ParseError) {
                    result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                    continue
                }
                throw error
            }
            if (!isRecord(value)) continue
            const swagger2 = 'swagger' in value && !('openapi' in value)
            if (!('openapi' in value) && !swagger2) continue

            const info = isRecord(value.info) ? value.info : {}
            let versionLine: string | null = null
            if (!isJson(file.path) && typeof info.version === 'number') {
                const at = parseYamlDocuments(text)[0]?.linesOf(['info', 'version'])
                versionLine = at ? (text.split('\n')[at.start_line - 1] ?? null) : null
            }
            const hosts = new Set<string>()
            if (swagger2) {
                const host = hostOf(value.host, true)
                if (host) hosts.add(host)
            } else if (Array.isArray(value.servers)) {
                for (const server of value.servers) {
                    const host = isRecord(server) ? hostOf(server.url, false) : null
                    if (host) hosts.add(host)
                }
            }
            specs.push({
                path: file.path,
                title: typeof info.title === 'string' && info.title !== '' ? info.title.slice(0, SPEC_TEXT_MAX) : null,
                version: versionOf(info.version, versionLine)?.slice(0, SPEC_TEXT_MAX) ?? null,
                server_hosts: [...hosts].sort(),
                path_count: isRecord(value.paths) ? Object.keys(value.paths).length : 0,
                unit_key: null,
            })
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
        }
    }
    if (specs.length > 0) result.apiSpecs = specs
    return result
}
