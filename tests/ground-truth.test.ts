/**
 * Scores the scan against hand-written labels of real repositories.
 *
 * The labels and the clones live outside this package. The whole file is skipped unless both are named:
 *
 * - `SKELETIQ_GROUND_TRUTH`: the folder holding `repos.json` and `labels/<name>.json`.
 * - `SKELETIQ_GROUND_TRUTH_REPOS`: the folder holding one clone per repo name.
 *
 * Two more are optional:
 *
 * - `SKELETIQ_GROUND_TRUTH_PAYLOADS`: a folder of saved import requests. A repo with `<name>.json` there
 *   is scored from that request's components and connections, not from a scan, and its row says `agent`.
 *   A `.json` file there that is named after no listed repo stops the run.
 * - `SKELETIQ_GROUND_TRUTH_ENFORCE=1`: also assert the four bars below.
 *
 * Every repo must have no wrong declared unit; a scanned one must also have no failing citation and no
 * signal without a state, and must scan to the same result twice. Over all repos there are four bars:
 *
 * - components: each repo finds `MIN_COMPONENT_RECALL` of its labelled components;
 * - connections: recall averages `MIN_CONNECTION_RECALL_MEAN` over the repos whose label holds a
 *   connection, and is above zero in each of them;
 * - third_party: all repos together find `MIN_THIRD_PARTY_RECALL` of the labelled providers;
 * - kinds: no component is found under another kind than its label's.
 *
 * Misses named in the `ACCEPTED_*` lists are left out of their bar and still listed. It prints one table
 * and a `bars:` line, and writes everything to `last-run.json` in the clones folder.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { checkCitation } from '../src/scan/anchor.js'
import { buildProposal, canonicalJson } from '../src/scan/proposal.js'
import { scanRepo } from '../src/scan/scan.js'
import { UNIT_KINDS, type FactSheet, type LineRef } from '../src/scan/types.js'
import { BARS, barsLine, computeBars, connectionMeanText, parsePayload, payloadDesign, scoreDesign, sheetDesign, unmatchedPayloads, type Accepted, type BarLimits, type Bars, type Label, type Score } from './ground-truth-score.js'

const LABELS = process.env['SKELETIQ_GROUND_TRUTH'] ?? ''
const CLONES = process.env['SKELETIQ_GROUND_TRUTH_REPOS'] ?? ''
const PAYLOADS = process.env['SKELETIQ_GROUND_TRUTH_PAYLOADS'] ?? ''
const ENFORCE = process.env['SKELETIQ_GROUND_TRUTH_ENFORCE'] === '1'
const ENABLED = LABELS !== '' && CLONES !== ''

const MIN_COMPONENT_RECALL = 0.9
const MIN_CONNECTION_RECALL_MEAN = 0.6
const MIN_THIRD_PARTY_RECALL = 0.7
const REPO_TIMEOUT_MS = 300_000

/**
 * Labelled components the scan is not expected to find, by repo. Component recall leaves them out
 * and the table lists them as accepted.
 */
const ACCEPTED_MISSES: Readonly<Record<string, readonly string[]>> = {
    // Declared only in an Apache httpd `.conf`, which no reader reads.
    'microsecend-georgwittberger_apache-spring-boot-microservice-example': ['apache-server'],
}

/**
 * Repos whose connection recall is left out of the connections bar, with the reason. The table still
 * shows their recall.
 */
const ACCEPTED_CONNECTION_ROWS: Readonly<Record<string, string>> = {
    'epic-stack':
        'its 2 links are stated only by an env template, which does not say which part uses a variable, and by a LiteFS config file, which no reader reads',
    'microsecend-mdeket_spring-cloud-movie-recommendation':
        'all 6 links are found the other way round: the label follows the data (config server to service), the scan records who uses whom (service to config server)',
}

/** Labelled providers the scan is not expected to find, by repo. Each entry needs a comment with the reason. */
const ACCEPTED_THIRD_PARTY: Readonly<Record<string, readonly string[]>> = {
    // `composer.json` lists no client of theirs (the sign-in ones come with `laravel/socialite`). They are named in
    // `.env.example.complete`, which is not a template name the scan opens, in test settings and in PHP source.
    bookstack: ['Facebook', 'GitHub', 'Google OAuth', 'Slack', 'Twitter', 'diagrams.net', 'Gravatar'],
    // Named in a LiteFS config file (`other/litefs.yml`), which no reader reads, and in a setup script.
    'epic-stack': ['Fly.io Consul'],
    // Its host is named only in Java source.
    'microsecend-koushikkothagal_spring-boot-microservices-workshop': ['TMDB'],
    // Its Terraform file declares it as `redis-cart`, so the scan lists it as that cache of the repo and not as an outside service.
    'online-boutique': ['Google Cloud Memorystore'],
    // Named only in an Alertmanager config file, which no reader reads.
    'sock-shop': ['Gmail SMTP'],
}

