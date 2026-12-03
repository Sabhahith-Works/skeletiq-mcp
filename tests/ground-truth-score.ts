/**
 * The scoring half of the ground-truth harness: what a label holds, how a scan or a saved proposal
 * compares with it, and the four bars computed over every scored repo. Nothing here reads a file.
 */

import { normalizeName } from '../src/scan/keys.js'
import { importProposalRequest, type FactSheet, type ImportProposalRequest, type UnitKind } from '../src/scan/types.js'

export interface LabelConnection {
    from: string
    to: string
    /** When true, the connection also counts as found when it is recorded from `to` to `from`. */
    undirected?: boolean
}

export interface Label {
    repo: string
    components: { name: string; kind: string }[]
    third_party: { name: string }[]
    connections: LabelConnection[]
}

/** A unit of a scan or a component of a proposal, under the one name it is compared by. */
export interface Part {
    id: string
    name: string
    kind: UnitKind
    declared: boolean
    third_party: boolean
}

/** A connection between two parts, by part id. */
export interface Link {
    from: string
    to: string
}

export interface Design {
    parts: Part[]
    links: Link[]
}

/** The names accepted as misses in one repo. */
export interface Accepted {
    components?: readonly string[]
    third_party?: readonly string[]
    kinds?: readonly string[]
}

export interface Score {
    wrong_declared: number
    wrong_declared_names: string[]
    /** Found over labelled, accepted misses left out; 1 when none is left to find. */
    component_recall: number
    components_missed: string[]
    components_accepted: string[]
    /** Labelled components found under another kind, accepted ones left out. */
    kind_mismatches: string[]
    kind_mismatches_accepted: string[]
    third_party_found: number
    third_party_missed: string[]
    third_party_accepted: string[]
    /** Null when the label holds no connection. */
    connection_recall: number | null
    /** Null when the label holds no connection. */
    connection_above_zero: boolean | null
    connections_missed: string[]
}

const THIRD_PARTY_KEY = 'third-party:'

/** How many schema errors `parsePayload` spells out before it only counts the rest. */
const MAX_PAYLOAD_ISSUES = 3

export function sheetDesign(sheet: Pick<FactSheet, 'units' | 'connections'>): Design {
    return {
        parts: sheet.units.map((unit) => ({
            id: unit.key,
            name: unit.name,
            kind: unit.kind,
            declared: unit.state === 'declared',
            third_party: unit.key.startsWith(THIRD_PARTY_KEY) || unit.kind === 'external',
        })),
        links: sheet.connections.map((connection) => ({ from: connection.source, to: connection.target })),
    }
}

