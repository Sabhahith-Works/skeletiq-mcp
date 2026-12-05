/**
 * Reads Docker Compose files: one unit per `services` key (or, in a version 1 file with no
 * `services` key, per top-level key), with `depends_on`, `links` and `external_links`
 * to a service of the same folder as declared connections. A unit is keyed by its folder and service
 * name (`composeKey`): the files of one folder merge into one unit per service, and same-named
 * services of two folders are two units.
 * Environment values are read to find hosts that name another service and are never stored;
 * only the variable name is. A variable whose value is such a host (a URL, `host:port`, or the value
 * of a `..._HOST`-like variable) connects the two services, as does one in the command (`-h db`); a
 * `${NAME:-default}` counts as its default. A variable or build argument that names an outside
 * service connects the service to it. YAML merge keys (`<<: *base`) are applied, and what one brings
 * in is cited where the merged mapping states it. A variable that lists who may call the service
 * (`CORS_ORIGIN`) connects nothing.
 *
 * A web server that gets its pages from a volume is the `service` that serves them, not a gateway.
 * A service with no known image takes its kind from the Dockerfile it builds. A service that
 * several files describe has one kind: that of the first of them that names a known image.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ParsedYaml } from '../parsers.js'
import type { LineRef, ScanConnection, ScanSignal, ScanUnit } from '../types.js'
import { classifyImage, commandText, isHelper } from '../rules/technologies.js'
import type { Classification } from '../rules/technologies.js'
import { isEnvTemplate } from '../walk.js'
import { composeKey } from '../keys.js'
import { classifyDockerfile } from './dockerfile.js'
import { emptyResult, envHosts, envProviders, errorCode, hostsIn, imageName, isRecord, keyedLines, maskedImage, usesTemplate, wholeToken, withDefaults } from './reader.js'
import type { EnvEntry, ReadFile, Reader, ReaderResult } from './reader.js'

const COMPOSE_FILE = /^(docker-)?compose.*\.ya?ml$/i
const SOURCE = 'compose'

export function isComposeFile(rel: string): boolean {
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

/** The value with every YAML merge key (`<<`) applied: the mapping's own keys win, then the first merged mapping that has the key. */
function applyMerges(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(applyMerges)
    if (!isRecord(value)) return value
    const own: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) if (key !== '<<') own[key] = applyMerges(item)
    if (!('<<' in value)) return own
    const merged: Record<string, unknown> = {}
    for (const base of [value['<<']].flat().map(applyMerges).reverse()) if (isRecord(base)) Object.assign(merged, base)
    return { ...merged, ...own }
}

type KeyPath = (string | number)[]

/**
 * Finds where a document states a key path that holds after its merge keys are applied: the path
 * with each alias and merge key replaced by the place of the mapping it stands for, or null when
 * there is none. An alias parses to the same object as its anchor, so an object tells its place.
 */
function statedPaths(doc: ParsedYaml): (keyPath: KeyPath) => KeyPath | null {
    const placeOf = new Map<object, KeyPath>()
    const visit = (value: unknown, at: KeyPath): void => {
        if (typeof value !== 'object' || value === null || placeOf.has(value)) return
        const entries: [string | number, unknown][] = Array.isArray(value) ? [...value.entries()] : Object.entries(value)
        // No key has lines under an alias: the object is placed when its anchor is reached.
        if (entries.length > 0 && !entries.some(([key]) => doc.linesOf([...at, key]) !== null)) return
        placeOf.set(value, at)
        for (const [key, item] of entries) visit(item, [...at, key])
    }
    visit(doc.value, [])
    /** The collection that states `key`: the value itself, or the first mapping it merges that does. */
    const holderOf = (value: unknown, key: string | number): Record<string | number, unknown> | null => {
        if (typeof value !== 'object' || value === null) return null
        if (Object.hasOwn(value, key)) return value as Record<string | number, unknown>
        if (!isRecord(value)) return null
        for (const base of [value['<<']].flat()) {
            const holder = holderOf(base, key)
            if (holder) return holder
        }
        return null
    }
    return (keyPath) => {
        let value: unknown = doc.value
        let at: KeyPath = []
        for (const key of keyPath) {
            const holder = holderOf(value, key)
            const place = holder && placeOf.get(holder)
            if (!holder || !place) return null
            at = [...place, key]
            value = holder[key]
        }
        return at
    }
}

