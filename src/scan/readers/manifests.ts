/**
 * Reads package manifests: `package.json`, `pyproject.toml`, `requirements*.txt`, `go.mod`,
 * `pom.xml` and `build.gradle(.kts)`. A directory is a unit, keyed `manifest:<dir>`, when a
 * manifest in it has a start script or depends on a server framework from
 * `FRAMEWORK_DEPENDENCIES`; a manifest with neither is a library and yields no unit. A client
 * library dependency is a `dependency` signal on the unit, never a unit or a store of its own.
 * A dependency that names a third-party service from `THIRD_PARTY_SERVICES` yields an `observed`
 * unit keyed `third-party:<service>`, whether or not its directory is a unit. When its directory is
 * a unit, the dependency also yields one `https` connection from that unit to the service, cited at
 * the manifest line; a go.mod requirement marked `// indirect` yields no connection. A dependency that
 * names a provider is not also a signal, since its connection already states it (an indirect one stays a signal).
 * A Gradle module states no name of its own: it is named after its directory, and the line of a
 * `settings.gradle(.kts)` in it or above it that holds that name is cited. A Gradle build whose own
 * settings file includes other projects is a multi-project root and, like a Maven parent with
 * `<packaging>pom</packaging>`, never a unit.
 * `Cargo.toml`, `Gemfile`, `composer.json` and `*.csproj` are read the same way: a Cargo manifest with a
 * `[workspace]` table is a unit only when its own `[dependencies]` name a server framework, and its
 * members are read from their own Cargo.toml; a `.csproj` is named after its file, and its
 * project `Sdk` and `PackageReference`/`FrameworkReference` names are its dependencies.
 * Lockfiles are not read.
 * A unit that depends on a gateway library (Spring Cloud Gateway, Zuul, YARP) is a `gateway`, not a `service`.
 */

import path from 'node:path'

import { ParseError, parseToml } from '../parsers.js'
import { classifyDependency, frameworkFor, isGatewayTechnology, normalizeDependencyName } from '../rules/technologies.js'
import type { Ecosystem } from '../rules/technologies.js'
import { matchDependency } from '../rules/third-party.js'
import type { LineRef, ScanSignal, ScanUnit } from '../types.js'
import { emptyResult, errorCode, escapeRegExp, isRecord, jsonErrorLine, wholeToken } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'manifest'

interface Dependency {
    name: string
    line: number
    /** A go.mod requirement marked `// indirect`. */
    indirect?: boolean
}

interface Manifest {
    ecosystem: Ecosystem
    rel: string
    name: string | null
    /** The line that states `name`, when the manifest states one. */
    nameLine: number | null
    dependencies: Dependency[]
    startLine: number | null
    /** The token on `startLine` that marks the package runnable (`start`, the Spring Boot plugin). */
    startToken?: string
    /** A workspace root: its own start script does not make it a unit. */
    workspaceRoot: boolean
    /** A Maven parent or aggregator (`<packaging>pom</packaging>`): never a unit. */
    aggregator?: boolean
    /** The technology the start marker names, when it names one (the Spring Boot build plugin). */
    startTechnology?: string
}

type Parsed = Manifest | { unparseable: number }

function manifestKind(rel: string): 'npm' | 'pyproject' | 'requirements' | 'go' | 'pom' | 'gradle' | 'cargo' | 'gemfile' | 'composer' | 'csproj' | null {
    const base = path.posix.basename(rel)
    if (base === 'package.json') return 'npm'
    if (base === 'pyproject.toml') return 'pyproject'
    if (/^requirements.*\.txt$/i.test(base)) return 'requirements'
    if (base === 'go.mod') return 'go'
    if (base === 'pom.xml') return 'pom'
    if (base === 'build.gradle' || base === 'build.gradle.kts') return 'gradle'
    if (base === 'Cargo.toml') return 'cargo'
    if (base === 'Gemfile') return 'gemfile'
    if (base === 'composer.json') return 'composer'
    if (/^.+\.csproj$/i.test(base)) return 'csproj'
    return null
}

/** The 1-based line of the first line matching, or null. */
function lineWhere(lines: string[], test: RegExp, from = 0): number | null {
    for (let i = from; i < lines.length; i++) if (test.test(lines[i] ?? '')) return i + 1
    return null
}

