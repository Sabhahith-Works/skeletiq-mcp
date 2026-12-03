/**
 * Reads Spring configuration files: `application` and `bootstrap` with `.yml`, `.yaml` or
 * `.properties`, with profile variants (`application-<profile>.yml`). Files under a `src/test/`
 * folder are not read.
 *
 * - A datasource JDBC URL (a key under `datasource` whose value starts with `jdbc:`) is a
 *   `database` unit, keyed `spring:<name>`. It is named after the URL's host when the host is a
 *   bare name (no dots, not `localhost`), else after the JDBC engine (`mysql`). Embedded engines
 *   (H2, HSQLDB, Derby, SQLite, Testcontainers) are not stores.
 * - A Zipkin base URL (`spring.zipkin.base-url`, `management.zipkin.tracing.endpoint`) is a
 *   `service` unit, named after a bare host or else `zipkin-server`.
 * - Any other value that names a bare host is a connection to the unit of that name: the module
 *   whose `spring.application.name` it is, or else the target `name:<host>`, which the scan
 *   resolves against unit names after merging. A host is the one in a URL, the value of a `host`
 *   or `service-id` key, or each `host[:port]` of a broker list.
 * - A URL on `localhost` is a connection to the one other module whose `server.port` is its port.
 * - A URL or mail host that belongs to a known outside service is an `observed` unit for it and a
 *   connection to it. A code host (GitHub, GitLab) counts only as a config server's Git repository.
 *
 * A file's module is the deepest folder holding it that has a `pom.xml` or `build.gradle(.kts)`;
 * connections start from that module's unit (`manifest:<dir>`). A config server that serves files
 * from its own resources (`search-locations: classpath:/shared`) holds the settings of other
 * applications there: `<application name>.yml` belongs to that application's module, and
 * `application.yml` to every module that has a file beside it. A value that holds a placeholder
 * makes no store or server. For a connection it is read with each `${NAME:default}` as its default;
 * one with any other placeholder gives nothing. Only host names are kept, never a full URL.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import { normalizeName } from '../keys.js'
import type { LineRef, ScanConnection, ScanUnit, UnitKind } from '../types.js'
import { matchHost, thirdPartyUnit } from '../rules/third-party.js'
import { NAMED_TARGET_PREFIX, deepestHolder, emptyResult, errorCode, isRecord, wholeToken } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'spring'
const CONFIG_FILE = /^(application|bootstrap)(-[^/]+)?\.(ya?ml|properties)$/i
const SERVED_FILE = /^(.+?)\.(ya?ml|properties)$/i
const MODULE_MANIFEST = /^(pom\.xml|build\.gradle(\.kts)?)$/i
const URL_VALUE = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s,]*)/i
/** What a `spring.config.import` value says before its URL. */
const CONFIG_IMPORT = /^(optional:)?configserver:/i
const CODE_HOSTS = /^(github|gitlab)\.com$/i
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

/** The last part of a key, lower-cased with `-` and `_` removed, whose value is a host or an application name. */
const HOST_KEYS = new Set(['host', 'serviceid'])
/** The last part of a key whose value is a list of `host[:port]`. */
const HOST_LIST_KEYS = new Set(['brokers', 'bootstrapservers', 'zknodes'])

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
    /** Whether the value holds a placeholder, with a default or not. */
    placeholder?: boolean
}

/** A key as Spring's relaxed binding compares it: lower-cased, `-` and `_` removed. */
function relaxed(key: string): string {
    return key.toLowerCase().replace(/[-_]/g, '')
}