/**
 * The `services` mapping of a compose document, with merge keys applied. A document with no `services` and no `version`
 * key is read as a version 1 file when every top-level key not starting with `x-` holds a
 * mapping with `image`, `build` or `extends`.
 */
export function composeServices(document: unknown): ComposeServices | null {
    if (!isRecord(document)) return null
    const value = 'services' in document ? { services: applyMerges(document.services) } : (applyMerges(document) as Record<string, unknown>)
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
): { name: string; value: string | null; path: KeyPath }[] {
    const entries: { name: string; value: string | null; path: KeyPath }[] = []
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

/** The kind and technology of what a service builds, from its Dockerfile, or null. */
async function classifyBuild(build: unknown, composeDir: string, paths: ReadonlySet<string>, read: ReadFile): Promise<Classification | null> {
    const context = typeof build === 'string' ? build : isRecord(build) ? (build.context ?? '.') : undefined
    if (typeof context !== 'string') return null
    const dockerfile = isRecord(build) && typeof build.dockerfile === 'string' ? build.dockerfile : 'Dockerfile'
    const rel = path.posix.normalize(path.posix.join(composeDir, context, dockerfile))
    if (!paths.has(rel)) return null
    const text = await read(rel)
    return text === null ? null : classifyDockerfile(text)
}

const PAGES_VOLUME = /:\/usr\/(share\/(nginx|caddy)\/html|local\/apache2\/htdocs)\b/

function mountsPages(volumes: unknown): boolean {
    return Array.isArray(volumes) && volumes.some((volume) => PAGES_VOLUME.test(isRecord(volume) ? `:${String(volume.target)}` : String(volume)))
}

/** The hosts a command names: those in its URLs and `host:port` tokens, and the value of a `-h` or `--host` flag. */
function commandHosts(command: string): string[] {
    const flags = [...command.matchAll(/(?:^|\s)(?:-h|--host(?:name)?)[=\s]+["']?([A-Za-z0-9][\w.-]*)/g)]
    return [...hostsIn(command), ...flags.map((match) => (match[1] ?? '').toLowerCase())]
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

    // What an image or a Dockerfile says a service is, by unit key, and the units to give it to.
    const classified = new Map<string, Classification>()
    const imageNames = new Map<string, string>()
    const paths = new Set(files.map((file) => file.path))

    // Second pass: units, connections and signals, kept per file until the file finishes.
    for (const file of parsed) {
        const units: ScanUnit[] = []
        const connections: ScanConnection[] = []
        const signals: ScanSignal[] = []
        const fileEnvNames = new Set<string>()
        try {
            const composeDir = path.posix.dirname(file.path)
            const names = namesByDir.get(composeDir) ?? new Set<string>()
            const serviceOf = (host: string) => [...names].find((n) => n.toLowerCase() === host && defined.has(n))
            for (const doc of file.docs) {
                const found = composeServices(doc.value)
                if (!found) continue
                const { services, prefix } = found
                const statedAt = statedPaths(doc)
                for (const name of Object.keys(services)) {
                    const service = services[name]
                    if (!defined.has(name)) continue
                    const evidence = keyedLines(file.path, doc, [...prefix, name], file.textLines)
                    if (!evidence) continue
                    const body = isRecord(service) ? service : {}
                    const unitKey = composeKey(composeDir, name)
                    const imageText = typeof body.image === 'string' ? maskedImage(body.image) : null
                    const known = (imageText !== null ? classifyImage(imageText) : null) ?? (await classifyBuild(body.build, composeDir, paths, read))
                    const image: Classification | null = known?.kind === 'gateway' && mountsPages(body.volumes) ? { ...known, kind: 'service' } : known
                    const helper = imageText !== null && isHelper(imageText, commandText(body.command))
                    if (image !== null && !classified.has(unitKey)) classified.set(unitKey, { ...image, kind: helper ? 'service' : image.kind })
                    const named = imageName(body.image)
                    if (named !== null && !imageNames.has(unitKey)) imageNames.set(unitKey, named)
                    units.push({
                        key: unitKey,
                        canonical_key: unitKey,
                        identity: 'weak',
                        kind: helper ? 'service' : (image?.kind ?? 'service'),
                        name,
                        technology: image?.technology ?? named,
                        state: 'declared',
                        source: SOURCE,
                        evidence: [evidence],
                    })

                    /** The lines of a key of the service, where the file states it, or null. */
                    const linesOf = (keyPath: KeyPath, depth = 0): LineRef | null => {
                        const stated = statedAt([...prefix, name, ...keyPath])
                        const span = stated && doc.linesOf(stated.slice(0, stated.length - depth))
                        return span && { path: file.path, ...span }
                    }
                    const targets: { target: string; field: string; entry: string | number }[] = []
                    const dependsOn = body.depends_on
                    if (Array.isArray(dependsOn)) {
                        for (const target of stringsOf(dependsOn)) targets.push({ target, field: 'depends_on', entry: 0 })
                    } else if (isRecord(dependsOn)) {
                        for (const target of Object.keys(dependsOn)) targets.push({ target, field: 'depends_on', entry: target })
                    }
                    for (const field of ['links', 'external_links']) {
                        for (const link of stringsOf(body[field])) targets.push({ target: link.split(':', 1)[0] ?? '', field, entry: 0 })
                    }
                    const seen = new Set<string>()
                    for (const { target, field, entry } of targets) {
                        if (target === name || !names.has(target) || !defined.has(target)) continue
                        const connectionKey = `${unitKey}->${composeKey(composeDir, target)}`
                        if (seen.has(connectionKey)) continue
                        seen.add(connectionKey)
                        // The whole list or mapping that holds the entry.
                        const span = linesOf([field, entry], 1) ?? linesOf([field]) ?? evidence
                        connections.push({
                            key: connectionKey,
                            source: unitKey,
                            target: composeKey(composeDir, target),
                            protocol: null,
                            evidence: [{ path: file.path, start_line: span.start_line, end_line: span.end_line }],
                        })
                    }

                    const connect = (target: string, at: LineRef, entryName: string) => {
                        const connectionKey = `${unitKey}->${composeKey(composeDir, target)}`
                        if (target === name || seen.has(connectionKey)) return
                        seen.add(connectionKey)
                        // A value written as an alias (`DB_HOST: *host`) leaves only the entry's name on its line.
                        const cited = file.textLines.slice(at.start_line - 1, at.end_line).join('\n')
                        const token = [target, entryName].find((text) => wholeToken(text).test(cited))
                        connections.push({ key: connectionKey, source: unitKey, target: composeKey(composeDir, target), protocol: null, evidence: [token === undefined ? at : { ...at, match: { token, in: 'lines' } }] })
                    }
                    const variables: EnvEntry[] = []
                    const buildArgs = isRecord(body.build) ? body.build.args : undefined
                    for (const [field, values] of [['environment', body.environment], ['build', buildArgs]] as const) {
                        for (const entry of environmentEntries(values)) {
                            const at = linesOf([...(field === 'build' ? ['build', 'args'] : ['environment']), ...entry.path]) ?? evidence
                            const value = entry.value === null ? null : withDefaults(entry.value)
                            // `${NAME:-}` is a setting left to the environment, not one set empty.
                            variables.push({ name: entry.name, value: value === '' && entry.value !== '' ? null : value, lines: at })
                            if (field === 'build') continue
                            fileEnvNames.add(entry.name)
                            if (value === null) continue
                            const host = hostOf(value)
                            if (!host || host.host === name.toLowerCase()) continue
                            const target = serviceOf(host.host)
                            if (!target || target === name) continue
                            signals.push({
                                key: `signal:${unitKey}:${entry.name}`,
                                from: unitKey,
                                kind: host.scheme ? 'env_url' : 'env_host',
                                name: entry.name,
                                hint: composeKey(composeDir, target),
                                evidence: [at],
                            })
                        }
                    }
                    const servicesIn = (entry: EnvEntry) => envHosts(entry).flatMap((host) => serviceOf(host) ?? [])
                    for (const entry of variables) for (const target of servicesIn(entry)) connect(target, entry.lines, entry.name)
                    const command = commandText(body.command)
                    if (command !== null) {
                        const at = linesOf(['command']) ?? evidence
                        for (const target of commandHosts(withDefaults(command)).flatMap((host) => serviceOf(host) ?? [])) connect(target, at, 'command')
                    }
                    const providers = envProviders(SOURCE, unitKey, variables, (entry) => servicesIn(entry).length > 0)
                    units.push(...providers.units)
                    connections.push(...providers.connections)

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
    for (const unit of result.units) {
        const image = classified.get(unit.key)
        if (image) Object.assign(unit, image)
        else unit.technology ??= imageNames.get(unit.key) ?? null
    }
    result.envNames = [...envNames]
    return result
}
