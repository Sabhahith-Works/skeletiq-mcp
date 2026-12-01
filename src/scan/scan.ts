/**
 * One fact sheet per repository.
 *
 * `scanRepo` walks the repo, runs every reader, merges the units that describe one deployable,
 * and returns a sheet whose lists are sorted by key. Nothing in it depends on the clock, the
 * machine or the order files were read in, so the same commit gives the same sheet.
 *
 * The scan starts no process and sends nothing: it only reads files under the repo root.
 */

import path from 'node:path'

import { readRepoRef } from './git.js'
import { ParseError, parseYamlDocuments } from './parsers.js'
import { readCompose } from './readers/compose.js'
import { readDockerfiles } from './readers/dockerfile.js'
import { readEnvNames } from './readers/env.js'
import { readKubernetes } from './readers/kubernetes.js'
import { readManifests } from './readers/manifests.js'
import { readOpenApi } from './readers/openapi.js'
import { emptyResult, errorCode, isRecord, type Reader, type ReaderResult } from './readers/reader.js'
import { IMAGE_RULES } from './rules/technologies.js'
import { canonicalKey } from './keys.js'
import {
    IMPORT_SCHEMA_VERSION,
    type ApiSpec,
    type FactSheet,
    type LineRef,
    type ScanConnection,
    type ScanSignal,
    type ScanUnit,
    type SkippedPath,
} from './types.js'
import { isEnvTemplate, readRepoFile, walkRepo, type WalkedFile } from './walk.js'

export interface ScanOptions {
    scopePath?: string
}

/** A reader, its name for the log, and which walked files it would have read. */
export interface NamedReader {
    name: string
    run: Reader
    owns: (rel: string) => boolean
}

const base = (rel: string) => path.posix.basename(rel)
const isYaml = (rel: string) => /\.ya?ml$/i.test(rel)

export const READERS: NamedReader[] = [
    { name: 'compose', run: readCompose, owns: (rel) => /^(docker-)?compose.*\.ya?ml$/i.test(base(rel)) },
    { name: 'dockerfile', run: readDockerfiles, owns: (rel) => base(rel).startsWith('Dockerfile') },
    { name: 'kubernetes', run: readKubernetes, owns: isYaml },
    {
        name: 'manifests',
        run: readManifests,
        owns: (rel) =>
            /^(package\.json|pyproject\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|requirements.*\.txt)$/i.test(base(rel)),
    },
    { name: 'env', run: readEnvNames, owns: isEnvTemplate },
    { name: 'openapi', run: readOpenApi, owns: (rel) => /\.(json|ya?ml)$/i.test(rel) },
]

const IMAGE_TECHNOLOGIES = new Set(IMAGE_RULES.map((rule) => rule.technology))

function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

function compareRefs(a: LineRef, b: LineRef): number {
    return compare(a.path, b.path) || a.start_line - b.start_line || a.end_line - b.end_line
}

/** `refs` followed by `more` in sorted order, each span once. */
function joinEvidence(refs: LineRef[], more: LineRef[]): LineRef[] {
    const seen = new Set<string>()
    const out: LineRef[] = []
    const add = (ref: LineRef) => {
        const id = `${ref.path}:${ref.start_line}:${ref.end_line}`
        if (seen.has(id)) return
        seen.add(id)
        out.push({ path: ref.path, start_line: ref.start_line, end_line: ref.end_line })
    }
    refs.forEach(add)
    ;[...more].sort(compareRefs).forEach(add)
    return out
}

/** The directories of compose services' `build` contexts, by service unit key. */
async function buildContexts(files: WalkedFile[], read: (rel: string) => Promise<string | null>) {
    const contexts = new Map<string, string[]>()
    for (const file of files) {
        if (!READERS[0]?.owns(file.path)) continue
        try {
            const text = await read(file.path)
            if (text === null) continue
            for (const doc of parseYamlDocuments(text)) {
                if (!isRecord(doc.value) || !isRecord(doc.value.services)) continue
                for (const [name, service] of Object.entries(doc.value.services)) {
                    if (!isRecord(service)) continue
                    const build = service.build
                    const context = typeof build === 'string' ? build : isRecord(build) ? build.context : undefined
                    if (typeof context !== 'string' || context === '' || /^[a-z][a-z0-9+.-]*:\/\/|^git@/i.test(context)) continue
                    const dir = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), context))
                    if (dir.startsWith('..')) continue
                    const list = contexts.get(`compose:${name}`) ?? []
                    list.push(dir)
                    contexts.set(`compose:${name}`, list)
                }
            }
        } catch (error) {
            if (!(error instanceof ParseError)) throw error
        }
    }
    return contexts
}

function dedupeByKey<T extends { key: string; evidence: LineRef[] }>(items: T[]): T[] {
    const byKey = new Map<string, T>()
    for (const item of items) {
        const known = byKey.get(item.key)
        if (known) known.evidence = joinEvidence(known.evidence, item.evidence)
        else byKey.set(item.key, { ...item, evidence: joinEvidence([], item.evidence) })
    }
    return [...byKey.values()]
}

/** Folds the units one deployable is spread over into the first of them. */
function foldGroup(group: ScanUnit[]): ScanUnit {
    const [primary, ...rest] = group
    if (!primary) throw new Error('empty unit group')
    let evidence = primary.evidence
    for (const unit of rest) evidence = joinEvidence(evidence, unit.evidence)

    // An image the rule table knows beats a manifest's framework; a framework beats a bare image name.
    const imageUnit = group.find((unit) => unit.technology !== null && IMAGE_TECHNOLOGIES.has(unit.technology))
    const manifestUnit = group.find((unit) => unit.key.startsWith('manifest:') && unit.technology !== null)
    const technology =
        imageUnit?.technology ?? manifestUnit?.technology ?? group.find((unit) => unit.technology !== null)?.technology ?? null
    return { ...primary, kind: imageUnit?.kind ?? primary.kind, technology, evidence }
}

