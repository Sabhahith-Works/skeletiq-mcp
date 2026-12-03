/** The ground-truth scoring functions on small inputs. Needs no labels folder and no clones, so it always runs. */

import { describe, expect, it } from 'vitest'

import type { ImportProposalRequest, UnitKind } from '../src/scan/types.js'
import { barsLine, computeBars, connectionMeanText, parsePayload, payloadDesign, scoreDesign, sheetDesign, unmatchedPayloads, type BarLimits, type Design, type Label, type Score } from './ground-truth-score.js'

const LIMITS: BarLimits = { component_recall: 0.9, connection_recall_mean: 0.6, third_party_recall: 0.7, accepted_connection_rows: {} }

function label(parts: Partial<Label>): Label {
    return { repo: 'shop', components: [], third_party: [], connections: [], ...parts }
}

/** Parts named by their id, and links written `from>to`. */
function design(parts: Record<string, UnitKind>, links: string[] = []): Design {
    return {
        parts: Object.entries(parts).map(([name, kind]) => ({ id: name, name, kind, declared: true, third_party: kind === 'external' })),
        links: links.map((link) => {
            const [from = '', to = ''] = link.split('>')
            return { from, to }
        }),
    }
}

const row = (repo: string, score: Score | null): { repo: string; score: Score | null } => ({ repo, score })

const SERVICES = [
    { name: 'web', kind: 'service' },
    { name: 'api', kind: 'service' },
    { name: 'db', kind: 'database' },
]

/** A score whose label holds `total` connections of which the scan has the first `found`. */
function linked(found: number, total: number): Score {
    const names = Array.from({ length: total }, (_, i) => `s${i}`)
    const parts = Object.fromEntries(['api', ...names].map((name) => [name, 'service' as const]))
    const score = scoreDesign(
        label({ components: Object.entries(parts).map(([name, kind]) => ({ name, kind })), connections: names.map((to) => ({ from: 'api', to })) }),
        design(
            parts,
            names.slice(0, found).map((to) => `api>${to}`),
        ),
    )
    return score
}

describe('connection recall', () => {
    it('connection recall counts a labelled connection found in either direction only when the label says undirected', () => {
        const scanned = design({ web: 'service', api: 'service', db: 'database' }, ['api>web', 'api>db'])
        const directed = scoreDesign(
            label({
                components: SERVICES,
                connections: [
                    { from: 'web', to: 'api' },
                    { from: 'api', to: 'db' },
                ],
            }),
            scanned,
        )
        expect(directed.connection_recall).toBe(0.5)
        expect(directed.connections_missed).toEqual(['web > api'])

        const undirected = scoreDesign(
            label({
                components: SERVICES,
                connections: [
                    { from: 'web', to: 'api', undirected: true },
                    { from: 'api', to: 'db' },
                ],
            }),
            scanned,
        )
        expect(undirected.connection_recall).toBe(1)
        expect(undirected.connections_missed).toEqual([])
    })

    it('a row with no labelled connection is left out of the mean', () => {
        const none = linked(0, 0)
        expect(none.connection_recall).toBeNull()
        expect(none.connection_above_zero).toBeNull()

        const bars = computeBars([row('half', linked(1, 2)), row('full', linked(4, 4)), row('none', none)], LIMITS)
        expect(bars.connection_recall_mean).toBe(0.75)
        expect(bars.connections.result).toBe('pass')

        const unlinked = computeBars([row('none', none)], LIMITS)
        expect(unlinked.connections.result).toBe('n/a')
        expect(barsLine(unlinked)).toBe('bars: components pass, connections n/a, third_party n/a, kinds pass (0 unexplained)')
    })

    it('one row at zero fails the connections bar unless the row is accepted', () => {
        const scored = [row('full', linked(4, 4)), row('also-full', linked(2, 2)), row('zero', linked(0, 1))]
        const bars = computeBars(scored, LIMITS)
        expect(bars.connection_recall_mean).toBeCloseTo(2 / 3)
        expect(bars.connections).toEqual({ result: 'fail', failing: ['zero at 0.00: missed api > s0'] })
        expect(barsLine(bars)).toContain('connections fail (mean 0.67, 1 rows at 0)')
        expect(connectionMeanText(bars)).toBe('connection recall mean 0.67 over 3 rows with a labelled connection')

        const accepted = computeBars(scored, { ...LIMITS, accepted_connection_rows: { zero: 'the link is in source code only' } })
        expect(accepted.connections.result).toBe('pass')
        expect(accepted.connection_recall_mean).toBe(1)
        expect(accepted.connection_rows).toBe(2)
        expect(accepted.connection_recall_mean_all_rows).toBeCloseTo(2 / 3)
        expect(accepted.connection_rows_all).toBe(3)
        expect(connectionMeanText(accepted)).toBe('connection recall mean 1.00 over 2 rows with a labelled connection (0.67 over 3 with the accepted rows)')
    })

    it('a mean below the bar fails with no row at zero', () => {
        const bars = computeBars([row('a', linked(1, 2)), row('b', linked(1, 2))], LIMITS)
        expect(bars.connection_rows_at_zero).toEqual([])
        expect(bars.connections.result).toBe('fail')
        expect(bars.connections.failing).toHaveLength(2)
    })
})

