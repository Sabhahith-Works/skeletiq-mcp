/**
 * Scores the scan against hand-written labels of real repositories.
 *
 * The labels and the clones live outside this package. The whole file is skipped unless both are named:
 *
 * - `SKELETIQ_GROUND_TRUTH`: the folder holding `repos.json` and `labels/<name>.json`.
 * - `SKELETIQ_GROUND_TRUTH_REPOS`: the folder holding one clone per repo name.
 *
 * Per repo it measures: `wrong_declared`, `component_recall`, `third_party` (found and missed),
 * `citations_failing`, `signals_without_state`, `identical_twice` and `connection_recall`. The first
 * five bars must hold; `third_party` and `connection_recall` are only reported. A missed component named
 * in `ACCEPTED_MISSES` is left out of `component_recall` and listed under `accepted_misses`. It prints one
 * table and writes it to `last-run.json` in the clones folder.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { checkCitation } from '../src/scan/anchor.js'
import { normalizeName } from '../src/scan/keys.js'
import { buildProposal, canonicalJson } from '../src/scan/proposal.js'
import { scanRepo } from '../src/scan/scan.js'
import { UNIT_KINDS, type FactSheet, type LineRef, type UnitKind } from '../src/scan/types.js'

const LABELS = process.env['SKELETIQ_GROUND_TRUTH'] ?? ''
const CLONES = process.env['SKELETIQ_GROUND_TRUTH_REPOS'] ?? ''
const ENABLED = LABELS !== '' && CLONES !== ''

const MIN_COMPONENT_RECALL = 0.9
const REPO_TIMEOUT_MS = 300_000

/**
 * Labelled components the scan is not expected to find, by repo. Component recall leaves them out
 * and the table lists them as accepted.
 */
const ACCEPTED_MISSES: Readonly<Record<string, readonly string[]>> = {
    // Declared only in an Apache httpd `.conf`, which no reader reads.
    'microsecend-georgwittberger_apache-spring-boot-microservice-example': ['apache-server'],
}

interface Label {
    repo: string
    components: { name: string; kind: string }[]
    third_party: { name: string }[]
    connections: { from: string; to: string }[]
}

interface Row {
    repo: string
    error: string | null
    wrong_declared: number | null
    wrong_declared_names: string[]
    component_recall: number | null
    components_missed: string[]
    components_accepted: string[]
    kind_mismatches: string[]
    third_party_found: number | null
    third_party_missed: string[]
    citations_failing: number | null
    signals_without_state: number | null
    identical_twice: boolean | null
    connection_recall: number | null
}

const rows: Row[] = []

function emptyRow(repo: string): Row {
    return {
        repo,
        error: null,
        wrong_declared: null,
        wrong_declared_names: [],
        component_recall: null,
        components_missed: [],
        components_accepted: [],
        kind_mismatches: [],
        third_party_found: null,
        third_party_missed: [],
        citations_failing: null,
        signals_without_state: null,
        identical_twice: null,
        connection_recall: null,
    }
}

function readJson<T>(file: string): T {
    return JSON.parse(readFileSync(file, 'utf8')) as T
}

function repoNames(): string[] {
    if (!ENABLED) return []
    const reposFile = path.join(LABELS, 'repos.json')
    let listed: { repos: { name: string }[] }
    try {
        listed = readJson<{ repos: { name: string }[] }>(reposFile)
    } catch (error) {
        throw new Error(`cannot read ${reposFile} (SKELETIQ_GROUND_TRUTH must point to the labels folder): ${error instanceof Error ? error.message : String(error)}`)
    }
    return listed.repos.map((repo) => repo.name)
}

const isThirdParty = (unit: { key: string; kind: UnitKind }): boolean => unit.key.startsWith('third-party:') || unit.kind === 'external'

async function countFailingCitations(root: string, sheet: FactSheet): Promise<number> {
    const names = new Map(sheet.units.map((unit) => [unit.key, unit.name]))
    let failing = 0
    const holds = async (refs: LineRef[], candidates: string[]): Promise<void> => {
        for (const ref of refs) {
            let verified = false
            for (const name of candidates) {
                if ((await checkCitation(root, ref, name)).status === 'verified') {
                    verified = true
                    break
                }
            }
            if (!verified) failing += 1
        }
    }
    for (const unit of sheet.units) await holds(unit.evidence, [unit.name])
    for (const connection of sheet.connections) {
        const ends = [names.get(connection.source), names.get(connection.target)].filter((n): n is string => n !== undefined)
        await holds(connection.evidence, ends)
    }
    return failing
}