function yamlEntries(text: string): Entry[] {
    const entries: Entry[] = []
    for (const doc of parseYamlDocuments(text)) {
        const visit = (value: unknown, keyPath: (string | number)[]): void => {
            if (typeof value === 'string' || typeof value === 'number') {
                const at = doc.linesOf(keyPath)
                if (at) entries.push({ key: keyPath.join('.'), value: String(value), line: at.start_line, end: at.start_line })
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

/** The port of a URL's authority, or null when it states none. */
function urlPort(authority: string): string | null {
    return /:(\d+)$/.exec(authority)?.[1] ?? null
}

/** A value with each `${NAME:default}` replaced by its default; a placeholder with none stays. */
function withDefault(value: string): string {
    return value.replace(/\$\{[^{}:]+:([^{}]*)\}/g, '$1')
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

interface ParsedConfig {
    path: string
    entries: Entry[]
    lines: string[]
    /** The module folders whose application reads this file. */
    modules: string[]
}

export const readSpringConfig: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const manifests = files.filter((f) => MODULE_MANIFEST.test(path.posix.basename(f.path)))
    const moduleDirs = [...new Set(manifests.map((f) => path.posix.dirname(f.path)))].sort()
    const configs = files.filter((f) => isSpringConfig(f.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    // First pass: parse every file and learn which module each application name belongs to.
    const parsed: ParsedConfig[] = []
    const moduleByAppName = new Map<string, string>()
    const parseFile = async (rel: string, modules: string[]): Promise<ParsedConfig | null> => {
        const text = await read(rel)
        if (text === null) {
            result.skipped.push({ path: rel, reason: 'unreadable' })
            return null
        }
        try {
            const entries = parse(rel, text).map((entry) => ({ ...entry, value: withDefault(entry.value), placeholder: entry.value.includes('${') }))
            return { path: rel, entries, lines: text.split('\n'), modules }
        } catch (error) {
            if (error instanceof ParseError) result.skipped.push({ path: rel, reason: 'unparseable', line: error.line })
            else result.skipped.push({ path: rel, reason: 'reader_failed', code: errorCode(error) })
            return null
        }
    }
    /** The folders a config server serves its applications' files from. */
    const servedDirs = new Set<string>()
    const found: ParsedConfig[] = []
    for (const file of configs) {
        const module = deepestHolder(moduleDirs, file.path)
        const config = await parseFile(file.path, module === null ? [] : [module])
        if (config === null) continue
        found.push(config)
        if (module === null) continue
        for (const entry of config.entries) {
            if (/\.native\.searchlocations(\.\d+)?$/.test(relaxed(entry.key))) {
                for (const location of entry.value.split(',')) {
                    const folder = /^\s*classpath:\/?([\w./-]+?)\/?\s*$/i.exec(location)?.[1]
                    if (folder !== undefined) servedDirs.add(path.posix.normalize(path.posix.join(path.posix.dirname(file.path), folder)))
                }
            }
            if (relaxed(entry.key) !== 'spring.application.name' || entry.value.includes('${')) continue
            const name = normalizeName(entry.value)
            if (name !== '' && !moduleByAppName.has(name)) moduleByAppName.set(name, module)
        }
    }

    parsed.push(...found.filter((config) => !servedDirs.has(path.posix.dirname(config.path))))
    for (const dir of [...servedDirs].sort()) {
        const served = files.filter((file) => path.posix.dirname(file.path) === dir).map((file) => file.path)
        const byFile = new Map<string, string>()
        for (const rel of served.sort()) {
            const name = SERVED_FILE.exec(path.posix.basename(rel))?.[1]
            const module = name === undefined || /^(application|bootstrap)$/i.test(name) ? undefined : moduleByAppName.get(normalizeName(name))
            if (module !== undefined) byFile.set(rel, module)
        }
        const everyModule = [...new Set(byFile.values())].sort()
        for (const [rel, module] of byFile) {
            const config = await parseFile(rel, [module])
            if (config !== null) parsed.push(config)
        }
        for (const config of found) if (path.posix.dirname(config.path) === dir) parsed.push({ ...config, modules: everyModule })
    }

    const modulesByPort = new Map<string, Set<string>>()
    for (const { entries, modules } of parsed) {
        for (const entry of entries) {
            if (modules.length !== 1 || relaxed(entry.key) !== 'server.port') continue
            modulesByPort.set(entry.value.trim(), (modulesByPort.get(entry.value.trim()) ?? new Set()).add(modules[0] as string))
        }
    }

    // Second pass: stores, servers and connections, kept per file until the file finishes.
    for (const file of parsed) {
        const units: ScanUnit[] = []
        const connections: ScanConnection[] = []
        try {
            const own = new Set<string>()
            const onlyModule = file.modules.length === 1 ? file.modules[0] : undefined
            if (onlyModule !== undefined) {
                own.add(normalizeName(path.posix.basename(onlyModule)))
                for (const [name, dir] of moduleByAppName) if (dir === onlyModule) own.add(name)
            }
            const connect = (target: string, evidence: LineRef, protocol: string | null = null) => {
                for (const module of file.modules) {
                    const source = `manifest:${module}`
                    if (target !== source) connections.push({ key: `${source}->${target}`, source, target, protocol, evidence: [evidence] })
                }
            }
            /** Connects to the module with that application name, or to the unit with that name. */
            const connectHost = (host: string, evidence: LineRef) => {
                if (own.has(normalizeName(host))) return
                const dir = moduleByAppName.get(normalizeName(host))
                connect(dir !== undefined ? `manifest:${dir}` : `${NAMED_TARGET_PREFIX}${host}`, { ...evidence, match: { token: host, in: 'lines' } })
            }
            const connectProvider = (host: string, evidence: LineRef) => {
                const service = matchHost(host)
                if (service === null || file.modules.length === 0) return
                const unit = thirdPartyUnit(service.name, SOURCE, { ...evidence, match: { token: host, in: 'lines' } })
                units.push(unit)
                connect(unit.key, unit.evidence[0] as LineRef, 'https')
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
                    if (entry.placeholder) continue
                    if (!key.split('.').some((part) => part.endsWith('datasource'))) continue
                    const engine = (jdbc[1] ?? '').toLowerCase()
                    if (EMBEDDED_ENGINES.has(engine)) continue
                    const name = bareHost(jdbcHost(jdbc[2] ?? '')) ?? engine
                    const unitKey = `${SOURCE}:${name}`
                    addUnit(unitKey, name, 'database', ENGINE_TECHNOLOGIES[engine] ?? engine, valueLine)
                    connect(unitKey, valueLine)
                    continue
                }

                const lastKey = key.split('.').pop() ?? ''
                if (HOST_KEYS.has(lastKey) || HOST_LIST_KEYS.has(lastKey)) {
                    for (const part of HOST_LIST_KEYS.has(lastKey) ? value.split(',') : [value]) {
                        const name = part.trim().replace(/:\d+$/, '')
                        const host = bareHost(name)
                        if (host !== null) connectHost(host, valueLine)
                        else if (key === 'spring.mail.host') connectProvider(name, valueLine)
                    }
                    if (!value.includes('://')) continue
                }

                const server = SERVER_KEYS[key]
                if (server && entry.placeholder) continue
                for (const part of value.split(',')) {
                    const url = URL_VALUE.exec(part.trim().replace(CONFIG_IMPORT, ''))
                    if (!url) continue
                    const fullHost = urlHost(url[2] ?? '')
                    const host = bareHost(fullHost)
                    if (server) {
                        const name = host ?? server.name
                        const unitKey = `${SOURCE}:${name}`
                        const evidence = host === null ? spanWithToken(file.path, file.lines, entry.end, server.token) : valueLine
                        addUnit(unitKey, name, server.kind, server.technology, evidence)
                        connect(unitKey, host === null ? evidence : valueLine)
                        continue
                    }
                    if (host !== null) {
                        connectHost(host, valueLine)
                        continue
                    }
                    const port = fullHost.toLowerCase() === 'localhost' ? urlPort(url[2] ?? '') : null
                    const listening = port === null ? [] : [...(modulesByPort.get(port) ?? [])]
                    if (port !== null && listening.length === 1) {
                        connect(`manifest:${listening[0]}`, { ...valueLine, match: { token: port, in: 'lines' } })
                    } else if (!CODE_HOSTS.test(fullHost) || key.startsWith('spring.cloud.config.server.git.')) {
                        connectProvider(fullHost, valueLine)
                    }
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