describe('third-party recall', () => {
    const providers = (names: string[]): { name: string }[] => names.map((name) => ({ name }))

    it('third-party recall is over all rows together', () => {
        const all = scoreDesign(label({ third_party: providers(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) }), design({ A: 'external', B: 'external', C: 'external', D: 'external', E: 'external', F: 'external', G: 'external', H: 'external' }))
        const missed = scoreDesign(label({ third_party: providers(['Stripe', 'Sentry']) }), design({ Stripe: 'external' }))
        expect(missed.third_party_missed).toEqual(['Sentry'])

        // 9 of 10 found; averaging the two rows would give 0.75.
        const bars = computeBars([row('all', all), row('missed', missed)], LIMITS)
        expect(bars.third_party_recall).toBe(0.9)
        expect(bars.third_party.result).toBe('pass')

        const alone = computeBars([row('missed', missed)], LIMITS)
        expect(alone.third_party).toEqual({ result: 'fail', failing: ['missed: Sentry'] })
    })

    it('an accepted provider is left out of the recall and listed', () => {
        const score = scoreDesign(label({ third_party: providers(['Stripe', 'Sentry']) }), design({ Stripe: 'external' }), { third_party: ['sentry'] })
        expect(score.third_party_missed).toEqual([])
        expect(score.third_party_accepted).toEqual(['Sentry'])
        expect(computeBars([row('shop', score)], LIMITS).third_party_recall).toBe(1)
    })

    it('a provider recorded as an own service is missed', () => {
        expect(scoreDesign(label({ third_party: providers(['Stripe']) }), design({ Stripe: 'service' })).third_party_missed).toEqual(['Stripe'])
    })
})

describe('components and kinds', () => {
    it('an accepted kind mismatch is not counted and an unaccepted one fails the kinds bar', () => {
        const wanted = label({ components: SERVICES })
        const scanned = design({ web: 'gateway', api: 'service', db: 'storage' })

        const some = scoreDesign(wanted, scanned, { kinds: ['web'] })
        expect(some.kind_mismatches).toEqual(['db: labelled database, scanned storage'])
        expect(some.kind_mismatches_accepted).toEqual(['web: labelled service, scanned gateway'])
        const failing = computeBars([row('shop', some)], LIMITS)
        expect(failing.kinds).toEqual({ result: 'fail', failing: ['shop: db: labelled database, scanned storage'] })
        expect(barsLine(failing)).toContain('kinds fail (1 unexplained)')

        const every = computeBars([row('shop', scoreDesign(wanted, scanned, { kinds: ['web', 'db'] }))], LIMITS)
        expect(every.kinds.result).toBe('pass')
        expect(every.kind_mismatches).toBe(0)
    })

    it('a missed component fails the components bar and an accepted one does not', () => {
        const wanted = label({ components: SERVICES })
        const scanned = design({ web: 'service', api: 'service' })
        const missed = scoreDesign(wanted, scanned)
        expect(missed.components_missed).toEqual(['db'])
        expect(computeBars([row('shop', missed)], LIMITS).components).toEqual({ result: 'fail', failing: ['shop at 0.67: missed db'] })

        const accepted = scoreDesign(wanted, scanned, { components: ['db'] })
        expect(accepted.component_recall).toBe(1)
        expect(accepted.components_accepted).toEqual(['db'])
        expect(computeBars([row('shop', accepted)], LIMITS).components.result).toBe('pass')
    })

    it('a row that was not scored fails every bar', () => {
        const bars = computeBars([row('full', linked(1, 1)), row('gone', null)], LIMITS)
        for (const bar of [bars.components, bars.connections, bars.third_party, bars.kinds]) {
            expect(bar).toEqual({ result: 'fail', failing: ['gone: not scored'] })
        }
        expect(barsLine(bars)).toMatch(/; 1 rows not scored$/)
    })
})

