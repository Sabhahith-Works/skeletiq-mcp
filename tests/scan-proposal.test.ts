/**
 * Building a proposal, showing it as a dry run, and sending it only once the same payload is confirmed.
 *
 * The scan itself is replaced by a fact sheet each test builds, so these tests exercise the proposal
 * and the send, not the readers.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const held = vi.hoisted(() => ({ sheet: null as unknown }))
vi.mock('../src/scan/scan.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/scan/scan.js')>()),
    scanRepo: async () => held.sheet,
}))

import { SkeletiqClient } from '../src/http/client.js'
import { DesignResolver } from '../src/lib/resolve.js'
import { LOCKFILE_PATH, readLockfile, writeLockfile } from '../src/scan/lockfile.js'
import { buildProposal, capProblems } from '../src/scan/proposal.js'
import { CUT_SHORT_LINE, runProposeImport, type ProposeInput } from '../src/scan/run.js'
import { importProposalRequest, type FactSheet, type ScanSignal, type ScanUnit } from '../src/scan/types.js'
import { PROJECT_ID, TEST_CONFIG, fakeApi, type Route } from './harness.js'

let root: string
let previousFetch: typeof fetch
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-proposal-'))
    previousFetch = globalThis.fetch
})
afterEach(async () => {
    globalThis.fetch = previousFetch
    await rm(root, { recursive: true, force: true })
})

function unit(name: string, over: Partial<ScanUnit> = {}): ScanUnit {
    return {
        key: `compose:${name}`,
        canonical_key: `compose:${name}`,
        identity: 'strong',
        kind: 'service',
        name,
        technology: null,
        state: 'observed',
        source: 'compose',
        evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }],
        ...over,
    }
}

function signal(from: string, name: string): ScanSignal {
    return {
        key: `signal:compose:${from}:${name}`,
        from: `compose:${from}`,
        kind: 'env_host',
        name,
        hint: null,
        evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 1 }],
    }
}

function sheet(over: Partial<FactSheet> = {}): FactSheet {
    return {
        schema_version: 1,
        repo: { key: 'acme/shop', key_source: 'remote', name: 'shop', commit: 'abc123', branch: 'main', scope_path: null },
        units: [unit('api'), unit('db', { kind: 'database' })],
        connections: [],
        signals: [signal('api', 'DB_HOST'), signal('api', 'CACHE_HOST'), signal('api', 'QUEUE_HOST')],
        env_names: ['DB_HOST'],
        api_specs: [],
        skipped: [],
        skipped_counts: {},
        truncated: false,
        ...over,
    }
}

const FILED = {
    id: 'p-new',
    kind: 'proposal',
    status: 'pending',
    replaced: false,
    review_url: 'https://app.test.invalid/import/p-new',
    counts: { components: 2 },
    expires_at: null,
}

function setup(routes: Route[], fact: FactSheet = sheet()) {
    held.sheet = fact
    const api = fakeApi(routes)
    globalThis.fetch = api.fetch
    const client = new SkeletiqClient(TEST_CONFIG)
    const resolver = new DesignResolver(client)
    const run = (input: ProposeInput = {}) => runProposeImport(client, resolver, { repo_root: root, ...input })
    return { api, run }
}

const POST_OK: Route = { match: 'POST /api/v1/import-proposals', status: 201, body: FILED }

function structured(result: { structuredContent?: unknown }): Record<string, unknown> {
    return (result.structuredContent ?? {}) as Record<string, unknown>
}

function text(result: { content: { type: string; text?: string }[] }): string {
    return result.content.map((block) => block.text ?? '').join('\n')
}

function digestOf(result: { structuredContent?: unknown }): string {
    return String(structured(result)['digest'])
}

function posts(api: { calls: { method: string; body: unknown }[] }) {
    return api.calls.filter((call) => call.method === 'POST')
}

describe('refusals before anything is sent', () => {
    it('test_refuses_empty_proposal', async () => {
        const { run, api } = setup([POST_OK], sheet({ units: [], signals: [] }))
        const result = await run()
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('Nothing to propose')
        expect(api.calls).toEqual([])
    })

    it('test_refuses_past_caps_with_counts', async () => {
        const many = Array.from({ length: 201 }, (_, i) => unit(`svc${i}`))
        const { run, api } = setup([POST_OK], sheet({ units: many, signals: [] }))
        const result = await run()
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('components: 201 (the limit is 200)')
        expect(api.calls).toEqual([])
    })

    it('test_refuses_past_byte_cap', async () => {
        const long = 'x'.repeat(240)
        const evidence = Array.from({ length: 5 }, (_, i) => ({ path: `${'d/'.repeat(240)}f${i}.yml`, start_line: 1, end_line: 2 }))
        const heavy = Array.from({ length: 190 }, (_, i) =>
            unit(`${long}${i}`, { key: `${'k'.repeat(500)}${i}`, canonical_key: `${'c'.repeat(500)}${i}`, evidence }),
        )
        const { run, api } = setup([POST_OK], sheet({ units: heavy, signals: [] }))
        const result = await run()
        expect(result.isError).toBe(true)
        expect(text(result)).toMatch(/is \d+ bytes and the limit is 900000/)
        expect(api.calls).toEqual([])
    })

    it('a secret hit stops the send before any request', async () => {
        const { run, api } = setup([POST_OK])
        const result = await run({
            components: [{ name: 'api', type: 'service', description: 'key AKIAIOSFODNN7EXAMPLE', unit_keys: ['compose:api'] }],
            confirm_digest: 'anything',
        })
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('look like a secret')
        expect(text(result)).toMatch(/Nothing was shown or sent\.$/)
        expect(api.calls).toEqual([])
    })

    it('a digest this process never printed is refused', async () => {
        const { run, api } = setup([POST_OK])
        const result = await run({ confirm_digest: 'not-the-digest' })
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('Nothing was sent: that dry run is more than 30 minutes old or was made in another session.')
        expect(posts(api)).toEqual([])
    })

    it('a printed digest that no longer matches the payload is refused', async () => {
        const { run, api } = setup([POST_OK])
        const dry = await run()
        const result = await run({ confirm_digest: digestOf(dry), new_project: true, title: 'another title' })
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('the payload changed since the dry run')
        expect(posts(api)).toEqual([])
    })
})

describe('the dry run', () => {
    it('carries the digest and no section unless show asks', async () => {
        const { run, api } = setup([POST_OK])
        const plain = await run()
        expect(plain.isError).toBeFalsy()
        expect(text(plain)).toContain(digestOf(plain))
        expect(structured(plain)['section']).toBeUndefined()
        expect(text(plain)).toContain('bytes')

        const shown = await run({ show: 'components' })
        const section = structured(shown)['section'] as { items: unknown[] }
        expect(section.items).toHaveLength(2)
        expect(api.calls).toEqual([])
    })

    it('shows items 51 to 100 on page 2 of a 120-item section', async () => {
        const many = Array.from({ length: 120 }, (_, i) => unit(`svc${String(i + 1).padStart(3, '0')}`))
        const { run } = setup([POST_OK], sheet({ units: many, signals: [] }))
        const result = await run({ show: 'units', page: 2 })
        const items = (structured(result)['section'] as { items: { name: string }[] }).items
        expect(items).toHaveLength(50)
        expect(items[0]?.name).toBe('svc051')
        expect(items[49]?.name).toBe('svc100')
    })

    it('the four sections the request carries beyond the groups hold the sent values', async () => {
        const edge = { key: 'compose:api->compose:db', source: 'compose:api', target: 'compose:db', protocol: null, evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] }
        const { run } = setup([POST_OK], sheet({ connections: [edge], skipped_counts: { file_cap: 3, unreadable: 1 } }))
        const items = async (show: ProposeInput['show']) =>
            (structured(await run({ show }))['section'] as { items: unknown[] }).items

        expect(await items('env_names')).toEqual(['DB_HOST'])
        expect(await items('repo')).toEqual([
            { key: 'acme/shop', key_source: 'remote', name: 'shop', commit: 'abc123', branch: 'main', scope_path: null },
        ])
        const edges = (await items('unit_connections')) as { key: string; source: string; target: string }[]
        expect(edges).toHaveLength(1)
        expect(edges[0]).toMatchObject({ key: edge.key, source: edge.source, target: edge.target })
        expect(await items('skipped')).toEqual([
            ['file_cap', 3],
            ['unreadable', 1],
            { signals_total: 3, signals_closed: 0, dismissed: 0 },
        ])
    })

    it('the summary prints each sent field with its value', async () => {
        const edge = { key: 'compose:api->compose:db', source: 'compose:api', target: 'compose:db', protocol: null, evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] }
        const { run } = setup([POST_OK], sheet({ connections: [edge], skipped_counts: { file_cap: 3, unreadable: 1 } }))
        const lines = text(await run()).split('\n')

        for (const line of [
            'Unit connections: 1',
            'Env variable names: 1',
            'Repo key: acme/shop (remote)',
            'Branch: main',
            'Scope: whole repo',
            'Skipped: 4 files in 2 reasons',
        ]) {
            expect(lines).toContain(line)
        }
    })

    it('a null branch prints none and a set scope prints the path', async () => {
        const base = sheet()
        const { run } = setup([POST_OK], sheet({ repo: { ...base.repo, branch: null, scope_path: 'services/api' } }))
        const lines = text(await run()).split('\n')
        expect(lines).toContain('Branch: none')
        expect(lines).toContain('Scope: services/api')
    })

    it('an empty section prints none', async () => {
        const { run } = setup([POST_OK])
        const result = await run({ show: 'unit_connections' })
        expect(text(result)).toContain('## unit_connections: items 0 to 0 of 0 (page 1)\nnone')
        expect((structured(result)['section'] as { items: unknown[] }).items).toEqual([])
    })

    it('only the last 50 printed digests stay valid', async () => {
        const { run, api } = setup([POST_OK])
        const first = digestOf(await run())
        let last = ''
        for (let i = 0; i < 50; i++) last = digestOf(await run({ new_project: true, title: `t${i}` }))

        const refused = await run({ confirm_digest: first })
        expect(refused.isError).toBe(true)
        expect(text(refused)).toContain('was made in another session')
        expect(posts(api)).toEqual([])

        const sent = await run({ confirm_digest: last, new_project: true, title: 't49' })
        expect(sent.isError).toBeFalsy()
        expect(posts(api)).toHaveLength(1)
    })

    it('says so when the scan was cut short', async () => {
        const { run } = setup([POST_OK], sheet({ truncated: true, skipped_counts: { file_cap: 3 } }))
        const result = await run()
        expect(text(result)).toContain(CUT_SHORT_LINE)
    })
})

describe('the proposal', () => {
    it('cannot be made to mark a fact declared', async () => {
        const built = await buildProposal(root, sheet(), {
            grouping: 'agent',
            components: [
                { name: 'Everything', type: 'service', unit_keys: ['compose:api', 'compose:db'], scan_confidence: 'declared' } as never,
            ],
        })
        expect(built.request.components.map((c) => c.scan_confidence)).toEqual(['proposed'])
        expect(built.request.units?.every((u) => u.state === 'observed')).toBe(true)
    })

    const cited = async (names: string[], lines: number): Promise<ScanUnit[]> => {
        for (const name of names) await writeFile(path.join(root, `${name}.yml`), `${name}\n`.repeat(lines))
        return names.map((name) =>
            unit(name, {
                evidence: Array.from({ length: lines }, (_, i) => ({ path: `${name}.yml`, start_line: i + 1, end_line: i + 1 })),
            }),
        )
    }

    it("a grouped part cites each unit before any unit's second citation", async () => {
        const units = await cited(['a', 'b', 'c'], 3)
        const built = await buildProposal(root, sheet({ units, signals: [] }), {
            grouping: 'agent',
            components: [{ name: 'All', type: 'service', unit_keys: units.map((u) => u.key) }],
        })
        expect(built.request.components[0]!.evidence!.map((e) => e.path)).toEqual(['a.yml', 'b.yml', 'c.yml', 'a.yml', 'b.yml'])
        expect(built.problems).toEqual(['Component "All": 4 of its 9 citations were not sent (the limit is 5); each unit keeps its own.'])
    })

    it('a unit with more citations than the limit says how many were not sent', async () => {
        const units = await cited(['a'], 7)
        const built = await buildProposal(root, sheet({ units, signals: [] }), { grouping: 'scan_only' })
        expect(built.request.components[0]!.evidence).toHaveLength(5)
        expect(built.problems).toEqual(['2 scan citations were not sent (the limit is 5 per unit, signal and connection).'])
    })

    it('a grouped part within the limit has no note', async () => {
        const units = await cited(['a', 'b'], 2)
        const built = await buildProposal(root, sheet({ units, signals: [] }), {
            grouping: 'agent',
            components: [{ name: 'Pair', type: 'service', unit_keys: units.map((u) => u.key) }],
        })
        expect(built.request.components[0]!.evidence!.map((e) => [e.path, e.start_line])).toEqual([
            ['a.yml', 1],
            ['b.yml', 1],
            ['a.yml', 2],
            ['b.yml', 2],
        ])
        expect(built.problems).toEqual([])
    })

    it('a grouped part of units each over the limit says both cuts once', async () => {
        const units = await cited(['a', 'b'], 7)
        const built = await buildProposal(root, sheet({ units, signals: [] }), {
            grouping: 'agent',
            components: [{ name: 'All', type: 'service', unit_keys: units.map((u) => u.key) }],
        })
        expect(built.request.components[0]!.evidence!.map((e) => [e.path, e.start_line])).toEqual([
            ['a.yml', 1],
            ['b.yml', 1],
            ['a.yml', 2],
            ['b.yml', 2],
            ['a.yml', 3],
        ])
        expect(built.request.units!.map((u) => u.evidence!.length)).toEqual([5, 5])
        expect(built.problems).toEqual([
            'Component "All": 5 of its 10 citations were not sent (the limit is 5); each unit keeps its own.',
            '4 scan citations were not sent (the limit is 5 per unit, signal and connection).',
        ])
    })

    const declaredEdge = (source: string, target: string, protocol: string | null = null) => ({
        key: `compose:${source}->compose:${target}`,
        source: `compose:${source}`,
        target: `compose:${target}`,
        protocol,
        evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }],
    })

    it('declared connections enter the proposal as declared', async () => {
        const built = await buildProposal(root, sheet({ connections: [declaredEdge('api', 'db')] }), { grouping: 'scan_only' })
        expect(built.request.connections).toHaveLength(1)
        const sent = built.request.connections![0]!
        expect(sent.key).toBe('compose:api->compose:db')
        expect(sent.source).toBe('imp_api')
        expect(sent.target).toBe('imp_db')
        expect(sent.scan_confidence).toBe('declared')
        expect(sent).not.toHaveProperty('signal_key')
        expect(built.request.unit_connections).toHaveLength(1)
        expect(built.request.unit_connections![0]!.key).toBe('compose:api->compose:db')
    })

    it('a declared connection inside one component is not sent', async () => {
        const built = await buildProposal(root, sheet({ connections: [declaredEdge('api', 'db')] }), {
            grouping: 'agent',
            components: [{ name: 'Both', type: 'service', unit_keys: ['compose:api', 'compose:db'] }],
        })
        expect(built.request.connections).toEqual([])
        expect(built.request.unit_connections).toHaveLength(1)
    })

    it('two declared connections onto one component pair send one', async () => {
        const fact = sheet({
            units: [unit('api'), unit('api2'), unit('db', { kind: 'database' })],
            connections: [declaredEdge('api', 'db'), declaredEdge('api2', 'db')],
        })
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [{ name: 'Api', type: 'service', unit_keys: ['compose:api', 'compose:api2'] }],
        })
        expect(built.request.connections).toHaveLength(1)
        expect(built.request.connections![0]!.key).toBe('compose:api->compose:db')
        expect(built.request.unit_connections).toHaveLength(2)
    })

    it('a resolution onto a declared pair adds no second connection and coverage still adds up', async () => {
        const fact = sheet({ connections: [declaredEdge('api', 'db')] })
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [
                { signal_key: fact.signals[0]!.key, kind: 'connection', target_unit_key: 'compose:db', target_refs: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] },
            ],
        })
        expect(built.request.connections).toHaveLength(1)
        expect(built.request.connections![0]!.scan_confidence).toBe('declared')
        expect(built.lock.resolutions[fact.signals[0]!.key]).toEqual({ kind: 'connection', connection_key: 'compose:api->compose:db' })
        const coverage = built.request.coverage!
        expect(coverage.signals_closed).toBe(1)
        expect(coverage.signals_closed! + coverage.dismissed! + built.request.open_questions!.length).toBe(coverage.signals_total)
    })

    const manyUnits = (count: number) => Array.from({ length: count }, (_, i) => unit(`u${i}`))
    const allPairs = (count: number) => {
        const edges: ReturnType<typeof declaredEdge>[] = []
        for (let i = 0; i < count; i++) for (let j = 0; j < count; j++) if (i !== j) edges.push(declaredEdge(`u${i}`, `u${j}`))
        return edges
    }

    it('declared connections past the limit are cut with a note', async () => {
        const built = await buildProposal(root, sheet({ units: manyUnits(24), connections: allPairs(24), signals: [] }), { grouping: 'scan_only' })
        expect(built.request.connections).toHaveLength(500)
        expect(built.request.unit_connections).toHaveLength(552)
        expect(built.problems).toContain('52 declared connections were not sent as connections (the limit is 500); they stay in the scan.')
    })

    it('a resolution past the limit stays an open question', async () => {
        const fact = sheet({
            units: [...manyUnits(24), unit('z')],
            connections: allPairs(24).slice(0, 500),
            signals: [signal('u0', 'Z_HOST')],
        })
        const key = fact.signals[0]!.key
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [{ signal_key: key, kind: 'connection', target_unit_key: 'compose:z', target_refs: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] }],
        })
        expect(built.request.connections).toHaveLength(500)
        expect(built.request.connections!.some((c) => c.signal_key === key)).toBe(false)
        expect(built.request.open_questions!.some((q) => JSON.stringify(q).includes(key))).toBe(true)
        expect(built.lock.resolutions[key]).toEqual({ kind: 'open_question' })
        expect(built.problems).toContain('1 resolved connections were not sent (the limit is 500); their signals stay open questions.')
        expect(capProblems(built.request)).toEqual([])
    })

    it('a signal resolved twice past the limit is counted once', async () => {
        const fact = sheet({
            units: [...manyUnits(24), unit('z')],
            connections: allPairs(24).slice(0, 500),
            signals: [signal('u0', 'Z_HOST')],
        })
        const key = fact.signals[0]!.key
        const r = { signal_key: key, kind: 'connection' as const, target_unit_key: 'compose:z', target_refs: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] }
        const built = await buildProposal(root, fact, { grouping: 'agent', components: [], resolutions: [r, r] })
        expect(built.problems).toContain('1 resolved connections were not sent (the limit is 500); their signals stay open questions.')
        expect(built.problems).toContain(`Signal ${key} was resolved twice; only the first counts.`)
        expect(built.problems.some((line) => line.startsWith('2 resolved'))).toBe(false)
        expect(built.request.open_questions!.filter((q) => JSON.stringify(q).includes(key))).toHaveLength(1)
        expect(built.request.connections).toHaveLength(500)
    })

    it('a signal resolved past the limit and then onto a declared pair stays open', async () => {
        const fact = sheet({
            units: [...manyUnits(24), unit('z')],
            connections: allPairs(24).slice(0, 500),
            signals: [signal('u0', 'Z_HOST')],
        })
        const key = fact.signals[0]!.key
        const refs = [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }]
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [
                { signal_key: key, kind: 'connection', target_unit_key: 'compose:z', target_refs: refs },
                { signal_key: key, kind: 'connection', target_unit_key: 'compose:u1', target_refs: refs },
            ],
        })
        expect(built.problems).toEqual([
            `Signal ${key} was resolved twice; only the first counts.`,
            '1 resolved connections were not sent (the limit is 500); their signals stay open questions.',
        ])
        expect(built.lock.resolutions[key]).toEqual({ kind: 'open_question' })
        expect(built.request.coverage!.signals_closed).toBe(0)
        expect(built.request.open_questions).toHaveLength(1)
        expect(built.request.connections).toHaveLength(500)
        expect(capProblems(built.request)).toEqual([])
    })

    it('a signal resolved onto a declared pair and then past the limit is closed', async () => {
        const fact = sheet({
            units: [...manyUnits(24), unit('z')],
            connections: allPairs(24).slice(0, 500),
            signals: [signal('u0', 'Z_HOST')],
        })
        const key = fact.signals[0]!.key
        const refs = [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }]
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [
                { signal_key: key, kind: 'connection', target_unit_key: 'compose:u1', target_refs: refs },
                { signal_key: key, kind: 'connection', target_unit_key: 'compose:z', target_refs: refs },
            ],
        })
        expect(built.problems).toEqual([`Signal ${key} was resolved twice; only the first counts.`])
        expect(built.lock.resolutions[key]).toEqual({ kind: 'connection', connection_key: 'compose:u0->compose:u1' })
        expect(built.request.coverage!.signals_closed).toBe(1)
        expect(built.request.open_questions).toHaveLength(0)
        expect(built.request.connections).toHaveLength(500)
    })

    it('several resolutions past the limit are counted', async () => {
        const fact = sheet({
            units: [...manyUnits(24), unit('z')],
            connections: allPairs(24).slice(0, 500),
            signals: [signal('u0', 'A_HOST'), signal('u1', 'B_HOST'), signal('u2', 'C_HOST'), signal('u0', 'D_HOST')],
        })
        const [a, b, c, d] = fact.signals.map((s) => s.key) as [string, string, string, string]
        const refs = [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }]
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [
                { signal_key: a, kind: 'connection', target_unit_key: 'compose:z', target_refs: refs },
                { signal_key: b, kind: 'connection', target_unit_key: 'compose:z', target_refs: refs },
                { signal_key: c, kind: 'connection', target_unit_key: 'compose:z', target_refs: refs },
                { signal_key: d, kind: 'connection', target_unit_key: 'compose:u1', target_refs: refs },
            ],
        })
        expect(built.problems).toContain('3 resolved connections were not sent (the limit is 500); their signals stay open questions.')
        expect(built.lock.resolutions[d]).toEqual({ kind: 'connection', connection_key: 'compose:u0->compose:u1' })
        expect(built.request.coverage!.signals_closed).toBe(1)
        expect(built.request.open_questions).toHaveLength(3)
        expect(capProblems(built.request)).toEqual([])
    })

    it('scan-only leaves every signal an open question', async () => {
        const built = await buildProposal(root, sheet(), { grouping: 'scan_only' })
        expect(built.request.components).toHaveLength(2)
        expect(built.request.open_questions).toHaveLength(3)
        expect(built.request.connections).toEqual([])
        expect(built.request.coverage).toEqual({ signals_total: 3, signals_closed: 0, dismissed: 0 })
    })

    it('scan_only with components passed says they were not used', async () => {
        const built = await buildProposal(root, sheet(), {
            grouping: 'scan_only',
            components: [{ name: 'Backend', type: 'service', unit_keys: ['compose:api'] }],
        })
        expect(built.problems).toContain(
            'grouping is scan_only, so the components you passed were not used. Pass grouping: agent to use them.',
        )
        const line = { path: 'docker-compose.yml', start_line: 1, end_line: 1 }
        const added = await buildProposal(root, sheet(), {
            grouping: 'scan_only',
            components: [{ name: 'Backend', type: 'service', unit_keys: ['compose:api'] }],
            added_connections: [{ source_unit_key: 'compose:api', target_unit_key: 'compose:db', source_refs: [line], target_refs: [line] }],
            added_questions: [{ text: 'What sends the mail?' }],
        })
        expect(added.problems).toEqual([
            'grouping is scan_only, so the components, connections and questions you passed were not used. Pass grouping: agent to use them.',
        ])
        expect(added.request.connections).toEqual([])
        expect(added.request.open_questions).toHaveLength(3)
        const plain = await buildProposal(root, sheet(), { grouping: 'scan_only' })
        expect(plain.problems.some((line) => line.startsWith('grouping is scan_only'))).toBe(false)
    })

    it('a dismissed signal makes no question', async () => {
        const fact = sheet()
        const dismissed = fact.signals[0]!.key
        await writeLockfile(root, {
            version: 1,
            commit: 'old',
            last_proposal_id: null,
            project_id: null,
            entries: {},
            resolutions: { [dismissed]: { kind: 'dismissed', reason: 'not a service' } },
        })
        const built = await buildProposal(root, fact, { grouping: 'scan_only' })
        expect(built.request.open_questions).toHaveLength(2)
        expect(built.request.open_questions!.map((q) => q.signal_key)).toEqual([fact.signals[1]!.key, fact.signals[2]!.key])
        expect(built.lock.resolutions[dismissed]).toEqual({ kind: 'dismissed', reason: 'not a service' })
        expect(built.request.coverage).toEqual({ signals_total: 3, signals_closed: 0, dismissed: 1 })
        const coverage = built.request.coverage!
        expect(coverage.signals_closed! + coverage.dismissed! + built.request.open_questions!.length).toBe(coverage.signals_total)
    })

    it('a refused resolution on a remembered dismissal stays an open question', async () => {
        const fact = sheet()
        const key = fact.signals[0]!.key
        await writeLockfile(root, {
            version: 1,
            commit: 'old',
            last_proposal_id: null,
            project_id: null,
            entries: {},
            resolutions: { [key]: { kind: 'dismissed', reason: 'not a service' } },
        })
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [{ signal_key: key, kind: 'connection', target_unit_key: 'compose:nope' }],
        })
        expect(built.problems.some((line) => line.includes('stays an open question'))).toBe(true)
        expect(built.request.open_questions!.map((q) => q.signal_key)).toContain(key)
        expect(built.lock.resolutions[key]).toEqual({ kind: 'open_question' })
    })

    it('a signal for a link a declared connection already covers makes no question', async () => {
        const covered = { ...signal('api', 'DB_HOST'), hint: 'compose:db' }
        const built = await buildProposal(root, sheet({ connections: [declaredEdge('api', 'db')], signals: [covered, signal('api', 'CACHE_HOST')] }), {
            grouping: 'scan_only',
        })
        expect(built.request.open_questions).toHaveLength(1)
        expect(built.request.open_questions![0]!.signal_key).toBe(signal('api', 'CACHE_HOST').key)
        expect(built.request.coverage).toEqual({ signals_total: 2, signals_closed: 1, dismissed: 0 })
        const total = built.request.coverage!
        expect(total.signals_closed! + total.dismissed! + built.request.open_questions!.length).toBe(total.signals_total)
        expect(built.lock.resolutions[covered.key]).toEqual({ kind: 'connection', connection_key: built.request.connections![0]!.key })
        const open = await buildProposal(root, sheet({ signals: [covered, signal('api', 'CACHE_HOST')] }), { grouping: 'scan_only' })
        expect(open.request.open_questions).toHaveLength(2)
    })

    it('adds coverage counts up', async () => {
        const fact = sheet()
        const built = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [],
            resolutions: [
                { signal_key: fact.signals[0]!.key, kind: 'connection', target_unit_key: 'compose:db', target_refs: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] },
                { signal_key: fact.signals[1]!.key, kind: 'dismissed', reason: 'a log setting' },
            ],
        })
        const coverage = built.request.coverage!
        expect(built.request.connections).toHaveLength(1)
        expect(['anchored', 'proposed']).toContain(built.request.connections![0]!.scan_confidence)
        expect(coverage.signals_closed! + coverage.dismissed! + built.request.open_questions!.length).toBe(coverage.signals_total)
    })

    it('sends each citation as its check found it: verified by its token or name, failed with the reason otherwise', async () => {
        await writeFile(path.join(root, 'docker-compose.yml'), 'services:\n  api:\n    image: node:20\n')
        await writeFile(path.join(root, '.env.example'), 'ANTHROPIC_API_KEY=\n')
        const anthropic: ScanUnit = {
            ...unit('Anthropic', { kind: 'external' }),
            key: 'third-party:Anthropic',
            canonical_key: 'third-party:anthropic',
            evidence: [
                { path: '.env.example', start_line: 1, end_line: 1, match: { token: 'ANTHROPIC_API_KEY', in: 'lines' } },
                { path: '.env.example', start_line: 1, end_line: 1 },
            ],
        }
        const fact = sheet({
            units: [unit('api'), unit('db', { kind: 'database', evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 3 }] }), anthropic],
            signals: [],
        })
        const built = await buildProposal(root, fact, { grouping: 'scan_only' })
        const sent = new Map((built.request.units ?? []).map((u) => [u.key, u.evidence]))
        expect(sent.get('compose:api')).toEqual([{ path: 'docker-compose.yml', status: 'verified', start_line: 1, end_line: 2 }])
        expect(sent.get('compose:db')).toEqual([
            { path: 'docker-compose.yml', status: 'failed', start_line: 1, end_line: 3, reason: 'name not found in the cited lines' },
        ])
        expect(sent.get('third-party:Anthropic')).toEqual([
            { path: '.env.example', status: 'verified', start_line: 1, end_line: 1 },
            { path: '.env.example', status: 'failed', start_line: 1, end_line: 1, reason: 'name not found in the cited lines' },
        ])
        const component = built.request.components.find((c) => c.unit_keys?.includes('compose:db'))
        expect(component?.evidence?.[0]?.status).toBe('failed')
    })

    it('yields the same digest for a second build of the same commit', async () => {
        const first = await buildProposal(root, sheet(), { grouping: 'scan_only' })
        const second = await buildProposal(root, sheet(), { grouping: 'scan_only' })
        expect(second.digest).toBe(first.digest)
    })
})

describe('sending', () => {
    it('sends exactly the confirmed payload and writes the lockfile after a 2xx', async () => {
        const { run, api } = setup([POST_OK])
        const dry = await run()
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(sent.isError).toBeFalsy()
        expect(text(sent)).toContain(FILED.review_url)
        expect(posts(api)).toHaveLength(1)
        const read = await readLockfile(root)
        expect(read.lock?.last_proposal_id).toBe('p-new')
    })

    it('test_send_failure_leaves_lockfile_untouched', async () => {
        const { run } = setup([{ match: 'POST /api/v1/import-proposals', status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } } }])
        const dry = await run()
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain('Nothing was recorded locally; sending again is safe')
        await expect(readFile(path.join(root, LOCKFILE_PATH))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('test_old_server_without_import_routes_says_so', async () => {
        const { run } = setup([{ match: 'POST /api/v1/import-proposals', status: 404, body: { detail: 'Not Found' } }])
        const dry = await run()
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain('does not support imports yet')
    })

    it('sends the project learnt from the status poll as the target and saves it', async () => {
        await writeLockfile(root, { version: 1, commit: 'old', last_proposal_id: 'p-old', project_id: null, entries: {}, resolutions: {} })
        const { run, api } = setup([
            POST_OK,
            {
                match: 'GET /api/v1/import-proposals/p-old/status',
                body: { id: 'p-old', status: 'accepted', review_url: 'u', project_id: PROJECT_ID, version: 1, updated_at: '2026-12-01T00:00:00Z' },
            },
        ])
        const dry = await run()
        expect(text(dry)).toContain(PROJECT_ID)
        await run({ confirm_digest: digestOf(dry) })
        expect((posts(api)[0]?.body as { target: { project_id: string } }).target.project_id).toBe(PROJECT_ID)
        expect((await readLockfile(root)).lock?.project_id).toBe(PROJECT_ID)
    })

    it('sends without a target when the status poll fails, and says so', async () => {
        await writeLockfile(root, { version: 1, commit: 'old', last_proposal_id: 'p-old', project_id: null, entries: {}, resolutions: {} })
        const { run, api } = setup([POST_OK, { match: 'GET /api/v1/import-proposals/p-old/status', status: 500, body: {} }])
        const dry = await run()
        expect(text(dry)).toContain('could not be looked up')
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(sent.isError).toBeFalsy()
        expect((posts(api)[0]?.body as { target?: unknown }).target).toBeUndefined()
        expect(text(sent)).toContain('could not be looked up')
    })

    it('explains a 403 that names read: a project can be named by id instead', async () => {
        const { run } = setup([
            {
                match: 'GET /api/v1/projects/',
                status: 403,
                body: { error: { code: 'INSUFFICIENT_SCOPE', message: 'no', detail: { required_scope: 'read' } } },
            },
        ])
        const result = await run({ title: 'Shop' })
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('pass its id as project_id')
    })

    it('test_cut_scan_is_sent_as_cut', async () => {
        const { run, api } = setup([POST_OK], sheet({ truncated: true, skipped_counts: { file_cap: 3, unreadable: 1 } }))
        const dry = await run()
        expect(text(dry)).toContain(CUT_SHORT_LINE)
        await run({ confirm_digest: digestOf(dry) })
        const body = posts(api)[0]?.body as { truncated: boolean; skipped_counts: Record<string, number> }
        expect(body.truncated).toBe(true)
        expect(body.skipped_counts).toEqual({ file_cap: 3, unreadable: 1 })
    })

    it('test_withheld_count_is_relayed', async () => {
        const { run } = setup(
            [{ match: 'POST /api/v1/import-proposals', status: 201, body: { ...FILED, kind: 'observation', differences: 4, gone_withheld: 2 } }],
            sheet({ truncated: true }),
        )
        const dry = await run()
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(text(sent)).toContain('4 difference(s)')
        expect(text(sent)).toContain('2 parts were not marked as gone because the scan was cut short.')
    })
})

describe('target from the lockfile', () => {
    it('uses a saved project_id and makes no status request', async () => {
        await writeLockfile(root, { version: 1, commit: 'old', last_proposal_id: 'p-old', project_id: PROJECT_ID, entries: {}, resolutions: {} })
        const { run, api } = setup([POST_OK, { match: 'GET /api/v1/import-proposals/p-old/status', status: 500, body: {} }])
        const dry = await run()
        await run({ confirm_digest: digestOf(dry) })
        expect((posts(api)[0]?.body as { target: { project_id: string } }).target.project_id).toBe(PROJECT_ID)
        expect(api.calls.filter((call) => call.method === 'GET')).toEqual([])
    })

    it.each([
        ['send', { confirm_digest: 'anything' }],
        ['dry run', {}],
    ])('stops a secret-looking title on a new project before any request: %s', async (_label, extra) => {
        const { run, api } = setup([POST_OK])
        const result = await run({ new_project: true, title: 'key AKIAIOSFODNN7EXAMPLE', ...extra })
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('look like a secret')
        expect(text(result)).toMatch(/Nothing was shown or sent\.$/)
        expect(text(result)).not.toContain('AKIAIOSFODNN7EXAMPLE')
        expect(api.calls).toEqual([])
    })
})

describe('failure paths', () => {
    async function sendAgainst(route: Route) {
        const { run, api } = setup([route])
        const dry = await run()
        const sent = await run({ confirm_digest: digestOf(dry) })
        return { sent, api }
    }
    async function untouched() {
        await expect(readFile(path.join(root, LOCKFILE_PATH))).rejects.toMatchObject({ code: 'ENOENT' })
    }

    it('relays the field errors of a 422', async () => {
        const { sent } = await sendAgainst({
            match: 'POST /api/v1/import-proposals',
            status: 422,
            body: { error: { code: 'VALIDATION_ERROR', message: 'Invalid request', detail: { field: 'connections.0.source' } } },
        })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain('The server rejected the proposal: Invalid request')
        expect(text(sent)).toContain('connections.0.source')
        await untouched()
    })

    it('says a retry is safe after a network error', async () => {
        const { run } = setup([POST_OK])
        const dry = await run()
        globalThis.fetch = (async () => {
            throw new TypeError('fetch failed')
        }) as typeof fetch
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain('Nothing was recorded locally and nothing was filed that you can rely on; sending again is safe.')
        await untouched()
    })

    it('lists the candidates of a 409', async () => {
        const { sent } = await sendAgainst({
            match: 'POST /api/v1/import-proposals',
            status: 409,
            body: {
                error: {
                    code: 'IMPORT_TARGET_AMBIGUOUS',
                    message: 'Several projects hold this repo',
                    detail: { code: 'IMPORT_TARGET_AMBIGUOUS', candidates: [{ project_id: PROJECT_ID, title: 'Shop' }] },
                },
            },
        })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain(`- Shop (${PROJECT_ID})`)
        expect(text(sent)).toContain('Call again with project_id set to one of these.')
        await untouched()
    })

    it('names the import scope on a 403', async () => {
        const { sent } = await sendAgainst({
            match: 'POST /api/v1/import-proposals',
            status: 403,
            body: { error: { code: 'INSUFFICIENT_SCOPE', message: 'no', detail: { required_scope: 'import' } } },
        })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain('This token cannot propose imports: create one with Propose imports under Settings, Agent access.')
        await untouched()
    })

    it('says the proposal is filed when the lockfile cannot be written', async () => {
        const { run } = setup([POST_OK])
        const dry = await run()
        // A file where the lockfile's folder must go makes the write fail.
        await writeFile(path.join(root, '.skeletiq'), 'not a folder')
        const sent = await run({ confirm_digest: digestOf(dry) })
        expect(sent.isError).toBeFalsy()
        expect(text(sent)).toContain('The proposal was filed, but the lockfile could not be written:')
        expect(structured(sent)['lockfile_written']).toBe(false)
    })

    it('says the answer could not be read when a 2xx body is malformed', async () => {
        const { sent } = await sendAgainst({ match: 'POST /api/v1/import-proposals', status: 201, body: { nope: true } })
        expect(sent.isError).toBe(true)
        expect(text(sent)).toContain('accepted the request but its answer could not be read')
        await untouched()
    })
})

describe('what the agent adds', () => {
    const API_LINE = { path: 'app.ts', start_line: 1, end_line: 1 }
    const DB_LINE = { path: 'app.ts', start_line: 2, end_line: 2 }
    const OTHER_LINE = { path: 'app.ts', start_line: 3, end_line: 3 }
    const LINK = { source_unit_key: 'compose:api', target_unit_key: 'compose:db', source_refs: [API_LINE], target_refs: [DB_LINE] }

    beforeEach(async () => {
        await writeFile(path.join(root, 'app.ts'), 'const api = start()\nconnect(db)\nnothing here\n')
    })

    const build = (input: Omit<Parameters<typeof buildProposal>[2], 'grouping'>, over: Partial<FactSheet> = {}) =>
        buildProposal(root, sheet({ signals: [], ...over }), { grouping: 'agent', ...input })

    it('an added connection is always proposed, even when both names verify', async () => {
        const built = await build({ added_connections: [{ ...LINK, protocol: ' SQL ', label: 'reads', is_async: false, scan_confidence: 'declared' } as never] })
        expect(built.request.connections).toEqual([
            {
                key: 'link:compose:api->compose:db',
                source: 'imp_api',
                target: 'imp_db',
                scan_confidence: 'proposed',
                evidence: [
                    { path: 'app.ts', status: 'verified', start_line: 1, end_line: 1 },
                    { path: 'app.ts', status: 'verified', start_line: 2, end_line: 2 },
                ],
                protocol: 'SQL',
                label: 'reads',
                is_async: false,
            },
        ])
        expect(built.problems).toEqual([])
        expect(built.lock.entries['link:compose:api->compose:db']).toEqual([
            { ...API_LINE, sha256: createHash('sha256').update('const api = start()').digest('hex') },
            { ...DB_LINE, sha256: createHash('sha256').update('connect(db)').digest('hex') },
        ])
        expect(importProposalRequest.safeParse(built.request).success).toBe(true)
    })

    it('an added connection without lines is left out and says why', async () => {
        const built = await build({
            added_connections: [
                { ...LINK, source_refs: [] },
                { ...LINK, target_refs: [] },
                { ...LINK, source_refs: [], target_refs: [] },
            ],
        })
        expect(built.request.connections).toEqual([])
        expect(built.problems).toEqual([
            'Connection compose:api -> compose:db: no lines are cited for the source, so it was left out. Pass source_refs.',
            'Connection compose:api -> compose:db: no lines are cited for the target, so it was left out. Pass target_refs.',
            'Connection compose:api -> compose:db: no lines are cited for the source or the target, so it was left out. Pass source_refs and target_refs.',
        ])
    })

    it('an added connection with an unknown unit, both ends in one component or a key that is too long is left out', async () => {
        const unknown = await build({
            added_connections: [
                { ...LINK, source_unit_key: 'compose:nope' },
                { ...LINK, target_unit_key: 'compose:nope' },
                { ...LINK, source_unit_key: 'compose:x', target_unit_key: 'compose:y' },
            ],
        })
        expect(unknown.request.connections).toEqual([])
        expect(unknown.problems).toEqual([
            'Connection compose:nope -> compose:db: the source is not in the scan, so it was left out. Use unit keys from scan_repo, or ask in questions.',
            'Connection compose:api -> compose:nope: the target is not in the scan, so it was left out. Use unit keys from scan_repo, or ask in questions.',
            'Connection compose:x -> compose:y: the source and target are not in the scan, so it was left out. Use unit keys from scan_repo, or ask in questions.',
        ])

        const together = await build({
            components: [{ name: 'Shop', type: 'service', unit_keys: ['compose:api', 'compose:db'] }],
            added_connections: [LINK],
        })
        expect(together.request.connections).toEqual([])
        expect(together.problems).toEqual([
            'Connection compose:api -> compose:db: both ends are in one component, so it was left out. Put them in two components to send it.',
        ])

        const longKeys = ['a', 'b'].map((letter) => letter.repeat(300)) as [string, string]
        const long = await build(
            { added_connections: [{ ...LINK, source_unit_key: longKeys[0], target_unit_key: longKeys[1] }] },
            { units: [unit('api', { key: longKeys[0] }), unit('db', { key: longKeys[1] })] },
        )
        expect(long.request.connections).toEqual([])
        expect(long.problems).toEqual([
            `Connection ${'a'.repeat(100)}… -> ${'b'.repeat(100)}…: its key is over 512 characters, so it was left out. Raise it in questions instead.`,
        ])
    })

    it('an added connection that is already there is not sent twice', async () => {
        const declared = {
            key: 'compose:api->compose:db',
            source: 'compose:api',
            target: 'compose:db',
            protocol: null,
            evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }],
        }
        const known = await build({ added_connections: [LINK] }, { connections: [declared] })
        expect(known.request.connections!.map((c) => c.key)).toEqual(['compose:api->compose:db'])
        expect(known.problems).toEqual([
            'Connection compose:api -> compose:db: a declared connection already joins these components, so it was left out. Remove it from connections.',
        ])

        const asked = signal('api', 'DB_HOST')
        const resolved = await build(
            {
                resolutions: [{ signal_key: asked.key, kind: 'connection', target_unit_key: 'compose:db', source_refs: [API_LINE], target_refs: [DB_LINE] }],
                added_connections: [LINK],
            },
            { signals: [asked] },
        )
        expect(resolved.request.connections!.map((c) => c.key)).toEqual([`connection:${asked.key}`])
        expect(resolved.problems).toEqual([
            'Connection compose:api -> compose:db: a connection from your resolutions already joins these components, so it was left out. Remove it from connections.',
        ])

        const back = { ...LINK, source_unit_key: 'compose:db', target_unit_key: 'compose:api', source_refs: [DB_LINE], target_refs: [API_LINE] }
        const twice = await build({ added_connections: [LINK, LINK, back] })
        expect(twice.request.connections!.map((c) => c.key)).toEqual(['link:compose:api->compose:db', 'link:compose:db->compose:api'])
        expect(twice.problems).toEqual([
            'Connection compose:api -> compose:db: an earlier entry in connections already joins these components, so it was left out. Remove it from connections.',
        ])
    })

    it('added connections over the limit are counted', async () => {
        const units = Array.from({ length: 24 }, (_, i) => unit(`u${i}`))
        const links = units
            .flatMap((from) => units.filter((to) => to !== from).map((to) => ({ ...LINK, source_unit_key: from.key, target_unit_key: to.key })))
            .slice(0, 503)
        const built = await build({ added_connections: links }, { units })
        expect(built.request.connections).toHaveLength(500)
        expect(built.problems).toContain(
            '3 added connections were not sent (the limit is 500). Group more units into each component, or narrow the scan with scope_path.',
        )
        expect(built.problems.filter((line) => line.includes('were not sent'))).toHaveLength(1)
        expect(capProblems(built.request)).toEqual([])
    })

    it('an added question reaches open questions without a signal', async () => {
        const asked = signal('api', 'CACHE_HOST')
        const built = await build(
            { added_questions: [{ text: '  What sends the mail?  ', refs: [OTHER_LINE] }, { text: 'What sends the mail?' }] },
            { signals: [asked] },
        )
        const hash = createHash('sha256').update('What sends the mail?').digest('hex').slice(0, 16)
        expect(built.request.open_questions!.map((q) => q.key)).toEqual([`question:${asked.key}`, `question:added:${hash}`])
        expect(built.request.open_questions![1]).toEqual({
            key: `question:added:${hash}`,
            text: 'What sends the mail?',
            evidence: [{ path: 'app.ts', status: 'verified', start_line: 3, end_line: 3 }],
        })
        expect(built.problems).toEqual(['Question "What sends the mail?" was passed more than once; only the first was sent.'])
        expect(built.request.coverage).toEqual({ signals_total: 1, signals_closed: 0, dismissed: 0 })
        expect(importProposalRequest.safeParse(built.request).success).toBe(true)
    })

    describe('two signals onto one pair', () => {
        const low = signal('api', 'CACHE_HOST')
        const high = signal('api', 'DB_HOST')
        const good = (key: string) => ({ signal_key: key, kind: 'connection' as const, target_unit_key: 'compose:db', source_refs: [API_LINE], target_refs: [DB_LINE] })
        const weak = (key: string) => ({ signal_key: key, kind: 'connection' as const, target_unit_key: 'compose:db', source_refs: [API_LINE], target_refs: [OTHER_LINE] })
        const line = `api -> db: signals ${low.key} and ${high.key} were resolved into the same connection, so one is sent.`

        it('two signals resolved into one pair send one connection', async () => {
            const built = await build({ resolutions: [good(low.key), good(high.key)] }, { signals: [low, high] })
            expect(built.request.connections!.map((c) => c.key)).toEqual([`connection:${low.key}`])
            expect(built.lock.resolutions[low.key]).toEqual({ kind: 'connection', connection_key: `connection:${low.key}` })
            expect(built.lock.resolutions[high.key]).toEqual({ kind: 'connection', connection_key: `connection:${low.key}` })
            expect(built.request.coverage).toEqual({ signals_total: 2, signals_closed: 2, dismissed: 0 })
            expect(built.problems).toEqual([line])
        })

        it('the shared connection does not depend on the order given', async () => {
            const forward = await build({ resolutions: [good(low.key), weak(high.key)] }, { signals: [low, high] })
            const backward = await build({ resolutions: [weak(high.key), good(low.key)] }, { signals: [low, high] })
            expect(backward.request.connections).toEqual(forward.request.connections)
            expect(backward.request.connections![0]!.scan_confidence).toBe('anchored')
            expect(backward.problems).toEqual(forward.problems)
            expect(backward.problems).toEqual([line])
        })

        it('the lower signal key keeps its confidence', async () => {
            const built = await build({ resolutions: [weak(low.key), good(high.key)] }, { signals: [low, high] })
            expect(built.request.connections).toHaveLength(1)
            expect(built.request.connections![0]!.key).toBe(`connection:${low.key}`)
            expect(built.request.connections![0]!.scan_confidence).toBe('proposed')
            expect(built.problems).toEqual(['api -> db: no cited line holds "db", so a person decides it.', line])
        })

        it('opposite directions are two connections', async () => {
            const back = { signal_key: high.key, kind: 'connection' as const, source_unit_key: 'compose:db', target_unit_key: 'compose:api', source_refs: [DB_LINE], target_refs: [API_LINE] }
            const built = await build({ resolutions: [good(low.key), back] }, { signals: [low, high] })
            expect(built.request.connections!.map((c) => c.key)).toEqual([`connection:${low.key}`, `connection:${high.key}`])
            expect(built.request.coverage).toEqual({ signals_total: 2, signals_closed: 2, dismissed: 0 })
            expect(built.problems).toEqual([])
        })

        it('a resolution onto a declared pair still points at the declared connection', async () => {
            const declared = { key: 'compose:api->compose:db', source: 'compose:api', target: 'compose:db', protocol: null, evidence: [{ path: 'docker-compose.yml', start_line: 1, end_line: 2 }] }
            const built = await build({ resolutions: [good(low.key), good(high.key)] }, { signals: [low, high], connections: [declared] })
            expect(built.request.connections!.map((c) => c.key)).toEqual(['compose:api->compose:db'])
            expect(built.lock.resolutions[low.key]).toEqual({ kind: 'connection', connection_key: 'compose:api->compose:db' })
            expect(built.lock.resolutions[high.key]).toEqual({ kind: 'connection', connection_key: 'compose:api->compose:db' })
            expect(built.problems).toEqual([])
        })
    })

    it('the note names the missing name', async () => {
        const asked = signal('api', 'DB_HOST')
        const resolve = (source: typeof API_LINE, target: typeof API_LINE) =>
            build(
                { resolutions: [{ signal_key: asked.key, kind: 'connection', target_unit_key: 'compose:db', source_refs: [source], target_refs: [target] }] },
                { signals: [asked] },
            )
        const half = await resolve(API_LINE, OTHER_LINE)
        expect(half.request.connections![0]!.scan_confidence).toBe('proposed')
        expect(half.problems).toEqual(['api -> db: no cited line holds "db", so a person decides it.'])
        expect((await resolve(OTHER_LINE, OTHER_LINE)).problems).toEqual(['api -> db: no cited line holds "api" or "db", so a person decides it.'])
        const both = await resolve(API_LINE, DB_LINE)
        expect(both.request.connections![0]!.scan_confidence).toBe('anchored')
        expect(both.problems).toEqual([])

        const added = await build({ added_connections: [{ ...LINK, source_refs: [OTHER_LINE] }] })
        expect(added.request.connections).toHaveLength(1)
        expect(added.problems).toEqual(['api -> db: no cited line holds "api", so a person decides it.'])
    })

    it('an added connection changes the digest', async () => {
        const plain = await build({})
        expect((await build({ added_connections: [], added_questions: [] })).digest).toBe(plain.digest)
        const linked = await build({ added_connections: [LINK] })
        expect(linked.digest).not.toBe(plain.digest)
        expect((await build({ added_connections: [LINK] })).digest).toBe(linked.digest)
        expect((await build({ added_questions: [{ text: 'Why?' }] })).digest).not.toBe(plain.digest)
    })

    it('a blank question is left out and an unreadable citation says why', async () => {
        const built = await build({
            added_questions: [{ text: ' \n ' }, { text: 'What is this?', refs: [{ path: 'gone.ts', start_line: 1, end_line: 1 }] }],
        })
        expect(built.request.open_questions!.map((q) => q.text)).toEqual(['What is this?'])
        expect(built.request.open_questions![0]!.evidence).toEqual([
            { path: 'gone.ts', status: 'failed', start_line: 1, end_line: 1, reason: 'file not found' },
        ])
        expect(built.problems).toEqual(['Question 1: its text is blank, so it was left out. Write what you want the person to answer.'])
    })

    it('citations and text past their limits are cut with a note', async () => {
        const built = await build({
            added_connections: [{ ...LINK, source_refs: Array.from({ length: 5 }, () => API_LINE) }],
            added_questions: [{ text: 'q'.repeat(501), refs: Array.from({ length: 7 }, () => API_LINE) }],
        })
        expect(built.request.connections![0]!.evidence).toHaveLength(5)
        expect(built.request.open_questions![0]!.text).toBe('q'.repeat(500))
        expect(built.request.open_questions![0]!.evidence).toHaveLength(5)
        const label = `Question "${'q'.repeat(60)}…"`
        expect(built.problems).toEqual([
            'api -> db: 1 of its 6 citations were not sent (the limit is 5). Cite fewer lines.',
            `${label} was cut to 500 characters. Shorten it to send all of it.`,
            `${label}: 2 of its 7 citations were not sent (the limit is 5). Cite fewer lines.`,
        ])

        const asked = signal('api', 'DB_HOST')
        const five = Array.from({ length: 5 }, () => API_LINE)
        const resolved = await build(
            { resolutions: [{ signal_key: asked.key, kind: 'connection', target_unit_key: 'compose:db', source_refs: five, target_refs: [DB_LINE] }] },
            { signals: [asked] },
        )
        expect(resolved.request.connections![0]!.scan_confidence).toBe('anchored')
        expect(resolved.request.connections![0]!.evidence).toEqual(five.map((line) => ({ ...line, status: 'verified' })))
        expect(resolved.problems).toEqual(['api -> db: 1 of its 6 citations were not sent (the limit is 5). Cite fewer lines.'])
    })

    it('more than 100 questions are refused by name', async () => {
        const questions = Array.from({ length: 98 }, (_, i) => ({ text: `Question number ${i}?` }))
        const { run, api } = setup([POST_OK])
        const refused = await run({ questions })
        expect(refused.isError).toBe(true)
        expect(text(refused)).toContain('questions: 101 (the limit is 100)')
        expect(api.calls).toEqual([])
        expect((await run({ questions: questions.slice(1) })).isError).toBeFalsy()
    })
})

describe('question text', () => {
    it('no question text contains a unit key', async () => {
        const manifestUnit = unit('.', { key: 'manifest:.', canonical_key: 'manifest:.', name: 'root', source: 'manifests' })
        const orphan: ScanSignal = { ...signal('ghost', 'DB_HOST'), key: 'signal:k8s:ghost:DB_HOST', from: 'k8s:ghost' }
        const rootSignal: ScanSignal = { ...signal('.', 'CACHE_HOST'), key: 'signal:manifest:.:CACHE_HOST', from: 'manifest:.' }
        held.sheet = sheet({ units: [manifestUnit, unit('api')], signals: [rootSignal, orphan, signal('api', 'DB_HOST')] })
        const { request } = await buildProposal(root, held.sheet as FactSheet, { grouping: 'scan_only' })
        const texts = (request.open_questions ?? []).map((q) => q.text)
        expect(texts.length).toBeGreaterThan(0)
        for (const text of texts) expect(text).not.toMatch(/\b(manifest|compose|k8s):/)
        expect(texts.some((t) => t.startsWith('shop may depend on'))).toBe(true)
    })
})

describe('parts named alike in two compose folders', () => {
    const COMPOSE_DB = 'services:\n  db:\n    image: postgres:16\n'

    /** A `db` service of the compose file in `folder` (`.` for the repo root), cited on the lines that name it. */
    async function folderDb(folder: string): Promise<ScanUnit> {
        const file = folder === '.' ? 'docker-compose.yml' : `${folder}/docker-compose.yml`
        await mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await writeFile(path.join(root, file), COMPOSE_DB)
        return unit('db', {
            key: folder === '.' ? 'compose:db' : `compose:${folder}:db`,
            canonical_key: 'service:db',
            identity: 'weak',
            kind: 'database',
            evidence: [{ path: file, start_line: 2, end_line: 3 }],
        })
    }

    function namesOf(request: { components: { name: string; unit_keys?: string[] | undefined }[] }): [string, string][] {
        return request.components.map((c) => [c.unit_keys?.[0] ?? '', c.name])
    }

    it('names two same-named parts by their folders', async () => {
        const a = await folderDb('svc-a')
        const b = await folderDb('svc-b')
        const { run, api } = setup([POST_OK], sheet({ units: [a, b], signals: [] }))
        const parts = (first: ScanUnit, second: ScanUnit): ProposeInput['components'] => [
            { name: 'db', type: 'database', unit_keys: [first.key] },
            { name: 'db', type: 'database', unit_keys: [second.key] },
        ]
        const dry = await run({ components: parts(a, b) })
        expect((await run({ components: parts(a, b), confirm_digest: digestOf(dry) })).isError).toBeFalsy()
        // The second send lists the parts the other way round; each keeps the id it was given.
        const again = await run({ components: parts(b, a) })
        expect((await run({ components: parts(b, a), confirm_digest: digestOf(again) })).isError).toBeFalsy()

        const [first, second] = posts(api).map((call) => call.body as { components: { id: string; name: string; unit_keys: string[]; evidence: { status: string }[] }[] })
        expect(namesOf(first!)).toEqual([
            ['compose:svc-a:db', 'db (svc-a)'],
            ['compose:svc-b:db', 'db (svc-b)'],
        ])
        expect(namesOf(second!)).toEqual([
            ['compose:svc-b:db', 'db (svc-b)'],
            ['compose:svc-a:db', 'db (svc-a)'],
        ])
        for (const body of [first!, second!]) {
            for (const part of body.components) expect(part.evidence.map((e) => e.status)).toEqual(['verified'])
        }
        const ids = (body: typeof first) => Object.fromEntries(body!.components.map((c) => [c.unit_keys[0], c.id]))
        expect(ids(first)).toEqual({ 'compose:svc-a:db': 'imp_db', 'compose:svc-b:db': 'imp_db_2' })
        expect(ids(second)).toEqual(ids(first))
    })

    it('leaves a name the agent made unique', async () => {
        const a = await folderDb('svc-a')
        const b = await folderDb('svc-b')
        const built = await buildProposal(root, sheet({ units: [a, b], signals: [] }), {
            grouping: 'agent',
            components: [
                { name: 'orders db', type: 'database', unit_keys: [a.key] },
                { name: 'billing db', type: 'database', unit_keys: [b.key] },
            ],
        })
        expect(namesOf(built.request)).toEqual([
            ['compose:svc-a:db', 'orders db'],
            ['compose:svc-b:db', 'billing db'],
        ])
    })

    it('names the root service plainly beside a folder\'s', async () => {
        const top = await folderDb('.')
        const b = await folderDb('svc-b')
        const fact = sheet({ units: [top, b], signals: [] })
        const scanOnly = await buildProposal(root, fact, { grouping: 'scan_only' })
        expect(namesOf(scanOnly.request)).toEqual([
            ['compose:db', 'db'],
            ['compose:svc-b:db', 'db (svc-b)'],
        ])
        const agent = await buildProposal(root, fact, {
            grouping: 'agent',
            components: [
                { name: 'DB ', type: 'database', unit_keys: [top.key] },
                { name: 'db', type: 'database', unit_keys: [b.key] },
            ],
        })
        expect(namesOf(agent.request)).toEqual([
            ['compose:db', 'DB'],
            ['compose:svc-b:db', 'db (svc-b)'],
        ])
        for (const part of agent.request.components) expect(part.evidence?.map((e) => e.status)).toEqual(['verified'])
    })

    it('leaves a part of two folders, one folder, or a name past the limit as it was', async () => {
        const a = await folderDb('svc-a')
        const b = await folderDb('svc-b')
        const mixed = await buildProposal(root, sheet({ units: [a, b, unit('api')], signals: [] }), {
            grouping: 'agent',
            components: [
                { name: 'db', type: 'database', unit_keys: [a.key, b.key] },
                { name: 'db', type: 'service', unit_keys: ['compose:api'] },
            ],
        })
        expect(mixed.request.components.map((c) => c.name)).toEqual(['db', 'db'])

        const lone = await buildProposal(root, sheet({ units: [a, unit('api')], signals: [] }), { grouping: 'scan_only' })
        expect(lone.request.components.map((c) => c.name)).toEqual(['db', 'api'])

        const long = 'd'.repeat(255)
        const wide = await buildProposal(root, sheet({ units: [a, b], signals: [] }), {
            grouping: 'agent',
            components: [
                { name: long, type: 'database', unit_keys: [a.key] },
                { name: long, type: 'database', unit_keys: [b.key] },
            ],
        })
        expect(wide.request.components.map((c) => c.name)).toEqual([long, long])
    })
})