/** The line a dependency is named on, searching names with `-`, `_` and `.` as one character. */
function lineOfName(lines: string[], name: string): number {
    const folded = escapeRegExp(name).replace(/\\?[-_.]/g, '[-_.]')
    return lineWhere(lines, new RegExp(`(^|[^\\w.-])${folded}(?![\\w.-])`, 'i')) ?? 1
}

/** Replaces each match with the newlines it held, so later line numbers still line up. */
function blank(text: string, pattern: RegExp): string {
    return text.replace(pattern, (match) => match.replace(/[^\n]/g, ''))
}

function parseNpm(rel: string, text: string, lines: string[]): Parsed {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch (error) {
        return { unparseable: jsonErrorLine(error, text) }
    }
    if (!isRecord(value)) return { unparseable: 1 }
    const dependencies: Dependency[] = []
    if (isRecord(value.dependencies)) {
        for (const name of Object.keys(value.dependencies)) {
            dependencies.push({ name, line: lineWhere(lines, new RegExp(`^\\s*"${escapeRegExp(name)}"\\s*:`)) ?? 1 })
        }
    }
    const scripts = isRecord(value.scripts) ? value.scripts : {}
    const hasStart = typeof scripts.start === 'string' && scripts.start.trim() !== ''
    const workspaces = value.workspaces
    const name = typeof value.name === 'string' && value.name !== '' ? value.name : null
    return {
        ecosystem: 'npm',
        rel,
        name,
        nameLine: name === null ? null : lineWhere(lines, /^\s*"name"\s*:/),
        dependencies,
        startLine: hasStart ? (lineWhere(lines, /^\s*"start"\s*:/) ?? 1) : null,
        ...(hasStart ? { startToken: 'start' } : {}),
        workspaceRoot: Array.isArray(workspaces) || isRecord(workspaces),
    }
}

const REQUIREMENT_NAME = /^([A-Za-z0-9][A-Za-z0-9._-]*)/

