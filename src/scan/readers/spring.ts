/**
 * Reads Spring configuration files: `application.yml`, `application.yaml` and
 * `application.properties`, with profile variants (`application-<profile>.yml`). Files under a
 * `src/test/` folder are not read.
 *
 * - A datasource JDBC URL (a key under `datasource` whose value starts with `jdbc:`) is a
 *   `database` unit, keyed `spring:<name>`. It is named after the URL's host when the host is a
 *   bare name (no dots, not `localhost`), else after the JDBC engine (`mysql`). Embedded engines
 *   (H2, HSQLDB, Derby, SQLite, Testcontainers) are not stores.
 * - A Zipkin base URL (`spring.zipkin.base-url`, `management.zipkin.tracing.endpoint`) is a
 *   `service` unit, named after a bare host or else `zipkin-server`.
 * - Any other URL value whose host is a bare name is a connection to the unit of that name: the
 *   module whose `spring.application.name` it is, or else the target `name:<host>`, which the scan
 *   resolves against unit names after merging.
 *
 * A file's module is the deepest folder holding it that has a `pom.xml` or `build.gradle(.kts)`;
 * connections start from that module's unit (`manifest:<dir>`). A value holding a placeholder
 * (`${...}`) gives nothing. Only host names are kept, never a full URL.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import { normalizeName } from '../keys.js'
import type { LineRef, ScanConnection, ScanUnit, UnitKind } from '../types.js'
import { NAMED_TARGET_PREFIX, deepestHolder, emptyResult, errorCode, isRecord, wholeToken } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'spring'
const CONFIG_FILE = /^application(-[^/]+)?\.(ya?ml|properties)$/i
const MODULE_MANIFEST = /^(pom\.xml|build\.gradle(\.kts)?)$/i
const URL_VALUE = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s,]*)/i
const JDBC_VALUE = /^jdbc:([a-z0-9]+):(.*)$/i

/** JDBC engines that run inside the application or a test, so they are not stores. */
const EMBEDDED_ENGINES = new Set(['h2', 'hsqldb', 'derby', 'sqlite', 'tc'])

const ENGINE_TECHNOLOGIES: Record<string, string> = {
    mysql: 'MySQL',
    mariadb: 'MariaDB',
    postgresql: 'PostgreSQL',
    oracle: 'Oracle Database',
    sqlserver: 'SQL Server',
    db2: 'Db2',
}

/** Keys, lower-cased with `-` and `_` removed, whose URL names a server of a known kind. */
const SERVER_KEYS: Record<string, { name: string; kind: UnitKind; technology: string; token: string }> = {
    'spring.zipkin.baseurl': { name: 'zipkin-server', kind: 'service', technology: 'Zipkin', token: 'zipkin' },
    'management.zipkin.tracing.endpoint': { name: 'zipkin-server', kind: 'service', technology: 'Zipkin', token: 'zipkin' },
}

/** Whether a walked path is a Spring configuration file the reader reads. */
export function isSpringConfig(rel: string): boolean {
    return CONFIG_FILE.test(path.posix.basename(rel)) && !/(^|\/)src\/test\//.test(rel)
}

/** One scalar setting: its dotted key, its value and the lines the value is on. */
interface Entry {
    key: string
    value: string
    line: number
    /** The value's last line: past `line` when a `.properties` value continues on the next lines. */
    end: number
}

/** A key as Spring's relaxed binding compares it: lower-cased, `-` and `_` removed. */
function relaxed(key: string): string {
    return key.toLowerCase().replace(/[-_]/g, '')
}

function yamlEntries(text: string): Entry[] {
    const entries: Entry[] = []
    for (const doc of parseYamlDocuments(text)) {
        const visit = (value: unknown, keyPath: (string | number)[]): void => {
            if (typeof value === 'string') {
                const at = doc.linesOf(keyPath)
                if (at) entries.push({ key: keyPath.join('.'), value, line: at.start_line, end: at.start_line })
            } else if (Array.isArray(value)) {
                value.forEach((item, index) => visit(item, [...keyPath, index]))
            } else if (isRecord(value)) {
                for (const [key, item] of Object.entries(value)) visit(item, [...keyPath, key])
            }
        }
        visit(doc.value, [])
    }
    return entries
}