/** A saved request, checked against the request schema. `file` names it in the error. */
export function parsePayload(text: string, file: string): ImportProposalRequest {
    let raw: unknown
    try {
        raw = JSON.parse(text)
    } catch (error) {
        throw new Error(`payload ${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    const parsed = importProposalRequest.safeParse(raw)
    if (parsed.success) return parsed.data
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'top level'}: ${issue.message}`)
    const rest = issues.length - MAX_PAYLOAD_ISSUES
    throw new Error(`payload ${file} is not a valid request: ${issues.slice(0, MAX_PAYLOAD_ISSUES).join('; ')}${rest > 0 ? `; and ${rest} more` : ''}`)
}

/** The `.json` files, out of a folder's file names, that are not `<repo name>.json` for any of `repos`. */
export function unmatchedPayloads(files: readonly string[], repos: readonly string[]): string[] {
    const expected = new Set(repos.map((repo) => `${repo}.json`))
    return files.filter((file) => file.toLowerCase().endsWith('.json') && !expected.has(file)).sort()
}

/**
 * A request's components and connections. Each component gets one name: its own when the label holds
 * it, else the first of its units' names the label holds, else its own. So a renamed component still
 * matches its label, and a component that joins several labelled parts matches one of them.
 */
export function payloadDesign(request: ImportProposalRequest, label: Pick<Label, 'components' | 'third_party'>): Design {
    const labelled = new Set([...label.components, ...label.third_party].map((entry) => normalizeName(entry.name)))
    const unitNames = new Map((request.units ?? []).map((unit) => [unit.key, unit.name]))
    return {
        parts: request.components.map((component) => {
            const keys = component.unit_keys ?? []
            const names = [component.name, ...keys.map((key) => unitNames.get(key)).filter((name): name is string => name !== undefined)]
            return {
                id: component.id,
                name: names.find((name) => labelled.has(normalizeName(name))) ?? component.name,
                kind: component.type,
                declared: component.scan_confidence === 'declared',
                third_party: component.third_party === true || component.type === 'external' || keys.some((key) => key.startsWith(THIRD_PARTY_KEY)),
            }
        }),
        links: (request.connections ?? []).map((connection) => ({ from: connection.source, to: connection.target })),
    }
}

export function scoreDesign(label: Label, design: Design, accepted: Accepted = {}): Score {
    const acceptedIn = (names: readonly string[] | undefined): ((name: string) => boolean) => {
        const set = new Set((names ?? []).map(normalizeName))
        return (name) => set.has(normalizeName(name))
    }

    const labelled = new Set([...label.components, ...label.third_party].map((entry) => normalizeName(entry.name)))
    const wrong = design.parts.filter((part) => part.declared && !labelled.has(normalizeName(part.name)))

    const kindsByName = new Map<string, UnitKind[]>()
    for (const part of design.parts) kindsByName.set(normalizeName(part.name), [...(kindsByName.get(normalizeName(part.name)) ?? []), part.kind])

    const componentAccepted = acceptedIn(accepted.components)
    const kindAccepted = acceptedIn(accepted.kinds)
    const components_missed: string[] = []
    const components_accepted: string[] = []
    const kind_mismatches: string[] = []
    const kind_mismatches_accepted: string[] = []
    let found = 0
    for (const component of label.components) {
        const kinds = kindsByName.get(normalizeName(component.name))
        if (kinds === undefined) {
            ;(componentAccepted(component.name) ? components_accepted : components_missed).push(component.name)
            continue
        }
        found += 1
        if (kinds.includes(component.kind as UnitKind)) continue
        ;(kindAccepted(component.name) ? kind_mismatches_accepted : kind_mismatches).push(`${component.name}: labelled ${component.kind}, scanned ${kinds.join('/')}`)
    }
    const counted = found + components_missed.length

    const thirdNames = new Set(design.parts.filter((part) => part.third_party).map((part) => normalizeName(part.name)))
    const thirdAccepted = acceptedIn(accepted.third_party)
    const unseen = label.third_party.map((entry) => entry.name).filter((name) => !thirdNames.has(normalizeName(name)))

    const partNames = new Map(design.parts.map((part) => [part.id, normalizeName(part.name)]))
    const pair = (from: string, to: string): string => `${normalizeName(from)}>${normalizeName(to)}`
    const pairs = new Set(design.links.map((link) => `${partNames.get(link.from) ?? ''}>${partNames.get(link.to) ?? ''}`))
    const missedLinks = label.connections.filter((c) => !pairs.has(pair(c.from, c.to)) && !(c.undirected === true && pairs.has(pair(c.to, c.from))))
    const links = label.connections.length
    const hit = links - missedLinks.length

    return {
        wrong_declared: wrong.length,
        wrong_declared_names: wrong.map((part) => part.name),
        component_recall: counted === 0 ? 1 : found / counted,
        components_missed,
        components_accepted,
        kind_mismatches,
        kind_mismatches_accepted,
        third_party_found: label.third_party.length - unseen.length,
        third_party_missed: unseen.filter((name) => !thirdAccepted(name)),
        third_party_accepted: unseen.filter(thirdAccepted),
        connection_recall: links === 0 ? null : hit / links,
        connection_above_zero: links === 0 ? null : hit > 0,
        connections_missed: missedLinks.map((c) => `${c.from} > ${c.to}`),
    }
}

// ─── The bars ────────────────────────────────────────────────────────

export const BARS = ['components', 'connections', 'third_party', 'kinds'] as const
export type Bar = (typeof BARS)[number]

export interface BarLimits {
    component_recall: number
    connection_recall_mean: number
    third_party_recall: number
    /** Repos whose connection recall is left out of the connections bar, with the reason. */
    accepted_connection_rows: Readonly<Record<string, string>>
}

/** One repo's score; null when it could not be scored. */
export interface ScoredRow {
    repo: string
    score: Score | null
}

export interface BarReport {
    /** `n/a` when no label holds anything the bar measures. */
    result: 'pass' | 'fail' | 'n/a'
    /** What kept the bar from passing, one entry per repo or per missed name. */
    failing: string[]
}

export interface Bars extends Record<Bar, BarReport> {
    connection_recall_mean: number | null
    /** How many rows that mean is over: those whose label holds a connection, accepted rows left out. */
    connection_rows: number
    /** The same mean with the accepted rows counted. */
    connection_recall_mean_all_rows: number | null
    /** How many rows the mean with the accepted rows is over. */
    connection_rows_all: number
    connection_rows_at_zero: string[]
    third_party_recall: number | null
    kind_mismatches: number
    not_scored: string[]
}

const mean = (values: number[]): number | null => (values.length === 0 ? null : values.reduce((sum, n) => sum + n, 0) / values.length)

/** The bars over every row. A row without a score fails all four. */
export function computeBars(rows: readonly ScoredRow[], limits: BarLimits): Bars {
    const scored = rows.filter((row): row is { repo: string; score: Score } => row.score !== null)
    const not_scored = rows.filter((row) => row.score === null).map((row) => row.repo)
    const report = (measured: boolean, ok: boolean, failing: string[]): BarReport => {
        const all = [...not_scored.map((repo) => `${repo}: not scored`), ...failing]
        if (not_scored.length > 0) return { result: 'fail', failing: all }
        if (!measured) return { result: 'n/a', failing: [] }
        return ok ? { result: 'pass', failing: [] } : { result: 'fail', failing: all }
    }

    const low = scored.filter((row) => row.score.component_recall < limits.component_recall)

    const linked = scored.flatMap((row) => (row.score.connection_recall === null ? [] : [{ repo: row.repo, recall: row.score.connection_recall, missed: row.score.connections_missed }]))
    const counted = linked.filter((row) => !Object.hasOwn(limits.accepted_connection_rows, row.repo))
    const linkMean = mean(counted.map((row) => row.recall))
    const meanLow = linkMean !== null && linkMean < limits.connection_recall_mean
    const atZero = counted.filter((row) => row.recall === 0).map((row) => row.repo)

    const thirdFound = scored.reduce((sum, row) => sum + row.score.third_party_found, 0)
    const thirdMissed = scored.flatMap((row) => row.score.third_party_missed.map((name) => `${row.repo}: ${name}`))
    const thirdTotal = thirdFound + thirdMissed.length
    const thirdRecall = thirdTotal === 0 ? null : thirdFound / thirdTotal

    const mismatches = scored.flatMap((row) => row.score.kind_mismatches.map((text) => `${row.repo}: ${text}`))

    return {
        components: report(
            scored.length > 0,
            low.length === 0,
            low.map((row) => `${row.repo} at ${row.score.component_recall.toFixed(2)}: missed ${row.score.components_missed.join(', ')}`),
        ),
        connections: report(
            linkMean !== null,
            !meanLow && atZero.length === 0,
            counted.filter((row) => row.recall === 0 || (meanLow && row.recall < limits.connection_recall_mean)).map((row) => `${row.repo} at ${row.recall.toFixed(2)}: missed ${row.missed.join(', ')}`),
        ),
        third_party: report(thirdRecall !== null, thirdRecall !== null && thirdRecall >= limits.third_party_recall, thirdMissed),
        kinds: report(scored.length > 0, mismatches.length === 0, mismatches),
        connection_recall_mean: linkMean,
        connection_rows: counted.length,
        connection_recall_mean_all_rows: mean(linked.map((row) => row.recall)),
        connection_rows_all: linked.length,
        connection_rows_at_zero: atZero,
        third_party_recall: thirdRecall,
        kind_mismatches: mismatches.length,
        not_scored,
    }
}

const value = (n: number | null): string => (n === null ? 'n/a' : n.toFixed(2))

/** The mean with the rows it is over, and the mean with the accepted rows when they were left out of it. */
export function connectionMeanText(bars: Bars): string {
    const text = `connection recall mean ${value(bars.connection_recall_mean)} over ${bars.connection_rows} rows with a labelled connection`
    if (bars.connection_rows === bars.connection_rows_all) return text
    return `${text} (${value(bars.connection_recall_mean_all_rows)} over ${bars.connection_rows_all} with the accepted rows)`
}

export function barsLine(bars: Bars): string {
    const parts = [
        `components ${bars.components.result}`,
        bars.connections.result === 'n/a' ? 'connections n/a' : `connections ${bars.connections.result} (mean ${value(bars.connection_recall_mean)}, ${bars.connection_rows_at_zero.length} rows at 0)`,
        bars.third_party.result === 'n/a' ? 'third_party n/a' : `third_party ${bars.third_party.result} (${value(bars.third_party_recall)})`,
        `kinds ${bars.kinds.result} (${bars.kind_mismatches} unexplained)`,
    ]
    return `bars: ${parts.join(', ')}${bars.not_scored.length > 0 ? `; ${bars.not_scored.length} rows not scored` : ''}`
}
