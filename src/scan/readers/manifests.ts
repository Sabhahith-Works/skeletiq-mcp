/**
 * Reads package manifests: `package.json`, `pyproject.toml`, `requirements*.txt`, `go.mod`,
 * `pom.xml` and `build.gradle(.kts)`. A directory is a unit, keyed `manifest:<dir>`, when a
 * manifest in it has a start script or depends on a server framework from
 * `FRAMEWORK_DEPENDENCIES`; a manifest with neither is a library and yields no unit. A client
 * library dependency is a `dependency` signal on the unit, never a unit or a store of its own.
 * A dependency that names a third-party service from `THIRD_PARTY_SERVICES` yields an `observed`
 * unit keyed `third-party:<service>`, whether or not its directory is a unit.
 * Lockfiles are not read.
 */

import path from 'node:path'

import { ParseError, parseToml } from '../parsers.js'
import { classifyDependency, frameworkFor, normalizeDependencyName } from '../rules/technologies.js'
import type { Ecosystem } from '../rules/technologies.js'
import { matchDependency } from '../rules/third-party.js'
import type { LineRef, ScanSignal, ScanUnit } from '../types.js'
import { emptyResult, errorCode, escapeRegExp, isRecord, jsonErrorLine } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'manifest'

interface Dependency {
    name: string
    line: number
}

interface Manifest {
    ecosystem: Ecosystem
    rel: string
    name: string | null
    dependencies: Dependency[]
    startLine: number | null
    /** A workspace root: its own start script does not make it a unit. */
    workspaceRoot: boolean
}

type Parsed = Manifest | { unparseable: number }

function manifestKind(rel: string): 'npm' | 'pyproject' | 'requirements' | 'go' | 'pom' | 'gradle' | null {
    const base = path.posix.basename(rel)
    if (base === 'package.json') return 'npm'
    if (base === 'pyproject.toml') return 'pyproject'
    if (/^requirements.*\.txt$/i.test(base)) return 'requirements'
    if (base === 'go.mod') return 'go'
    if (base === 'pom.xml') return 'pom'
    if (base === 'build.gradle' || base === 'build.gradle.kts') return 'gradle'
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
    return {
        ecosystem: 'npm',
        rel,
        name: typeof value.name === 'string' && value.name !== '' ? value.name : null,
        dependencies,
        startLine: hasStart ? (lineWhere(lines, /^\s*"start"\s*:/) ?? 1) : null,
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
    return {
        ecosystem: 'pypi',
        rel,
        name: declared && declared !== '' ? declared : null,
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
    return { ecosystem: 'pypi', rel, name: null, dependencies, startLine: null, workspaceRoot: false }
}

function parseGo(rel: string, lines: string[]): Parsed {
    let module: string | null = null
    const dependencies: Dependency[] = []
    let inBlock = false
    lines.forEach((raw, index) => {
        const line = raw.replace(/\/\/.*$/, '').trim()
        if (line === '') return
        if (inBlock) {
            if (line.startsWith(')')) inBlock = false
            else {
                const name = line.split(/\s+/)[0]
                if (name) dependencies.push({ name, line: index + 1 })
            }
            return
        }
        const moduleMatch = /^module\s+(\S+)/.exec(line)
        if (moduleMatch) {
            module = (moduleMatch[1] ?? '').replace(/^"|"$/g, '')
            return
        }
        if (/^require\s*\($/.test(line)) {
            inBlock = true
            return
        }
        const single = /^require\s+(\S+)\s+\S+/.exec(line)
        if (single?.[1]) dependencies.push({ name: single[1], line: index + 1 })
    })
    if (module === null) return { unparseable: 1 }
    const segments = (module as string).split('/')
    let last = segments[segments.length - 1] ?? ''
    if (/^v\d+$/.test(last) && segments.length > 1) last = segments[segments.length - 2] ?? last
    return { ecosystem: 'go', rel, name: last || null, dependencies, startLine: null, workspaceRoot: false }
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
    return { ecosystem: 'maven', rel, name: null, dependencies, startLine: null, workspaceRoot: false }
}

function parseGradle(rel: string, lines: string[]): Parsed {
    const dependencies: Dependency[] = []
    lines.forEach((raw, index) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(raw)) return
        for (const match of raw.matchAll(/["']([\w.-]+):([\w.-]+)(?::[^"']*)?["']/g)) {
            if (match[2]) dependencies.push({ name: match[2], line: index + 1 })
        }
    })
    return { ecosystem: 'maven', rel, name: null, dependencies, startLine: null, workspaceRoot: false }
}

interface DirState {
    name: string | null
    technology: string | null
    evidence: LineRef[]
    signals: ScanSignal[]
    isUnit: boolean
    manifests: Manifest[]
}

export const readManifests: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const dirs = new Map<string, DirState>()

    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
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
                const ref: LineRef = { path: manifest.rel, start_line: dep.line, end_line: dep.line }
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
        const ref = (rel: string, line: number): LineRef => ({ path: rel, start_line: line, end_line: line })
        for (const manifest of state.manifests) {
            state.name ??= manifest.name
            let frameworkFound = false
            for (const dep of manifest.dependencies) {
                const framework = frameworkFor(manifest.ecosystem, dep.name)
                if (framework) {
                    frameworkFound = true
                    state.technology ??= framework
                    state.evidence.push(ref(manifest.rel, dep.line))
                }
            }
            const startsUnit = manifest.startLine !== null && !(manifest.workspaceRoot && !frameworkFound)
            if (startsUnit && manifest.startLine !== null) state.evidence.push(ref(manifest.rel, manifest.startLine))
            if (frameworkFound || startsUnit) state.isUnit = true
        }
        if (!state.isUnit) continue

        const seen = new Set<string>()
        for (const manifest of state.manifests) {
            for (const dep of manifest.dependencies) {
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
        const unit: ScanUnit = {
            key,
            canonical_key: key,
            identity: 'weak',
            kind: 'service',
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
