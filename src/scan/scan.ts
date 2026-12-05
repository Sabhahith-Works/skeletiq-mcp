/**
 * One fact sheet per repository.
 *
 * `scanRepo` walks the repo, runs every reader, merges the units that describe one deployable,
 * and returns a sheet whose lists are sorted by key. Unless the scan passes its time limit,
 * nothing in it depends on the clock, the machine or the order files were read in, so the same
 * commit gives the same sheet.
 *
 * The scan starts no process and sends nothing: it only reads files under the repo root.
 */

import path from 'node:path'

import { readRepoRef } from './git.js'
import { ParseError, parseYamlDocuments } from './parsers.js'
import { composeServices, readCompose } from './readers/compose.js'
import { readDockerfiles } from './readers/dockerfile.js'
import { readEnvNames } from './readers/env.js'
import { isHelmFile, readHelm } from './readers/helm.js'
import { readKubernetes } from './readers/kubernetes.js'
import { isServerlessFile, readServerless } from './readers/serverless.js'
import { isPlatformFile, readPlatformFiles } from './readers/platform.js'
import { SERVER_TECHNOLOGIES, readTerraform } from './readers/terraform.js'
import { readManifests } from './readers/manifests.js'
import { readOpenApi } from './readers/openapi.js'
import {
    NAMED_TARGET_PREFIX,
    deepestHolder,
    depth,
    emptyResult,
    errorCode,
    holds,
    isRecord,
    type Reader,
    type ReaderResult,
} from './readers/reader.js'
import { isSpringConfig, readSpringConfig } from './readers/spring.js'
import { IMAGE_RULES } from './rules/technologies.js'
import { checkCitation } from './anchor.js'
import { canonicalKey, composeFolder, composeKey, normalizeName } from './keys.js'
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
import { SCAN_DEADLINE_MS } from './limits.js'
import { isEnvTemplate, readRepoFile, walkRepo, type WalkedFile } from './walk.js'

export interface ScanOptions {
    scopePath?: string
    /** Repo-relative paths the lockfile cites; an oversized file among them counts as a read error. */
    citedPaths?: ReadonlySet<string>
    /** The clock the walk and the file reads check against the scan's time limit; defaults to `Date.now`. */
    now?: () => number
}

/** Thrown by the file reader a scan hands out once the scan has run past its time limit. */
export class DeadlineError extends Error {
    constructor() {
        super('scan deadline passed')
        this.name = 'DeadlineError'
    }
}

/** A reader, its name for the log, and which walked files it would have read. */
export interface NamedReader {
    name: string
    run: Reader
    owns: (rel: string) => boolean
    /** True when the reader owns files by extension alone, so owning a file says nothing about its name. */
    catchAll?: boolean
}

const base = (rel: string) => path.posix.basename(rel)
const isYaml = (rel: string) => /\.ya?ml$/i.test(rel)