async function measure(repo: string, row: Row): Promise<void> {
    const labelFile = path.join(LABELS, 'labels', `${repo}.json`)
    if (!existsSync(labelFile)) throw new Error(`no label for ${repo}: add labels/${repo}.json (see README) or remove it from repos.json`)
    const root = path.join(CLONES, repo)
    if (!existsSync(root)) throw new Error(`no clone for ${repo}: run fetch.sh`)
    const label = readJson<Label>(labelFile)

    const sheet = await scanRepo(root)
    const again = await scanRepo(root)

    const labelled = new Set([...label.components.map((c) => normalizeName(c.name)), ...label.third_party.map((t) => normalizeName(t.name))])

    const wrong = sheet.units.filter((unit) => unit.state === 'declared' && !labelled.has(normalizeName(unit.name)))
    row.wrong_declared = wrong.length
    row.wrong_declared_names = wrong.map((unit) => unit.name)

    const byName = new Map<string, UnitKind[]>()
    for (const unit of sheet.units) byName.set(normalizeName(unit.name), [...(byName.get(normalizeName(unit.name)) ?? []), unit.kind])
    const accepted = new Set((ACCEPTED_MISSES[repo] ?? []).map(normalizeName))
    let found = 0
    for (const component of label.components) {
        const kinds = byName.get(normalizeName(component.name))
        if (kinds === undefined) {
            if (accepted.has(normalizeName(component.name))) row.components_accepted.push(component.name)
            else row.components_missed.push(component.name)
            continue
        }
        found += 1
        if (!kinds.includes(component.kind as UnitKind)) row.kind_mismatches.push(`${component.name}: labelled ${component.kind}, scanned ${kinds.join('/')}`)
    }
    const counted = label.components.length - row.components_accepted.length
    row.component_recall = counted === 0 ? 1 : found / counted

    const thirdNames = new Set(sheet.units.filter(isThirdParty).map((unit) => normalizeName(unit.name)))
    row.third_party_missed = label.third_party.filter((t) => !thirdNames.has(normalizeName(t.name))).map((t) => t.name)
    row.third_party_found = label.third_party.length - row.third_party_missed.length

    row.citations_failing = await countFailingCitations(root, sheet)

    const built = await buildProposal(root, sheet, { grouping: 'scan_only' })
    const stated = new Set<string>()
    for (const connection of built.request.connections ?? []) if (connection.signal_key) stated.add(connection.signal_key)
    for (const question of built.request.open_questions ?? []) if (question.signal_key) stated.add(question.signal_key)
    row.signals_without_state = sheet.signals.filter((signal) => !stated.has(signal.key)).length

    row.identical_twice = canonicalJson(sheet) === canonicalJson(again)

    const unitNames = new Map(sheet.units.map((unit) => [unit.key, normalizeName(unit.name)]))
    const scanned = new Set(sheet.connections.map((c) => `${unitNames.get(c.source) ?? ''}>${unitNames.get(c.target) ?? ''}`))
    const hit = label.connections.filter((c) => scanned.has(`${normalizeName(c.from)}>${normalizeName(c.to)}`)).length
    row.connection_recall = label.connections.length === 0 ? 1 : hit / label.connections.length
}

function table(all: Row[]): string {
    const pct = (n: number | null): string => (n === null ? '-' : n.toFixed(2))
    const num = (n: number | null): string => (n === null ? '-' : String(n))
    const head = ['repo', 'wrong_declared', 'component_recall', 'accepted_misses', 'third_party', 'citations_failing', 'signals_without_state', 'identical_twice', 'connection_recall', 'note']
    const lines = all.map((r) => [
        r.repo,
        num(r.wrong_declared),
        pct(r.component_recall),
        r.components_accepted.join(', '),
        r.third_party_found === null ? '-' : `${r.third_party_found} found/${r.third_party_missed.length} missed`,
        num(r.citations_failing),
        num(r.signals_without_state),
        r.identical_twice === null ? '-' : String(r.identical_twice),
        pct(r.connection_recall),
        r.error ?? (r.kind_mismatches.length > 0 ? `${r.kind_mismatches.length} kind mismatch` : ''),
    ])
    const grid = [head, ...lines]
    const widths = head.map((_, i) => Math.max(...grid.map((line) => (line[i] ?? '').length)))
    return grid.map((line) => line.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ')).join('\n')
}

if (!ENABLED) {
    const unset = [LABELS === '' ? 'SKELETIQ_GROUND_TRUTH (the folder holding repos.json and labels/)' : '', CLONES === '' ? 'SKELETIQ_GROUND_TRUTH_REPOS (the folder holding one clone per repo)' : ''].filter((v) => v !== '')
    process.stderr.write(`ground-truth: skipped, set ${unset.join(' and ')}\n`)
    describe.skip('ground truth (set SKELETIQ_GROUND_TRUTH to the labels folder and SKELETIQ_GROUND_TRUTH_REPOS to the clones folder)', () => {
        it('scores the scan against the labels', () => {})
    })
} else {
    describe('ground truth', () => {
        afterAll(() => {
            rows.sort((a, b) => a.repo.localeCompare(b.repo))
            process.stdout.write(`\n${table(rows)}\n`)
            if (!existsSync(CLONES)) throw new Error(`clones folder ${CLONES} does not exist (SKELETIQ_GROUND_TRUTH_REPOS)`)
            writeFileSync(path.join(CLONES, 'last-run.json'), `${JSON.stringify({ kinds: UNIT_KINDS, min_component_recall: MIN_COMPONENT_RECALL, rows }, null, 2)}\n`)
        })

        it.each(repoNames())('%s meets the targets', async (repo) => {
            const row = emptyRow(repo)
            rows.push(row)
            try {
                await measure(repo, row)
            } catch (error) {
                row.error = error instanceof Error ? error.message : String(error)
                throw error
            }
            expect(row.wrong_declared, `declared units with no label entry: ${row.wrong_declared_names.join(', ')}`).toBe(0)
            expect(row.component_recall, `missed: ${row.components_missed.join(', ')}`).toBeGreaterThanOrEqual(MIN_COMPONENT_RECALL)
            expect(row.citations_failing).toBe(0)
            expect(row.signals_without_state).toBe(0)
            expect(row.identical_twice).toBe(true)
        }, REPO_TIMEOUT_MS)
    })
}