describe('payload mode', () => {
    const wanted = label({
        components: [...SERVICES, { name: 'worker', kind: 'service' }],
        third_party: [{ name: 'Stripe' }],
        connections: [
            { from: 'api', to: 'db' },
            { from: 'api', to: 'Stripe' },
            { from: 'worker', to: 'db' },
        ],
    })

    const unit = (key: string, name: string, kind: UnitKind): NonNullable<ImportProposalRequest['units']>[number] => ({
        key,
        canonical_key: key,
        identity: 'strong',
        kind,
        name,
        state: 'declared',
        source: 'compose',
    })

    /** The agent renamed `api`, joined `worker` into it, and added the connection to Stripe. */
    const request: ImportProposalRequest = {
        schema_version: 1,
        repo: { key: 'example/shop', key_source: 'remote', name: 'shop' },
        grouping: 'agent',
        components: [
            { id: 'imp_web', name: 'web', type: 'service', scan_confidence: 'declared', unit_keys: ['compose:web'] },
            { id: 'imp_backend', name: 'Backend', type: 'service', scan_confidence: 'proposed', unit_keys: ['compose:api', 'compose:worker'] },
            { id: 'imp_db', name: 'db', type: 'database', scan_confidence: 'declared', unit_keys: ['compose:db'] },
            { id: 'imp_stripe', name: 'Stripe', type: 'external', third_party: true, scan_confidence: 'declared', unit_keys: ['third-party:stripe'] },
        ],
        connections: [
            { key: 'c1', source: 'imp_backend', target: 'imp_db', scan_confidence: 'declared' },
            { key: 'c2', source: 'imp_backend', target: 'imp_stripe', scan_confidence: 'anchored' },
        ],
        units: [
            unit('compose:web', 'web', 'service'),
            unit('compose:api', 'api', 'service'),
            unit('compose:worker', 'worker', 'service'),
            unit('compose:db', 'db', 'database'),
            unit('third-party:stripe', 'Stripe', 'external'),
        ],
        unit_connections: [{ key: 'u1', source: 'compose:worker', target: 'compose:db' }],
    }

    it('payload mode scores the saved components and connections', () => {
        const saved = parsePayload(JSON.stringify(request), 'shop.json')
        const score = scoreDesign(wanted, payloadDesign(saved, wanted))

        // The renamed component answers for `api`; `worker` and its link exist only among the units, which are not scored.
        expect(score.components_missed).toEqual(['worker'])
        expect(score.component_recall).toBe(0.75)
        expect(score.connection_recall).toBeCloseTo(2 / 3)
        expect(score.connections_missed).toEqual(['worker > db'])
        expect(score.third_party_found).toBe(1)
        expect(score.wrong_declared).toBe(0)
    })

    it('a payload that is not a valid request is refused by its file name', () => {
        expect(() => parsePayload('{', 'shop.json')).toThrow(/payload shop\.json is not JSON/)
        expect(() => parsePayload(JSON.stringify({ ...request, components: [] }), 'shop.json')).toThrow(/payload shop\.json is not a valid request: components: /)
    })

    it('a payload with more than three errors says how many are not shown', () => {
        const errorOf = (payload: unknown): string => {
            try {
                parsePayload(JSON.stringify(payload), 'shop.json')
            } catch (error) {
                return (error as Error).message
            }
            return 'accepted'
        }
        const nameless = (count: number): unknown => ({ ...request, components: Array.from({ length: count }, (_, i) => ({ id: `imp_${i}`, type: 'service', scan_confidence: 'declared' })) })

        expect(errorOf(nameless(5))).toMatch(/: components\.0\.name: [^;]+; components\.1\.name: [^;]+; components\.2\.name: [^;]+; and 2 more$/)
        expect(errorOf(nameless(3))).toMatch(/; components\.2\.name: [^;]+$/)
    })

    it('a payload file named after no repo is reported', () => {
        expect(unmatchedPayloads(['typo-name.json', 'shop.json', 'Plane.json', 'notes.txt'], ['shop', 'plane'])).toEqual(['Plane.json', 'typo-name.json'])
        expect(unmatchedPayloads(['shop.json'], ['shop', 'plane'])).toEqual([])
    })

    it('a scan is scored by its units and their connections', () => {
        const score = scoreDesign(
            wanted,
            sheetDesign({
                units: (request.units ?? []).map((entry) => ({ ...entry, technology: null, evidence: [] })),
                connections: [{ key: 'u1', source: 'compose:worker', target: 'compose:db', protocol: null, evidence: [] }],
            }),
        )
        expect(score.component_recall).toBe(1)
        expect(score.connections_missed).toEqual(['api > db', 'api > Stripe'])
    })
})