/** Components whose scanned kind may differ from the label's, by repo. Each entry needs a comment with the reason. */
const ACCEPTED_KIND_MISMATCH: Readonly<Record<string, readonly string[]>> = {
    'microsecend-apssouza22_java-microservice': [
        // Its pom.xml lists no gateway library: it forwards requests in Java source.
        'gateway',
        // Labelled a service, but it is an NGINX image whose config passes every request on to `gateway`.
        'proxy',
    ],
    // Its image (`weaveworksdemos/edge-router`) is not a known one and its Dockerfile is in another repo.
    'sock-shop': ['edge-router'],
    // Its pom.xml lists the Spring Cloud Gateway starter, though nothing in its source uses it.
    'spring-petclinic-microservices': ['genai-service'],
}

const LIMITS: BarLimits = {
    component_recall: MIN_COMPONENT_RECALL,
    connection_recall_mean: MIN_CONNECTION_RECALL_MEAN,
    third_party_recall: MIN_THIRD_PARTY_RECALL,
    accepted_connection_rows: ACCEPTED_CONNECTION_ROWS,
}

interface Row {
    repo: string
    /** `agent`: scored from a saved request. */
    scored_from: 'scan' | 'agent'
    error: string | null
    score: Score | null
    /** The next three are measured on a scan only. */
    citations_failing: number | null
    signals_without_state: number | null
    identical_twice: boolean | null
}

const rows: Row[] = []

const payloadFile = (repo: string): string => path.join(PAYLOADS, `${repo}.json`)

function emptyRow(repo: string): Row {
    return {
        repo,
        scored_from: PAYLOADS !== '' && existsSync(payloadFile(repo)) ? 'agent' : 'scan',
        error: null,
        score: null,
        citations_failing: null,
        signals_without_state: null,
        identical_twice: null,
    }
}

function readJson<T>(file: string): T {
    return JSON.parse(readFileSync(file, 'utf8')) as T
}

function repoNames(): string[] {
    if (!ENABLED) return []
    if (PAYLOADS !== '' && statSync(PAYLOADS, { throwIfNoEntry: false })?.isDirectory() !== true) {
        throw new Error(`payloads folder ${PAYLOADS} does not exist (SKELETIQ_GROUND_TRUTH_PAYLOADS must be an absolute path to a folder)`)
    }
    const reposFile = path.join(LABELS, 'repos.json')
    let listed: { repos: { name: string }[] }
    try {
        listed = readJson<{ repos: { name: string }[] }>(reposFile)
    } catch (error) {
        throw new Error(`cannot read ${reposFile} (SKELETIQ_GROUND_TRUTH must point to the labels folder): ${error instanceof Error ? error.message : String(error)}`)
    }
    const names = listed.repos.map((repo) => repo.name)
    const unmatched = PAYLOADS === '' ? [] : unmatchedPayloads(readdirSync(PAYLOADS), names)
    if (unmatched.length > 0) {
        throw new Error(`payload files in ${PAYLOADS} that match no repo in ${reposFile}: ${unmatched.join(', ')} (each must be called <repo name>.json)`)
    }
    return names
}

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
    const label = readJson<Label>(labelFile)
    const accepted: Accepted = {
        components: ACCEPTED_MISSES[repo] ?? [],
        third_party: ACCEPTED_THIRD_PARTY[repo] ?? [],
        kinds: ACCEPTED_KIND_MISMATCH[repo] ?? [],
    }

    if (row.scored_from === 'agent') {
        const file = payloadFile(repo)
        const request = parsePayload(readFileSync(file, 'utf8'), file)
        row.score = scoreDesign(label, payloadDesign(request, label), accepted)
        return
    }

    const root = path.join(CLONES, repo)
    if (!existsSync(root)) throw new Error(`clone missing: run fetch.sh (no folder ${root})`)

    const sheet = await scanRepo(root)
    const again = await scanRepo(root)

    row.citations_failing = await countFailingCitations(root, sheet)

    const built = await buildProposal(root, sheet, { grouping: 'scan_only' })
    const stated = new Set<string>()
    for (const connection of built.request.connections ?? []) if (connection.signal_key) stated.add(connection.signal_key)
    for (const question of built.request.open_questions ?? []) if (question.signal_key) stated.add(question.signal_key)
    // A signal that a declared connection already covers is closed against that connection's key.
    const declared = new Set(sheet.connections.map((connection) => connection.key))
    for (const [key, resolution] of Object.entries(built.lock.resolutions)) {
        if (resolution.kind === 'connection' && typeof resolution['connection_key'] === 'string' && declared.has(resolution['connection_key'])) stated.add(key)
    }
    row.signals_without_state = sheet.signals.filter((signal) => !stated.has(signal.key)).length

    row.identical_twice = canonicalJson(sheet) === canonicalJson(again)
    row.score = scoreDesign(label, sheetDesign(sheet), accepted)
}