/** Whether a `.properties` line ends with an odd number of backslashes, so the next line continues it. */
function continues(line: string): boolean {
    return /(^|[^\\])(\\\\)*\\$/.test(line)
}

const PROPERTIES_ESCAPES: Record<string, string> = { t: '\t', n: '\n', r: '\r', f: '\f' }

/**
 * A `.properties` key or value with its escapes resolved: `\t`, `\n`, `\r` and `\f` become that
 * whitespace, `\uXXXX` that character, and `\X` any other `X`.
 */
function unescapeProperties(text: string): string {
    return text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escaped: string) =>
        escaped.length === 5 ? String.fromCharCode(parseInt(escaped.slice(1), 16)) : (PROPERTIES_ESCAPES[escaped] ?? escaped),
    )
}

/**
 * The settings of a `.properties` file. A line ending with an odd number of backslashes continues
 * on the next line, whose leading whitespace is dropped; the entry keeps the first line's number.
 * Comment lines (`#`, `!`) do not continue.
 */
function propertiesEntries(text: string): Entry[] {
    const entries: Entry[] = []
    const lines = text.split('\n').map((raw) => raw.replace(/\r$/, ''))
    for (let index = 0; index < lines.length; index += 1) {
        const first = index + 1
        const trimmed = (lines[index] ?? '').trimStart()
        if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
        let logical = trimmed
        while (continues(logical) && index + 1 < lines.length) {
            index += 1
            logical = logical.slice(0, -1) + (lines[index] ?? '').trimStart()
        }
        if (continues(logical)) logical = logical.slice(0, -1)
        const match = /^((?:[^=:\s\\]|\\.)+)\s*[=:\s]\s*(.*)$/.exec(logical)
        if (!match) continue
        entries.push({
            key: unescapeProperties(match[1] ?? ''),
            value: unescapeProperties(match[2] ?? '').trim(),
            line: first,
            end: index + 1,
        })
    }
    return entries
}

/** A bare host: a single name with no dots that is not `localhost` and not an address. */
function bareHost(host: string): string | null {
    const lower = host.toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(lower) || lower === 'localhost' || /^\d+$/.test(lower)) return null
    return lower
}

/** The host of a URL value, without user info or port; '' when there is none. */
function urlHost(authority: string): string {
    const noUser = authority.slice(authority.lastIndexOf('@') + 1)
    if (noUser.startsWith('[')) return ''
    return noUser.split(':', 1)[0] ?? ''
}

/** The host a JDBC URL connects to, or '' when the URL names none. */
function jdbcHost(rest: string): string {
    const match = /(?:\/\/|@\/\/|@)([^/:;?,()\s]+)/.exec(rest)
    return match?.[1] ?? ''
}

/** The lines from the nearest line at or above `line` holding `token` down to `line`. */
function spanWithToken(rel: string, lines: string[], line: number, token: string): LineRef {
    const pattern = wholeToken(token)
    let start = line
    for (let at = line; at >= 1; at -= 1) {
        if (pattern.test(lines[at - 1] ?? '')) {
            start = at
            break
        }
    }
    return { path: rel, start_line: start, end_line: line, match: { token, in: 'lines' } }
}

function parse(rel: string, text: string): Entry[] {
    return /\.properties$/i.test(rel) ? propertiesEntries(text) : yamlEntries(text)
}