/** The names with later spellings of the same PyPI name dropped. */
function uniqueNames(names: string[]): string[] {
    const seen = new Set<string>()
    return names.filter((name) => {
        const key = normalizeDependencyName('pypi', name)
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
}

function parsePyproject(rel: string, text: string, lines: string[]): Parsed {
    let value: unknown
    try {
        value = parseToml(text)
    } catch (error) {
        if (error instanceof ParseError) return { unparseable: error.line }
        throw error
    }
    if (!isRecord(value)) return { unparseable: 1 }
    const names: string[] = []
    const project = isRecord(value.project) ? value.project : {}
    if (Array.isArray(project.dependencies)) {
        for (const entry of project.dependencies) {
            const match = typeof entry === 'string' ? REQUIREMENT_NAME.exec(entry.trim()) : null
            if (match?.[1]) names.push(match[1])
        }
    }
    const tool = isRecord(value.tool) ? value.tool : {}
    const poetry = isRecord(tool.poetry) ? tool.poetry : {}
    if (isRecord(poetry.dependencies)) {
        for (const name of Object.keys(poetry.dependencies)) if (name.toLowerCase() !== 'python') names.push(name)
    }
    const declared = typeof project.name === 'string' ? project.name : typeof poetry.name === 'string' ? poetry.name : null
    const name = declared && declared !== '' ? declared : null
    return {
        ecosystem: 'pypi',
        rel,
        name,
        nameLine: name === null ? null : lineWhere(lines, new RegExp(`^\\s*name\\s*=\\s*["']${escapeRegExp(name)}["']`)),
        dependencies: uniqueNames(names).map((name) => ({ name, line: lineOfName(lines, name) })),
        startLine: null,
        workspaceRoot: false,
    }
}

function parseRequirements(rel: string, lines: string[]): Parsed {
    const dependencies: Dependency[] = []
    lines.forEach((raw, index) => {
        const line = raw.replace(/\s+#.*$/, '').trim()
        if (line === '' || line.startsWith('#') || line.startsWith('-')) return
        const match = REQUIREMENT_NAME.exec(line)
        if (match?.[1]) dependencies.push({ name: match[1], line: index + 1 })
    })
    return { ecosystem: 'pypi', rel, name: null, nameLine: null, dependencies, startLine: null, workspaceRoot: false }
}

function parseGo(rel: string, lines: string[]): Parsed {
    let module: string | null = null
    let moduleLine: number | null = null
    const dependencies: Dependency[] = []
    let inBlock = false
    lines.forEach((raw, index) => {
        const line = raw.replace(/\/\/.*$/, '').trim()
        const indirect = /\/\/\s*indirect\b/.test(raw)
        if (line === '') return
        if (inBlock) {
            if (line.startsWith(')')) inBlock = false
            else {
                const name = line.split(/\s+/)[0]
                if (name) dependencies.push(indirect ? { name, line: index + 1, indirect } : { name, line: index + 1 })
            }
            return
        }
        const moduleMatch = /^module\s+(\S+)/.exec(line)
        if (moduleMatch) {
            module = (moduleMatch[1] ?? '').replace(/^"|"$/g, '')
            moduleLine = index + 1
            return
        }
        if (/^require\s*\($/.test(line)) {
            inBlock = true
            return
        }
        const single = /^require\s+(\S+)\s+\S+/.exec(line)
        if (single?.[1]) dependencies.push(indirect ? { name: single[1], line: index + 1, indirect } : { name: single[1], line: index + 1 })
    })
    if (module === null) return { unparseable: 1 }
    const segments = (module as string).split('/')
    let last = segments[segments.length - 1] ?? ''
    if (/^v\d+$/.test(last) && segments.length > 1) last = segments[segments.length - 2] ?? last
    return { ecosystem: 'go', rel, name: last || null, nameLine: last ? moduleLine : null, dependencies, startLine: null, workspaceRoot: false }
}

function parsePom(rel: string, text: string): Parsed {
    if (!/<project[\s>]/.test(text)) return { unparseable: 1 }
    let cleaned = blank(text, /<!--[\s\S]*?-->/g)
    cleaned = blank(cleaned, /<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g)
    cleaned = blank(cleaned, /<build>[\s\S]*?<\/build>/g)
    cleaned = blank(cleaned, /<profiles>[\s\S]*?<\/profiles>/g)
    const dependencies: Dependency[] = []
    const lineAt = (offset: number) => cleaned.slice(0, offset).split('\n').length
    for (const block of cleaned.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
        const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(block[1] ?? '')
        if (!artifact?.[1]) continue
        const artifactOffset = (block.index ?? 0) + block[0].indexOf(artifact[0])
        dependencies.push({ name: artifact[1], line: lineAt(artifactOffset) })
    }
    // The Spring Boot plugin under `<build>` (not `<pluginManagement>`) packages a runnable jar.
    const noComments = blank(text, /<!--[\s\S]*?-->/g)
    const plugins = blank(noComments, /<pluginManagement>[\s\S]*?<\/pluginManagement>/g)
    const bootPlugin = /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.exec(plugins)
    const aggregator = /<packaging>\s*pom\s*<\/packaging>/.test(noComments)
    // The project's own artifactId: the first one outside its parent and its dependency lists.
    const outside = blank(blank(cleaned, /<parent>[\s\S]*?<\/parent>/g), /<dependencies>[\s\S]*?<\/dependencies>/g)
    const own = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(outside)
    const name = own?.[1] ?? null
    return {
        ecosystem: 'maven',
        rel,
        name,
        nameLine: own ? outside.slice(0, own.index).split('\n').length : null,
        dependencies,
        startLine: bootPlugin ? plugins.slice(0, bootPlugin.index).split('\n').length : null,
        workspaceRoot: false,
        aggregator,
        ...(bootPlugin ? { startTechnology: 'Spring Boot', startToken: 'spring-boot-maven-plugin' } : {}),
    }
}

const GRADLE_BOOT_PLUGIN = /(apply\s+plugin\s*:\s*|\bid\s*\(?\s*)["']org\.springframework\.boot["']/

function parseGradle(rel: string, lines: string[]): Parsed {
    const dependencies: Dependency[] = []
    // The Spring Boot plugin packages a runnable jar, as a start script does for npm.
    const bootLine = lineWhere(lines, GRADLE_BOOT_PLUGIN)
    lines.forEach((raw, index) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(raw)) return
        for (const match of raw.matchAll(/["']([\w.-]+):([\w.-]+)(?::[^"']*)?["']/g)) {
            if (match[2]) dependencies.push({ name: match[2], line: index + 1 })
        }
    })
    return {
        ecosystem: 'maven',
        rel,
        name: null,
        nameLine: null,
        dependencies,
        startLine: bootLine,
        workspaceRoot: false,
        ...(bootLine !== null ? { startTechnology: 'Spring Boot', startToken: 'org.springframework.boot' } : {}),
    }
}

function parseCargo(rel: string, text: string, lines: string[]): Parsed {
    let value: unknown
    try {
        value = parseToml(text)
    } catch (error) {
        if (error instanceof ParseError) return { unparseable: error.line }
        throw error
    }
    if (!isRecord(value)) return { unparseable: 1 }
    const pkg = isRecord(value.package) ? value.package : {}
    const name = typeof pkg.name === 'string' && pkg.name !== '' ? pkg.name : null
    const packageHeader = lineWhere(lines, /^\s*\[package\]\s*(#.*)?$/)
    // The lines after `from` (0-based) up to, not including, the next table header.
    const tableEnd = (from: number): number => {
        for (let i = from; i < lines.length; i++) if (/^\s*\[/.test(lines[i] ?? '')) return i
        return lines.length
    }
    const dependenciesHeader = lineWhere(lines, /^\s*\[dependencies\]\s*(#.*)?$/)
    const dependencies: Dependency[] = []
    if (isRecord(value.dependencies)) {
        for (const [alias, spec] of Object.entries(value.dependencies)) {
            const folded = escapeRegExp(alias)
            const renamed = isRecord(spec) && typeof spec.package === 'string' && spec.package !== '' ? spec.package : null
            let line: number | null = null
            if (dependenciesHeader !== null) {
                const end = tableEnd(dependenciesHeader)
                const found = lineWhere(lines.slice(0, end), new RegExp(`^\\s*${folded}\\s*[=.]`), dependenciesHeader)
                if (found !== null) line = found
            }
            if (line === null) {
                const tableHeader = lineWhere(lines, new RegExp(`^\\s*\\[dependencies\\.${folded}\\]`))
                if (tableHeader !== null) {
                    line = tableHeader
                    if (renamed !== null) {
                        const end = tableEnd(tableHeader)
                        line = lineWhere(lines.slice(0, end), /^\s*package\s*=/, tableHeader) ?? tableHeader
                    }
                }
            }
            dependencies.push({ name: renamed ?? alias, line: line ?? 1 })
        }
    }
    return {
        ecosystem: 'cargo',
        rel,
        name,
        nameLine: name === null ? null : lineWhere(lines, new RegExp(`^\\s*name\\s*=\\s*["']${escapeRegExp(name)}["']`), packageHeader ?? 0),
        dependencies,
        startLine: null,
        workspaceRoot: isRecord(value.workspace),
    }
}

function parseGemfile(rel: string, lines: string[]): Parsed {
    const dependencies: Dependency[] = []
    const seen = new Set<string>()
    lines.forEach((raw, index) => {
        const match = /^\s*gem\s*\(?\s*["']([^"']+)["']/.exec(raw)
        if (!match?.[1] || seen.has(match[1])) return
        seen.add(match[1])
        dependencies.push({ name: match[1], line: index + 1 })
    })
    return { ecosystem: 'rubygems', rel, name: null, nameLine: null, dependencies, startLine: null, workspaceRoot: false }
}

function parseComposer(rel: string, text: string, lines: string[]): Parsed {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch (error) {
        return { unparseable: jsonErrorLine(error, text) }
    }
    if (!isRecord(value)) return { unparseable: 1 }
    const dependencies: Dependency[] = []
    if (isRecord(value.require)) {
        for (const name of Object.keys(value.require)) {
            if (name === 'php') continue
            dependencies.push({ name, line: lineWhere(lines, new RegExp(`^\\s*"${escapeRegExp(name)}"\\s*:`)) ?? 1 })
        }
    }
    const name = typeof value.name === 'string' && value.name !== '' ? value.name : null
    return {
        ecosystem: 'composer',
        rel,
        name,
        nameLine: name === null ? null : lineWhere(lines, /^\s*"name"\s*:/),
        dependencies,
        startLine: null,
        workspaceRoot: false,
    }
}

function parseCsproj(rel: string, text: string): Parsed {
    const cleaned = blank(text, /<!--[\s\S]*?-->/g)
    const project = /<Project\b[^>]*>/.exec(cleaned)
    if (!project) return { unparseable: 1 }
    const lineAt = (offset: number) => cleaned.slice(0, offset).split('\n').length
    const dependencies: Dependency[] = []
    const sdk = /\bSdk\s*=\s*"([^"]+)"/.exec(project[0])
    if (sdk?.[1]) {
        const sdkName = sdk[1].split('/')[0] ?? sdk[1]
        dependencies.push({ name: sdkName, line: lineAt(project.index + sdk.index) })
    }
    for (const match of cleaned.matchAll(/<(?:PackageReference|FrameworkReference)\b[^>]*?\bInclude\s*=\s*"([^"]+)"/g)) {
        if (match[1]) dependencies.push({ name: match[1], line: lineAt((match.index ?? 0) + match[0].indexOf(match[1])) })
    }
    const name = path.posix.basename(rel).replace(/\.csproj$/i, '')
    return { ecosystem: 'nuget', rel, name, nameLine: null, dependencies, startLine: null, workspaceRoot: false }
}

interface DirState {
    name: string | null
    technology: string | null
    evidence: LineRef[]
    signals: ScanSignal[]
    isUnit: boolean
    manifests: Manifest[]
}

const SETTINGS_FILE = /^settings\.gradle(\.kts)?$/

/** The first line of a settings file in `dir` or above it that holds `name` as a whole token, outside a comment. */
function settingsLine(settings: Map<string, { rel: string; lines: string[] }>, dir: string, name: string): LineRef | null {
    const token = wholeToken(name)
    for (let at = dir; ; at = path.posix.dirname(at)) {
        const file = settings.get(at)
        if (file) {
            const index = file.lines.findIndex((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && token.test(line))
            if (index !== -1) return { path: file.rel, start_line: index + 1, end_line: index + 1 }
        }
        if (at === '.') return null
    }
}

/** Whether the settings file in `dir` includes other projects: its build file is then a multi-project root. */
function includesProjects(settings: Map<string, { rel: string; lines: string[] }>, dir: string): boolean {
    return settings.get(dir)?.lines.some((line) => /^\s*include\b/.test(line)) ?? false
}

export const readManifests: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const dirs = new Map<string, DirState>()
    const settings = new Map<string, { rel: string; lines: string[] }>()

    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
        if (SETTINGS_FILE.test(path.posix.basename(file.path))) {
            const dir = path.posix.dirname(file.path)
            if (settings.has(dir)) continue
            try {
                const text = await read(file.path)
                if (text === null) {
                    result.skipped.push({ path: file.path, reason: 'unreadable' })
                    continue
                }
                settings.set(dir, { rel: file.path, lines: text.split(/\r?\n/) })
            } catch (error) {
                result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            }
            continue
        }
        const kind = manifestKind(file.path)
        if (!kind) continue
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            const lines = text.split(/\r?\n/)
            let parsed: Parsed
            if (kind === 'npm') parsed = parseNpm(file.path, text, lines)
            else if (kind === 'pyproject') parsed = parsePyproject(file.path, text, lines)
            else if (kind === 'requirements') parsed = parseRequirements(file.path, lines)
            else if (kind === 'go') parsed = parseGo(file.path, lines)
            else if (kind === 'pom') parsed = parsePom(file.path, text)
            else if (kind === 'cargo') parsed = parseCargo(file.path, text, lines)
            else if (kind === 'gemfile') parsed = parseGemfile(file.path, lines)
            else if (kind === 'composer') parsed = parseComposer(file.path, text, lines)
            else if (kind === 'csproj') parsed = parseCsproj(file.path, text)
            else parsed = parseGradle(file.path, lines)
            if ('unparseable' in parsed) {
                result.skipped.push({ path: file.path, reason: 'unparseable', line: parsed.unparseable })
                continue
            }
            const dir = path.posix.dirname(file.path)
            const state = dirs.get(dir) ?? { name: null, technology: null, evidence: [], signals: [], isUnit: false, manifests: [] }
            state.manifests.push(parsed)
            dirs.set(dir, state)
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
        }
    }

    const thirdParty = new Map<string, ScanUnit>()
    for (const [, state] of dirs) {
        for (const manifest of state.manifests) {
            for (const dep of manifest.dependencies) {
                const service = matchDependency(manifest.ecosystem, dep.name)
                if (!service) continue
                const key = `third-party:${service.name}`
                const ref: LineRef = { path: manifest.rel, start_line: dep.line, end_line: dep.line, match: { token: dep.name, in: 'lines' } }
                const existing = thirdParty.get(key)
                if (existing) existing.evidence.push(ref)
                else {
                    thirdParty.set(key, {
                        key,
                        canonical_key: key,
                        identity: 'strong',
                        kind: 'external',
                        name: service.name,
                        technology: null,
                        state: 'observed',
                        source: SOURCE,
                        evidence: [ref],
                    })
                }
            }
        }
    }
    result.units.push(...thirdParty.values())

    for (const [dir, state] of dirs) {
        const key = `manifest:${dir}`
        // A line cited for a token other than the unit's name carries that token as its `match`.
        const ref = (rel: string, line: number, token?: string): LineRef =>
            token === undefined ? { path: rel, start_line: line, end_line: line } : { path: rel, start_line: line, end_line: line, match: { token, in: 'lines' } }
        for (const manifest of state.manifests) {
            if (state.name === null && manifest.name !== null) {
                state.name = manifest.name
                if (manifest.nameLine !== null) state.evidence.push(ref(manifest.rel, manifest.nameLine))
            }
            let frameworkFound = false
            for (const dep of manifest.dependencies) {
                const framework = frameworkFor(manifest.ecosystem, dep.name)
                if (framework) {
                    frameworkFound = true
                    // A gateway is built on a web framework, so it names the part whichever is listed first.
                    if (state.technology === null || (isGatewayTechnology(framework) && !isGatewayTechnology(state.technology))) state.technology = framework
                    state.evidence.push(ref(manifest.rel, dep.line, dep.name))
                }
            }
            if (manifest.aggregator || (manifestKind(manifest.rel) === 'gradle' && includesProjects(settings, dir))) continue
            const startsUnit = manifest.startLine !== null && !(manifest.workspaceRoot && !frameworkFound)
            if (startsUnit && manifest.startLine !== null) state.evidence.push(ref(manifest.rel, manifest.startLine, manifest.startToken))
            if (startsUnit && manifest.startTechnology !== undefined) state.technology ??= manifest.startTechnology
            if (frameworkFound || startsUnit) state.isUnit = true
        }
        if (!state.isUnit) continue
        if (state.name === null && dir !== '.' && state.manifests.some((manifest) => manifestKind(manifest.rel) === 'gradle')) {
            const line = settingsLine(settings, dir, path.posix.basename(dir))
            if (line) state.evidence.push(line)
        }

        const seen = new Set<string>()
        for (const manifest of state.manifests) {
            for (const dep of manifest.dependencies) {
                // A dependency that names a provider already has its connection, so it is not also a signal.
                if (!dep.indirect && matchDependency(manifest.ecosystem, dep.name)) continue
                const client = classifyDependency(manifest.ecosystem, dep.name)
                if (!client) continue
                const signalKey = `signal:${key}:dependency:${dep.name}`
                if (seen.has(signalKey)) continue
                seen.add(signalKey)
                state.signals.push({
                    key: signalKey,
                    from: key,
                    kind: 'dependency',
                    name: dep.name,
                    hint: client.technology,
                    evidence: [ref(manifest.rel, dep.line)],
                })
            }
        }
        const providers = new Set<string>()
        for (const manifest of state.manifests) {
            for (const dep of manifest.dependencies) {
                if (dep.indirect) continue
                const service = matchDependency(manifest.ecosystem, dep.name)
                if (!service || providers.has(service.name)) continue
                providers.add(service.name)
                const target = `third-party:${service.name}`
                result.connections.push({
                    key: `${key}->${target}`,
                    source: key,
                    target,
                    protocol: 'https',
                    evidence: [ref(manifest.rel, dep.line, dep.name)],
                })
            }
        }
        const unit: ScanUnit = {
            key,
            canonical_key: key,
            identity: 'weak',
            kind: state.technology !== null && isGatewayTechnology(state.technology) ? 'gateway' : 'service',
            name: state.name ?? (dir === '.' ? 'root' : path.posix.basename(dir)),
            technology: state.technology,
            state: 'declared',
            source: SOURCE,
            evidence: state.evidence,
        }
        result.units.push(unit)
        result.signals.push(...state.signals)
    }
    return result
}