function mergeUnits(units: ScanUnit[], contexts: Map<string, string[]>): { units: ScanUnit[]; remap: Map<string, string> } {
    const byKey = new Map(units.map((unit) => [unit.key, unit]))
    const remap = new Map<string, string>()
    const groups = new Map<string, ScanUnit[]>()
    for (const composeKey of [...contexts.keys()].sort()) {
        const compose = byKey.get(composeKey)
        if (!compose) continue
        const group = groups.get(composeKey) ?? [compose]
        for (const dir of [...(contexts.get(composeKey) ?? [])].sort()) {
            for (const prefix of ['dockerfile', 'manifest']) {
                const key = `${prefix}:${dir}`
                const unit = byKey.get(key)
                if (!unit || remap.has(key)) continue
                remap.set(key, composeKey)
                group.push(unit)
            }
        }
        groups.set(composeKey, group)
    }
    const merged: ScanUnit[] = []
    for (const unit of units) {
        if (remap.has(unit.key)) continue
        const group = groups.get(unit.key)
        merged.push(group ? foldGroup(group) : unit)
    }
    return { units: merged, remap }
}

function directoriesOf(unit: ScanUnit): string[] {
    return [...new Set(unit.evidence.map((ref) => path.posix.dirname(ref.path)))]
}

function depth(dir: string): number {
    return dir === '.' ? 0 : dir.split('/').length
}

function holds(dir: string, file: string): boolean {
    return dir === '.' || file === dir || file.startsWith(`${dir}/`)
}

/** The key of the unit with the deepest directory holding the spec; ties go to the lower key. */
function unitForSpec(spec: ApiSpec, units: ScanUnit[]): string | null {
    const dir = path.posix.dirname(spec.path)
    let best: { key: string; depth: number } | null = null
    for (const unit of units) {
        if (unit.kind === 'external') continue
        for (const candidate of directoriesOf(unit)) {
            if (!holds(candidate, dir)) continue
            const d = depth(candidate)
            if (best === null || d > best.depth || (d === best.depth && unit.key < best.key)) {
                best = { key: unit.key, depth: d }
            }
        }
    }
    return best?.key ?? null
}

export async function scanRepo(root: string, options: ScanOptions = {}): Promise<FactSheet> {
    return scanWith(root, options, READERS)
}

/** `scanRepo` with the readers chosen by the caller. */
export async function scanWith(root: string, options: ScanOptions, readers: NamedReader[]): Promise<FactSheet> {
    const walk = await walkRepo(root, options.scopePath === undefined ? {} : { scopePath: options.scopePath })
    const read = (rel: string) => readRepoFile(root, rel)

    const results: ReaderResult[] = []
    const skipped: SkippedPath[] = walk.skipped.map((entry) => ({ path: entry.path, reason: entry.reason }))
    for (const reader of readers) {
        try {
            results.push(await reader.run(walk.files, read))
        } catch (error) {
            process.stderr.write(`skeletiq-mcp: scan reader ${reader.name} failed (${errorCode(error)})\n`)
            results.push(emptyResult())
            for (const file of walk.files) {
                if (reader.owns(file.path)) skipped.push({ path: file.path, reason: 'reader_failed' })
            }
        }
    }
    for (const result of results) {
        for (const entry of result.skipped) skipped.push({ path: entry.path, reason: entry.reason })
    }

    const contexts = await buildContexts(walk.files, read)
    const { units: mergedUnits, remap } = mergeUnits(
        dedupeByKey(results.flatMap((result) => result.units)),
        contexts,
    )
    const units = mergedUnits
        .map((unit) => ({ ...unit, ...canonicalKey(unit) }))
        .sort((a, b) => compare(a.key, b.key))
    const mapped = (key: string) => remap.get(key) ?? key

    const connections: ScanConnection[] = dedupeByKey(
        results.flatMap((result) => result.connections).map((c) => ({ ...c, source: mapped(c.source), target: mapped(c.target) })),
    )
        .filter((c) => c.source !== c.target)
        .sort((a, b) => compare(a.key, b.key))
    const signals: ScanSignal[] = dedupeByKey(
        results.flatMap((result) => result.signals).map((s) => ({ ...s, from: mapped(s.from) })),
    ).sort((a, b) => compare(a.key, b.key))

    const apiSpecs = results
        .flatMap((result) => result.apiSpecs ?? [])
        .map((spec) => ({ ...spec, unit_key: unitForSpec(spec, units) }))
        .sort((a, b) => compare(a.path, b.path))

    const seen = new Set<string>()
    const skippedList: SkippedPath[] = []
    for (const entry of skipped) {
        const id = `${entry.path}\0${entry.reason}`
        if (seen.has(id)) continue
        seen.add(id)
        skippedList.push({ path: entry.path, reason: entry.reason })
    }
    skippedList.sort((a, b) => compare(a.path, b.path) || compare(a.reason, b.reason))
    const skippedCounts: Record<string, number> = {}
    for (const entry of skippedList) skippedCounts[entry.reason] = (skippedCounts[entry.reason] ?? 0) + 1

    const envNames = [...new Set(results.flatMap((result) => result.envNames))].sort(compare)

    return {
        schema_version: IMPORT_SCHEMA_VERSION,
        repo: await readRepoRef(root, options.scopePath),
        units,
        connections,
        signals,
        env_names: envNames,
        api_specs: apiSpecs,
        skipped: skippedList,
        skipped_counts: Object.fromEntries(Object.entries(skippedCounts).sort(([a], [b]) => compare(a, b))),
        truncated: walk.truncated,
    }
}