export const readSpringConfig: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const manifests = files.filter((f) => MODULE_MANIFEST.test(path.posix.basename(f.path)))
    const moduleDirs = [...new Set(manifests.map((f) => path.posix.dirname(f.path)))].sort()
    const configs = files.filter((f) => isSpringConfig(f.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    // First pass: parse every file and learn which module each application name belongs to.
    const parsed: { path: string; entries: Entry[]; lines: string[]; module: string | null }[] = []
    const moduleByAppName = new Map<string, string>()
    for (const file of configs) {
        const text = await read(file.path)
        if (text === null) {
            result.skipped.push({ path: file.path, reason: 'unreadable' })
            continue
        }
        let entries: Entry[]
        try {
            entries = parse(file.path, text)
        } catch (error) {
            if (error instanceof ParseError) {
                result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                continue
            }
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            continue
        }
        const module = deepestHolder(moduleDirs, file.path)
        parsed.push({ path: file.path, entries, lines: text.split('\n'), module })
        if (module === null) continue
        for (const entry of entries) {
            if (relaxed(entry.key) !== 'spring.application.name' || entry.value.includes('${')) continue
            const name = normalizeName(entry.value)
            if (name !== '' && !moduleByAppName.has(name)) moduleByAppName.set(name, module)
        }
    }

    // Second pass: stores, servers and connections, kept per file until the file finishes.
    for (const file of parsed) {
        const units: ScanUnit[] = []
        const connections: ScanConnection[] = []
        try {
            const source = file.module === null ? null : `manifest:${file.module}`
            const own = new Set<string>()
            if (file.module !== null) {
                own.add(normalizeName(path.posix.basename(file.module)))
                for (const [name, dir] of moduleByAppName) if (dir === file.module) own.add(name)
            }
            const connect = (target: string, evidence: LineRef) => {
                if (source === null) return
                connections.push({ key: `${source}->${target}`, source, target, protocol: null, evidence: [evidence] })
            }
            const addUnit = (key: string, name: string, kind: UnitKind, technology: string | null, evidence: LineRef) => {
                units.push({
                    key,
                    canonical_key: key,
                    identity: 'weak',
                    kind,
                    name,
                    technology,
                    state: 'declared',
                    source: SOURCE,
                    evidence: [evidence],
                })
            }

            for (const entry of file.entries) {
                const value = entry.value.trim()
                if (value === '' || value.includes('${')) continue
                const key = relaxed(entry.key)
                const valueLine: LineRef = { path: file.path, start_line: entry.line, end_line: entry.end }

                const jdbc = JDBC_VALUE.exec(value)
                if (jdbc) {
                    if (!key.split('.').some((part) => part.endsWith('datasource'))) continue
                    const engine = (jdbc[1] ?? '').toLowerCase()
                    if (EMBEDDED_ENGINES.has(engine)) continue
                    const name = bareHost(jdbcHost(jdbc[2] ?? '')) ?? engine
                    const unitKey = `${SOURCE}:${name}`
                    addUnit(unitKey, name, 'database', ENGINE_TECHNOLOGIES[engine] ?? engine, valueLine)
                    connect(unitKey, valueLine)
                    continue
                }

                const server = SERVER_KEYS[key]
                for (const part of value.split(',')) {
                    const url = URL_VALUE.exec(part.trim())
                    if (!url) continue
                    const host = bareHost(urlHost(url[2] ?? ''))
                    if (server) {
                        const name = host ?? server.name
                        const unitKey = `${SOURCE}:${name}`
                        const evidence = host === null ? spanWithToken(file.path, file.lines, entry.end, server.token) : valueLine
                        addUnit(unitKey, name, server.kind, server.technology, evidence)
                        connect(unitKey, host === null ? evidence : valueLine)
                        continue
                    }
                    if (host === null || own.has(normalizeName(host))) continue
                    const dir = moduleByAppName.get(normalizeName(host))
                    const target = dir !== undefined ? `manifest:${dir}` : `${NAMED_TARGET_PREFIX}${host}`
                    connect(target, { ...valueLine, match: { token: host, in: 'lines' } })
                }
            }
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            continue
        }
        result.units.push(...units)
        result.connections.push(...connections)
    }
    return result
}