export const READERS: NamedReader[] = [
    { name: 'compose', run: readCompose, owns: (rel) => /^(docker-)?compose.*\.ya?ml$/i.test(base(rel)) },
    { name: 'dockerfile', run: readDockerfiles, owns: (rel) => base(rel).startsWith('Dockerfile') },
    { name: 'serverless', run: readServerless, owns: isServerlessFile },
    { name: 'helm', run: readHelm, owns: isHelmFile },
    { name: 'kubernetes', run: readKubernetes, owns: isYaml, catchAll: true },
    {
        name: 'manifests',
        run: readManifests,
        owns: (rel) =>
            /^(package\.json|pyproject\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|requirements.*\.txt|Cargo\.toml|Gemfile|composer\.json|.+\.csproj)$/i.test(base(rel)),
    },
    { name: 'env', run: readEnvNames, owns: isEnvTemplate },
    { name: 'spring', run: readSpringConfig, owns: isSpringConfig },
    { name: 'openapi', run: readOpenApi, owns: (rel) => /\.(json|ya?ml)$/i.test(rel), catchAll: true },
    { name: 'terraform', run: readTerraform, owns: (rel) => /\.tf$/i.test(rel) },
    { name: 'platform', run: readPlatformFiles, owns: isPlatformFile },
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
        out.push(
            ref.match === undefined
                ? { path: ref.path, start_line: ref.start_line, end_line: ref.end_line }
                : { path: ref.path, start_line: ref.start_line, end_line: ref.end_line, match: { token: ref.match.token, in: ref.match.in } },
        )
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
                const found = composeServices(doc.value)
                if (!found) continue
                for (const [name, service] of Object.entries(found.services)) {
                    if (!isRecord(service)) continue
                    const build = service.build
                    const context = typeof build === 'string' ? build : isRecord(build) ? build.context : undefined
                    if (typeof context !== 'string' || context === '' || /^[a-z][a-z0-9+.-]*:\/\/|^git@/i.test(context)) continue
                    const dir = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), context))
                    if (dir.startsWith('..')) continue
                    const unitKey = composeKey(path.posix.dirname(file.path), name)
                    const list = contexts.get(unitKey) ?? []
                    list.push(dir)
                    // A `dockerfile` path is relative to the context; its directory is the Dockerfile unit's.
                    const dockerfile = isRecord(build) ? build.dockerfile : undefined
                    if (typeof dockerfile === 'string' && dockerfile !== '' && !path.posix.isAbsolute(dockerfile)) {
                        const dockerDir = path.posix.dirname(path.posix.normalize(path.posix.join(dir, dockerfile)))
                        if (!dockerDir.startsWith('..') && !list.includes(dockerDir)) list.push(dockerDir)
                    }
                    contexts.set(unitKey, list)
                }
            }
        } catch (error) {
            if (!(error instanceof ParseError) && !(error instanceof DeadlineError)) throw error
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

/** Whether a unit key comes from a compose service or a Kubernetes workload. */
const isDeployment = (key: string) => key.startsWith('compose:') || key.startsWith('k8s:')

/**
 * The last path segment of the image a compose or Kubernetes unit runs, normalized, or '' when the
 * rule table named the image. Those readers set `technology` to the image name when the table
 * does not know it, so `acme/billing-api:1.2` gives `billingapi`.
 */
function imageBase(unit: ScanUnit): string {
    if (unit.technology === null || IMAGE_TECHNOLOGIES.has(unit.technology)) return ''
    return normalizeName(unit.technology.split('/').pop() ?? '')
}

/**
 * Folds the units that describe one deployable into one, in three passes:
 *
 * 1. A compose service takes the Dockerfile and manifest units of its `build` context directories;
 *    a platform unit takes those of the folders in its reader's `takes`. A folder a compose service
 *    already took stays with that service.
 * 2. A Dockerfile unit left over joins the manifest unit of the deepest directory that holds it.
 * 3. A Dockerfile, manifest or Spring config unit left over joins the compose or Kubernetes unit
 *    with the same name (by `normalizeName`), or else the one whose image is named like it; the
 *    lowest key when there are several. When compose files of more than one folder define a service
 *    of that name, it joins the one whose folder is the deepest that holds the unit's own folder, and
 *    none when no such folder holds it.
 */
function mergeUnits(units: ScanUnit[], contexts: Map<string, string[]>): { units: ScanUnit[]; remap: Map<string, string> } {
    const byKey = new Map(units.map((unit) => [unit.key, unit]))
    const remap = new Map<string, string>()
    const groups = new Map<string, ScanUnit[]>()
    const resolve = (key: string) => remap.get(key) ?? key
    const join = (targetKey: string, sourceKey: string) => {
        const target = resolve(targetKey)
        const source = byKey.get(sourceKey)
        const primary = byKey.get(target)
        if (!source || !primary || target === sourceKey || remap.has(sourceKey)) return
        const moving = groups.get(sourceKey) ?? [source]
        groups.delete(sourceKey)
        for (const unit of moving) remap.set(unit.key, target)
        groups.set(target, [...(groups.get(target) ?? [primary]), ...moving])
    }

    for (const composeKey of [...contexts.keys()].sort()) {
        if (!byKey.has(composeKey)) continue
        if (!groups.has(composeKey)) groups.set(composeKey, [byKey.get(composeKey) as ScanUnit])
        for (const dir of [...(contexts.get(composeKey) ?? [])].sort()) {
            for (const prefix of ['dockerfile', 'manifest']) join(composeKey, `${prefix}:${dir}`)
        }
    }

    const sortedKeys = [...byKey.keys()].sort(compare)
    const manifestDirs = sortedKeys.filter((key) => key.startsWith('manifest:')).map((key) => key.slice('manifest:'.length))
    for (const key of sortedKeys) {
        if (!key.startsWith('dockerfile:') || remap.has(key)) continue
        const best = deepestHolder(manifestDirs, key.slice('dockerfile:'.length))
        if (best !== null) join(`manifest:${best}`, key)
    }

    const byName = new Map<string, string>()
    const byImage = new Map<string, string>()
    // The compose units of each name, by their folder.
    const composeByName = new Map<string, Map<string, string>>()
    for (const key of sortedKeys) {
        if (!isDeployment(key)) continue
        const unit = byKey.get(key) as ScanUnit
        const name = normalizeName(unit.name)
        if (name !== '' && !byName.has(name)) byName.set(name, key)
        const image = imageBase(unit)
        if (image !== '' && !byImage.has(image)) byImage.set(image, key)
        const folder = composeFolder(unit)
        if (name === '' || folder === null) continue
        const folders = composeByName.get(name) ?? new Map<string, string>()
        if (!folders.has(folder)) folders.set(folder, key)
        composeByName.set(name, folders)
    }
    for (const key of sortedKeys) {
        if (!(key.startsWith('dockerfile:') || key.startsWith('manifest:') || key.startsWith('spring:')) || remap.has(key)) continue
        const unit = byKey.get(key) as ScanUnit
        const name = normalizeName(unit.name)
        const folders = composeByName.get(name)
        let target: string | undefined
        if (folders !== undefined && folders.size > 1) {
            const own = path.posix.dirname(unit.evidence[0]?.path ?? '.')
            const nearest = deepestHolder([...folders.keys()], own)
            target = nearest === null ? undefined : folders.get(nearest)
        } else target = byName.get(name) ?? byImage.get(name)
        if (target !== undefined) join(target, key)
    }

    const merged: ScanUnit[] = []
    for (const unit of units) {
        if (remap.has(unit.key)) continue
        const group = groups.get(unit.key)
        merged.push(group ? foldGroup(group) : unit)
    }
    return { units: merged, remap }
}

/**
 * When the repo declares how it deploys (any compose service or Kubernetes workload), a manifest
 * unit that none of them builds or runs is `observed`: the manifest states a runnable package, not
 * a deployed part.
 */
function markUndeployed(units: ScanUnit[]): ScanUnit[] {
    if (!units.some((unit) => isDeployment(unit.key))) return units
    return units.map((unit) => (unit.key.startsWith('manifest:') ? { ...unit, state: 'observed' } : unit))
}

/**
 * Keeps the citations of each unit that pass `checkCitation`: against the token a reader matched
 * (`match`), or against the unit's name when the citation has none. A unit with no citation that
 * holds its name (one with no `match`) is `observed`: no file states that name, the scan inferred
 * it. A unit none of whose citations pass keeps them all.
 */
async function citeByName(root: string, units: ScanUnit[]): Promise<ScanUnit[]> {
    const out: ScanUnit[] = []
    for (const unit of units) {
        const holding: LineRef[] = []
        let named = false
        for (const ref of unit.evidence) {
            if ((await checkCitation(root, ref, unit.name)).status !== 'verified') continue
            holding.push(ref)
            if (ref.match === undefined) named = true
        }
        const evidence = holding.length > 0 ? holding : unit.evidence
        out.push(named ? { ...unit, evidence } : { ...unit, evidence, state: 'observed' })
    }
    return out
}

function directoriesOf(unit: ScanUnit): string[] {
    return [...new Set(unit.evidence.map((ref) => path.posix.dirname(ref.path)))]
}

/**
 * The key of the unit with the deepest directory holding the spec; ties go to the lower key. A
 * unit's directories are those of all its citations before `citeByName` kept the named ones.
 */
function unitForSpec(spec: ApiSpec, units: ScanUnit[], directories: Map<string, string[]>): string | null {
    const dir = path.posix.dirname(spec.path)
    let best: { key: string; depth: number } | null = null
    for (const unit of units) {
        if (unit.kind === 'external') continue
        for (const candidate of directories.get(unit.key) ?? directoriesOf(unit)) {
            if (!holds(candidate, dir)) continue
            const d = depth(candidate)
            if (best === null || d > best.depth || (d === best.depth && unit.key < best.key)) {
                best = { key: unit.key, depth: d }
            }
        }
    }
    return best?.key ?? null
}

/**
 * The connections from a scan's only service to the outside services an env template names.
 *
 * Applies when exactly one unit is a `service` or `gateway`, cloud servers aside. Each `external`
 * unit that no connection touches and that an env template names, in `root` (the folder the scan
 * started in) or in one of the service's own directories, gets one `https` connection citing the
 * template's lines.
 */
function linkLoneService(
    units: ScanUnit[],
    connections: ScanConnection[],
    directories: Map<string, string[]>,
    root: string,
): ScanConnection[] {
    const services = units.filter(
        (unit) => (unit.kind === 'service' || unit.kind === 'gateway') && !(unit.technology !== null && SERVER_TECHNOLOGIES.has(unit.technology)),
    )
    const [service] = services
    if (service === undefined || services.length > 1) return []
    const folders = new Set([root, ...(directories.get(service.key) ?? directoriesOf(service))])
    const linked = new Set(connections.flatMap((c) => [c.source, c.target]))
    const added: ScanConnection[] = []
    for (const unit of units) {
        if (unit.kind !== 'external' || linked.has(unit.key)) continue
        const lines = unit.evidence.filter((ref) => isEnvTemplate(ref.path) && folders.has(path.posix.dirname(ref.path)))
        if (lines.length === 0) continue
        added.push({
            key: `${service.key}->${unit.key}`,
            source: service.key,
            target: unit.key,
            protocol: 'https',
            evidence: joinEvidence([], lines),
        })
    }
    return added
}

/** The scope path relative to `root`, with `/` separators; `null` for the whole repo. */
export function scopeKey(root: string, scopePath: string | undefined): string | null {
    const scoped = path.relative(root, path.resolve(root, scopePath ?? '')).split(path.sep).join('/')
    return scoped === '' ? null : scoped
}

export async function scanRepo(root: string, options: ScanOptions = {}): Promise<FactSheet> {
    return scanWith(root, options, READERS)
}

/** Files that mark infrastructure written as a program, which no reader parses. */
const CODE_INFRA_FILES = ['cdk.json', 'Pulumi.yaml']

/** `scanRepo` with the readers chosen by the caller. */
export async function scanWith(root: string, options: ScanOptions, readers: NamedReader[]): Promise<FactSheet> {
    const isReadError = (rel: string) =>
        readers.some((reader) => !reader.catchAll && reader.owns(rel)) || (options.citedPaths?.has(rel) ?? false)
    const repo = await readRepoRef(root, options.scopePath)
    const now = options.now ?? Date.now
    const started = now()
    const walk = await walkRepo(root, {
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.scopePath === undefined ? {} : { scopePath: options.scopePath }),
        isReadError,
    })
    const refused = new Set<string>()
    const read = async (rel: string) => {
        if (now() - started > SCAN_DEADLINE_MS) {
            refused.add(rel)
            throw new DeadlineError()
        }
        return readRepoFile(root, rel)
    }

    const results: ReaderResult[] = []
    const skipped: SkippedPath[] = walk.skipped.map((entry) => ({ path: entry.path, reason: entry.reason }))
    for (const reader of readers) {
        try {
            results.push(await reader.run(walk.files, read, { repoName: repo.name }))
        } catch (error) {
            process.stderr.write(`skeletiq-mcp: scan reader ${reader.name} failed (${errorCode(error)})\n`)
            results.push(emptyResult())
            const cut = error instanceof DeadlineError
            for (const file of walk.files) {
                if (!reader.owns(file.path)) continue
                if (cut) refused.add(file.path)
                else skipped.push({ path: file.path, reason: 'reader_failed' })
            }
        }
    }
    for (const result of results) {
        for (const entry of result.skipped) skipped.push({ path: entry.path, reason: entry.reason })
    }
    const charts = results.flatMap((result) => result.renderedBy ?? [])
    if (charts.length > 0) {
        for (let i = skipped.length - 1; i >= 0; i--) {
            const entry = skipped[i]!
            if (entry.reason === 'unrendered' && charts.some((dir) => holds(dir, entry.path))) skipped.splice(i, 1)
        }
    }

    const contexts = refused.size > 0 ? new Map<string, string[]>() : await buildContexts(walk.files, read)
    if (refused.size > 0) {
        for (let i = skipped.length - 1; i >= 0; i--) {
            if (refused.has(skipped[i]!.path)) skipped.splice(i, 1)
        }
        for (const rel of refused) skipped.push({ path: rel, reason: 'deadline' })
    }
    for (const result of results) {
        for (const [unitKey, folders] of Object.entries(result.takes ?? {})) {
            const list = contexts.get(unitKey) ?? []
            for (const folder of folders) if (!list.includes(folder)) list.push(folder)
            contexts.set(unitKey, list)
        }
    }
    const { units: mergedUnits, remap } = mergeUnits(
        dedupeByKey(results.flatMap((result) => result.units)),
        contexts,
    )
    const directories = new Map(mergedUnits.map((unit) => [unit.key, directoriesOf(unit)]))
    const units = (await citeByName(root, markUndeployed(mergedUnits)))
        .map((unit) => (unit.source === 'terraform' || (unit.source === 'helm' && unit.identity === 'weak') ? unit : { ...unit, ...canonicalKey(unit) }))
        .sort((a, b) => compare(a.key, b.key))
    const mapped = (key: string) => remap.get(key) ?? key
    // A `name:<host>` target is the unit with that name (the lowest key); a connection whose ends
    // are not both units is dropped.
    const unitKeys = new Set(units.map((unit) => unit.key))
    const keyByName = new Map<string, string>()
    for (const unit of units) {
        const name = normalizeName(unit.name)
        if (unit.kind !== 'external' && name !== '' && !keyByName.has(name)) keyByName.set(name, unit.key)
    }
    const end = (key: string) =>
        key.startsWith(NAMED_TARGET_PREFIX) ? (keyByName.get(normalizeName(key.slice(NAMED_TARGET_PREFIX.length))) ?? key) : mapped(key)

    const connections: ScanConnection[] = dedupeByKey(
        results.flatMap((result) => result.connections).map((c) => ({ ...c, source: end(c.source), target: end(c.target) })),
    ).filter((c) => c.source !== c.target && unitKeys.has(c.source) && unitKeys.has(c.target))
    const truncated = walk.truncated || refused.size > 0
    if (!truncated) {
        // A cut-short scan may have missed a second service.
        connections.push(...linkLoneService(units, connections, directories, scopeKey(root, options.scopePath) ?? '.'))
    }
    connections.sort((a, b) => compare(a.key, b.key))
    const signals: ScanSignal[] = dedupeByKey(
        results.flatMap((result) => result.signals).map((s) => ({ ...s, from: mapped(s.from) })),
    ).sort((a, b) => compare(a.key, b.key))

    const apiSpecs = results
        .flatMap((result) => result.apiSpecs ?? [])
        .map((spec) => ({ ...spec, unit_key: unitForSpec(spec, units, directories) }))
        .sort((a, b) => compare(a.path, b.path))

    const seen = new Set<string>()
    const skippedList: SkippedPath[] = []
    for (const entry of skipped) {
        // One entry per secret-named file, names withheld, so the path cannot tell them apart.
        if (entry.reason !== 'secret_file') {
            const id = `${entry.path}\0${entry.reason}`
            if (seen.has(id)) continue
            seen.add(id)
        }
        skippedList.push({ path: entry.path, reason: entry.reason })
    }
    skippedList.sort((a, b) => compare(a.path, b.path) || compare(a.reason, b.reason))
    const skippedCounts: Record<string, number> = {}
    for (const entry of skippedList) skippedCounts[entry.reason] = (skippedCounts[entry.reason] ?? 0) + 1

    const envNames = [...new Set(results.flatMap((result) => result.envNames))].sort(compare)

    const notes: string[] = []
    for (const name of CODE_INFRA_FILES) {
        const found = walk.files.find((file) => file.path === name || file.path.endsWith(`/${name}`))
        if (found !== undefined) {
            notes.push(
                `Infrastructure here is defined in code (${found.path}), which the scan does not read. ` +
                    'Parts it defines are missing from this scan; describe them to your agent or add them in the review.',
            )
        }
    }

    return {
        schema_version: IMPORT_SCHEMA_VERSION,
        repo,
        units,
        connections,
        signals,
        env_names: envNames,
        api_specs: apiSpecs,
        skipped: skippedList,
        skipped_counts: Object.fromEntries(Object.entries(skippedCounts).sort(([a], [b]) => compare(a, b))),
        truncated,
        ...(notes.length > 0 ? { notes } : {}),
    }
}