function noteOf(row: Row): string {
    if (row.error !== null) return row.error
    const notes: string[] = []
    const reason = ACCEPTED_CONNECTION_ROWS[row.repo]
    if (reason !== undefined) notes.push(`connections accepted: ${reason}`)
    const accepted = [...(row.score?.third_party_accepted ?? []), ...(row.score?.kind_mismatches_accepted ?? [])]
    if (accepted.length > 0) notes.push(`accepted: ${accepted.join('; ')}`)
    return notes.join('; ')
}

function table(all: Row[]): string {
    const show = <T>(value: T | null | undefined, text: (value: T) => string = String): string => (value === null || value === undefined ? '-' : text(value))
    const pct = (n: number): string => n.toFixed(2)
    const head = [
        'repo',
        'scored_from',
        'wrong_declared',
        'component_recall',
        'accepted_misses',
        'connection_recall',
        'above_zero',
        'third_party',
        'kind_mismatches',
        'citations_failing',
        'signals_without_state',
        'identical_twice',
        'note',
    ]
    const lines = all.map((r) => [
        r.repo,
        r.scored_from,
        show(r.score?.wrong_declared),
        show(r.score?.component_recall, pct),
        r.score?.components_accepted.join(', ') ?? '',
        show(r.score?.connection_recall, pct),
        show(r.score?.connection_above_zero, (above) => (above ? 'yes' : 'no')),
        show(r.score, (score) => `${score.third_party_found} found/${score.third_party_missed.length} missed`),
        show(r.score?.kind_mismatches.length),
        show(r.citations_failing),
        show(r.signals_without_state),
        show(r.identical_twice),
        noteOf(r),
    ])
    const grid = [head, ...lines]
    const widths = head.map((_, i) => Math.max(...grid.map((line) => (line[i] ?? '').length)))
    return grid.map((line) => line.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ').trimEnd()).join('\n')
}

/** What the bars were computed from, over every row: the line above `bars:`. */
function overallLine(all: Row[], bars: Bars): string {
    const scores = all.flatMap((row) => (row.score === null ? [] : [row.score]))
    const sum = (count: (score: Score) => number): number => scores.reduce((total, score) => total + count(score), 0)
    return [
        `overall: ${all.length} rows (${all.filter((row) => row.scored_from === 'agent').length} agent)`,
        connectionMeanText(bars),
        `${Object.keys(ACCEPTED_CONNECTION_ROWS).length} rows accepted`,
        `third_party ${sum((score) => score.third_party_found)} found/${sum((score) => score.third_party_missed.length)} missed/${sum((score) => score.third_party_accepted.length)} accepted`,
        `kind mismatches ${bars.kind_mismatches} unexplained/${sum((score) => score.kind_mismatches_accepted.length)} accepted`,
    ].join(', ')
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
            const bars = computeBars(rows, LIMITS)
            process.stdout.write(`\n${table(rows)}\n\n${overallLine(rows, bars)}\n${barsLine(bars)}\n`)
            if (!existsSync(CLONES)) throw new Error(`clones folder ${CLONES} does not exist (SKELETIQ_GROUND_TRUTH_REPOS)`)
            writeFileSync(path.join(CLONES, 'last-run.json'), `${JSON.stringify({ kinds: UNIT_KINDS, enforced: ENFORCE, limits: LIMITS, summary: barsLine(bars), bars, rows }, null, 2)}\n`)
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
            expect(row.score?.wrong_declared, `declared units with no label entry: ${row.score?.wrong_declared_names.join(', ')}`).toBe(0)
            if (row.scored_from === 'agent') return
            expect(row.citations_failing).toBe(0)
            expect(row.signals_without_state).toBe(0)
            expect(row.identical_twice).toBe(true)
        }, REPO_TIMEOUT_MS)

        if (ENFORCE) {
            it.each(BARS)('the %s bar holds over every repo', (bar) => {
                const report = computeBars(rows, LIMITS)[bar]
                expect(report.result, `${bar}:\n${report.failing.join('\n')}`).not.toBe('fail')
            })
        }
    })
}
