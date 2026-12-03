/**
 * check_drift with the local scan: what it sends, what it leaves out, and what it says.
 */

import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { scanForDrift, type DriftDesign } from '../src/scan/drift.js'
import { hashLines } from '../src/scan/lockfile.js'
import type { FactSheet } from '../src/scan/types.js'
import { PROJECT_ID, baseRoutes, designRoutes, driftRoute, fakeApi, startHarness, type FakeApi, type Harness, type ToolCallResult } from './harness.js'

let override: ((sheet: FactSheet) => FactSheet) | null = null

vi.mock('../src/scan/scan.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../src/scan/scan.js')>()
    return {
        ...original,
        scanRepo: async (...args: Parameters<typeof original.scanRepo>) => {
            const sheet = await original.scanRepo(...args)
            return override ? override(sheet) : sheet
        },
    }
})

const { scanRepo } = await import('../src/scan/scan.js')

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-repo')

let harness: Harness | undefined
let api: FakeApi
let root: string
let sheet: FactSheet

beforeEach(async () => {
    override = null
    root = await mkdtemp(path.join(tmpdir(), 'skq-drift-'))
    await cp(FIXTURE, root, { recursive: true })
    sheet = await scanRepo(root)
})

afterEach(async () => {
    await harness?.close()
    harness = undefined
    await rm(root, { recursive: true, force: true })
})

type Part = { id: string; name: string; type: string; lifecycle?: string; scan_keys?: string[] }

async function start(parts: Part[], drift: Record<string, unknown> = {}, extra: ReturnType<typeof designRoutes> = []) {
    api = fakeApi(baseRoutes([driftRoute(drift), ...extra, ...designRoutes({ title: 'T', components: parts, connections: [] })]))
    harness = await startHarness(api.fetch)
}

function sent(): Record<string, unknown> {
    const call = api.calls.find((entry) => entry.url.includes('drift-check'))
    return call?.body as Record<string, unknown>
}

function text(result: ToolCallResult): string {
    return result.content.map((block) => block.text ?? '').join('\n')
}

const ownKey = (name: string) => `${sheet.repo.key}#${sheet.units.find((unit) => unit.name === name)!.key}`

describe('check_drift scan', () => {
    it('lists a matched new part in scan_found', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(sent().scan_found).toEqual(['c-web'])
        expect(sent().scan_missing).toEqual([])
    })

    it('matches by scan key before name', async () => {
        await start([{ id: 'c-front', name: 'Storefront', type: 'service', scan_keys: [ownKey('web')] }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().scan_found).toEqual(['c-front'])
    })

    it('sends an unmatched declared unit as an extra marked scan, after the agent extras', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        await harness!.call('check_drift', {
            project_id: PROJECT_ID,
            repo_root: root,
            components: [],
            scan: true,
            extra_components: [{ name: 'Agent Found Thing' }],
        })

        const extras = sent().extra_components as { name: string; found_by?: string }[]
        expect(extras[0]).toEqual({ name: 'Agent Found Thing' })
        const fromScan = extras.slice(1)
        expect(fromScan.map((extra) => extra.name).sort()).toEqual(['api', 'db'])
        expect(fromScan.every((extra) => extra.found_by === 'scan')).toBe(true)
    })

    it('does not report an existing part from another repo as missing', async () => {
        await start([
            { id: 'c-ghost', name: 'Ghost', type: 'service', lifecycle: 'existing', scan_keys: ['other/repo#service:ghost'] },
            { id: 'c-gone', name: 'Gone', type: 'service', lifecycle: 'existing', scan_keys: [`${sheet.repo.key}#service:gone`] },
        ])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().scan_missing).toEqual(['c-gone'])
    })

    it('test_shared_part_is_not_missing', async () => {
        await start([
            {
                id: 'c-shared',
                name: 'Shared',
                type: 'service',
                lifecycle: 'existing',
                scan_keys: [`${sheet.repo.key}#service:shared`, 'other/repo#service:shared'],
            },
        ])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().scan_missing).toEqual([])
    })

    it('sends no scan field with scan false', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: false })

        const body = sent()
        expect(Object.keys(body).filter((key) => key.startsWith('scan'))).toEqual([])
        expect(body.extra_components).toBeNull()
        expect(text(result)).not.toMatch(/local scan|Found by the scan|No longer found/)
    })

    it('keeps the report and says the scan was skipped when the design cannot be read', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }], {}, [
            { match: `GET /api/v1/architectures/22222222-2222-2222-2222-222222222222`, status: 404, body: { detail: 'gone' } },
        ])
        const result = await harness!.call('check_drift', {
            project_id: PROJECT_ID,
            repo_root: root,
            components: [],
            scan: true,
            extra_components: [{ name: 'Mine' }],
        })

        expect(result.isError).toBeFalsy()
        expect(text(result)).toMatch(/The local scan was skipped/)
        const body = sent()
        expect(Object.keys(body).filter((key) => key.startsWith('scan'))).toEqual([])
        expect(body.extra_components).toEqual([{ name: 'Mine' }])
    })

    it('test_old_server_ignores_scan_fields', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(sent().scan_found).toEqual(['c-web'])
        expect(text(result)).not.toMatch(/Found by the scan|No longer found/)
    })

    it('renders the scan block the server returns', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }], {
            scan: { found_new: [{ id: 'c-web', name: 'web', type: 'service' }], not_found_existing: [{ id: 'c-old', name: 'Old', type: 'service' }] },
        })
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(text(result)).toMatch(/Found by the scan/)
        expect(text(result)).toMatch(/No longer found in code \(1\): Old \(c-old\)/)
    })

    it('test_cut_scan_reports_nothing_missing', async () => {
        override = (s) => ({ ...s, truncated: true })
        await start(
            [
                { id: 'c-gone', name: 'Gone', type: 'service', lifecycle: 'existing', scan_keys: [`${sheet.repo.key}#service:gone`] },
            ],
            { scan: { withheld: 'cut_short' } },
        )
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        const body = sent()
        expect('scan_missing' in body).toBe(false)
        expect(body.scan_withheld).toBe('cut_short')
        expect((body.extra_components as unknown[]).length).toBe(3)
        expect(text(result)).toMatch(/The local scan stopped early \(the 20,000-file limit\), so no part is reported missing/)
    })

    it('a response that says paused explains that the scan\'s findings were left out', async () => {
        override = (s) => ({ ...s, truncated: true })
        await start([], { scan: { withheld: 'paused' } })
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(text(result)).toContain(
            'Code import is paused on this server, so what the local scan found was left out of this report. Your own report was recorded.',
        )
        expect(text(result)).not.toMatch(/Sent from the local scan/)
        expect(text(result)).not.toMatch(/stopped early|reported as usual/)
    })

    it('a repo with a 1.2 MB package-lock.json still reports a removed part as missing', async () => {
        await writeFile(path.join(root, 'package-lock.json'), 'x'.repeat(1_200_000))
        await start([{ id: 'c-gone', name: 'Gone', type: 'service', lifecycle: 'existing', scan_keys: [`${sheet.repo.key}#service:gone`] }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().scan_missing).toEqual(['c-gone'])
        expect('scan_withheld' in sent()).toBe(false)
    })

    it('an oversized compose file withholds and the text names that path', async () => {
        await writeFile(path.join(root, 'docker-compose.big.yml'), 'x'.repeat(1_200_000))
        await start(
            [{ id: 'c-gone', name: 'Gone', type: 'service', lifecycle: 'existing', scan_keys: [`${sheet.repo.key}#service:gone`] }],
            { scan: { withheld: 'unread_files' } },
        )
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().scan_withheld).toBe('unread_files')
        expect(text(result)).toMatch(/could not read 1 file it needed \(docker-compose\.big\.yml\)/)
    })

    it('more than 5 unread files: the text names the first 5 and how many more', async () => {
        const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((letter) => `docker-compose.${letter}.yml`)
        for (const name of names) await writeFile(path.join(root, name), 'x'.repeat(1_200_000))
        await start([], { scan: { withheld: 'unread_files' } })
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(text(result)).toContain(`could not read 7 files it needed (${names.slice(0, 5).join(', ')}, and 2 more)`)
        expect(text(result)).not.toContain(names[5]!)
        expect(text(result)).not.toContain(names[6]!)
    })

    it('a large YAML file the lockfile cites is unread, not gone', async () => {
        await writeFile(path.join(root, 'k8s-big.yaml'), 'x'.repeat(1_200_000))
        await mkdir(path.join(root, '.skeletiq'), { recursive: true })
        const lock = {
            version: 1,
            commit: null,
            last_proposal_id: null,
            project_id: null,
            entries: { 'service:gone': [{ path: 'k8s-big.yaml', start_line: 1, end_line: 1, sha256: hashLines('x') }] },
            resolutions: {},
        }
        await writeFile(path.join(root, '.skeletiq', 'scan.lock.json'), JSON.stringify(lock))
        await start(
            [{ id: 'c-gone', name: 'Gone', type: 'service', lifecycle: 'existing', scan_keys: [`${sheet.repo.key}#service:gone`] }],
            { scan: { withheld: 'unread_files' } },
        )
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(sent().scan_withheld).toBe('unread_files')
        expect('scan_missing' in sent()).toBe(false)
        expect(text(result)).toContain('k8s-big.yaml')
    })

    it('neither withheld text mentions scope_path', async () => {
        override = (s) => ({ ...s, truncated: true })
        await start([], { scan: { withheld: 'cut_short' } })
        const cut = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })
        expect(text(cut)).toMatch(/stopped early/)
        expect(text(cut)).not.toMatch(/scope_path/)
        await harness!.close()
        harness = undefined

        override = (s) => ({ ...s, skipped_counts: { ...s.skipped_counts, unparseable: 1 } })
        await start([], { scan: { withheld: 'unread_files' } })
        const unread = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })
        expect(text(unread)).toMatch(/could not read/)
        expect(text(unread)).not.toMatch(/scope_path/)
    })

    it('test_unread_file_reports_nothing_missing', async () => {
        override = (s) => ({ ...s, skipped_counts: { ...s.skipped_counts, unparseable: 1 } })
        await start(
            [{ id: 'c-gone', name: 'Gone', type: 'service', lifecycle: 'existing', scan_keys: [`${sheet.repo.key}#service:gone`] }],
            { scan: { withheld: 'unread_files' } },
        )
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        const body = sent()
        expect('scan_missing' in body).toBe(false)
        expect(body.scan_withheld).toBe('unread_files')
        expect(text(result)).toMatch(/could not read 1 file it needed, so no part is reported missing/)
    })

    it('test_secret_in_scan_extra_drops_scan_fields', async () => {
        override = (s) => ({
            ...s,
            units: [
                ...s.units,
                {
                    key: 'service:leaky',
                    canonical_key: 'service:leaky',
                    identity: 'strong',
                    kind: 'service',
                    name: 'AKIAABCDEFGHIJKLMNOP',
                    technology: null,
                    state: 'declared',
                    source: 'test',
                    evidence: [{ path: 'deploy/leaky.yaml', start_line: 1, end_line: 2 }],
                },
            ],
        })
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        const result = await harness!.call('check_drift', {
            project_id: PROJECT_ID,
            repo_root: root,
            components: [],
            scan: true,
            extra_components: [{ name: 'Mine' }],
        })

        const body = sent()
        expect(Object.keys(body).filter((key) => key.startsWith('scan'))).toEqual([])
        expect(body.extra_components).toEqual([{ name: 'Mine' }])
        expect(text(result)).toMatch(/extra_components\[\d+\]\.name/)
        expect(text(result)).toMatch(/deploy\/leaky\.yaml/)
        expect(text(result)).not.toMatch(/AKIAABCDEFGHIJKLMNOP/)
    })

    it('keeps the agent extras within the cap and says how many scan items were left out', async () => {
        await start([])
        const mine = Array.from({ length: 199 }, (_, index) => ({ name: `Mine ${index}` }))
        const result = await harness!.call('check_drift', {
            project_id: PROJECT_ID,
            repo_root: root,
            components: [],
            scan: true,
            extra_components: mine,
        })

        const extras = sent().extra_components as { name: string }[]
        expect(extras.length).toBe(200)
        expect(extras.slice(0, 199)).toEqual(mine)
        expect(text(result)).toContain('2 item(s) the scan found were left out of the report')
    })

    it('clips a long unit name, technology and protocol to what the API accepts', async () => {
        override = (s) => ({
            ...s,
            units: s.units.map((unit) =>
                unit.name === 'db' ? { ...unit, name: 'n'.repeat(300), technology: 't'.repeat(300) } : unit,
            ),
            connections: s.connections.map((connection) => ({ ...connection, protocol: 'p'.repeat(100) })),
        })
        await start([])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(result.isError).toBeFalsy()
        const body = sent()
        const extras = body.extra_components as { name: string; technology?: string }[]
        const long = extras.find((extra) => extra.name.startsWith('nnn'))!
        expect(long.name.length).toBe(255)
        expect(long.technology?.length).toBe(255)
        const edges = body.extra_connections as { protocol?: string }[]
        expect(edges.length).toBeGreaterThan(0)
        expect(edges.every((edge) => edge.protocol === undefined || edge.protocol.length === 64)).toBe(true)
    })

    it('sends the design component name for an endpoint matched by scan key', async () => {
        api = fakeApi(
            baseRoutes([
                driftRoute({}),
                ...designRoutes({
                    title: 'T',
                    components: [{ id: 'c-gate', name: 'Gateway', type: 'service', scan_keys: [ownKey('api')] }],
                    connections: [],
                }),
            ]),
        )
        harness = await startHarness(api.fetch)
        await harness.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        const edges = sent().extra_connections as { source: string; target: string }[]
        expect(edges).toEqual([expect.objectContaining({ source: 'Gateway', target: 'db' })])
    })
})

describe('check_drift scan default', () => {
    const scanBody = () => Object.keys(sent()).filter((key) => key.startsWith('scan'))

    it('sends no scan findings and walks no file for a design with no scan_keys', async () => {
        const scanned = vi.fn()
        override = (s) => {
            scanned()
            return s
        }
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(scanned).not.toHaveBeenCalled()
        expect(scanBody()).toEqual([])
        expect(sent().extra_components).toBeNull()
        expect(text(result)).not.toMatch(/local scan|Sent from/)
    })

    it('a design imported from another repo sends nothing from this one', async () => {
        const scanned = vi.fn()
        override = (s) => {
            scanned()
            return s
        }
        await start([{ id: 'c-other', name: 'Other', type: 'service', scan_keys: ['other/repo#service:other'] }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(scanned).not.toHaveBeenCalled()
        expect(scanBody()).toEqual([])
    })

    it('scans a design with no scan_keys when scan is true', async () => {
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(sent().scan_found).toEqual(['c-web'])
    })

    it('scans an imported design by default and lists what it sent', async () => {
        await start([{ id: 'c-own', name: 'Own', type: 'service', scan_keys: [`${sheet.repo.key}#service:own`] }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().scan_found).toBeDefined()
        const names = [
            ...(sent().extra_components as { name: string }[]).map((extra) => extra.name),
            ...(sent().extra_connections as { source: string; target: string }[]).map((edge) => `${edge.source} → ${edge.target}`),
        ]
        expect(sent().extra_components).toHaveLength(3)
        const connectionCount = (sent().extra_connections as unknown[]).length
        expect(names).toHaveLength(3 + connectionCount)
        expect(text(result)).toContain(
            `Sent from the local scan: 3 parts and ${connectionCount} connections the design does not have (${names.join(', ')}). Pass scan: false to send only your own report.`,
        )
    })

    it('says nothing was sent when the scan ran and the design holds everything it found', async () => {
        override = (s) => ({ ...s, units: s.units.filter((unit) => unit.name === 'web'), connections: [] })
        await start([{ id: 'c-web', name: 'web', type: 'service' }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        expect(sent().scan_found).toEqual(['c-web'])
        expect(sent().extra_components).toBeNull()
        expect(text(result)).toContain(
            'Sent from the local scan: 0 parts and 0 connections the design does not have. Pass scan: false to send only your own report.',
        )
    })

    it('lists at most ten sent names and counts the rest', async () => {
        override = (s) => ({
            ...s,
            connections: [],
            units: Array.from({ length: 13 }, (_, index) => ({
                key: `service:extra-${index}`,
                canonical_key: `service:extra-${index}`,
                identity: 'strong' as const,
                kind: 'service' as const,
                name: `Extra${String.fromCharCode(97 + index)}`,
                technology: null,
                state: 'declared' as const,
                source: 'test',
                evidence: [{ path: `deploy/extra-${index}.yaml`, start_line: 1, end_line: 2 }],
            })),
        })
        await start([])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: true })

        const names = (sent().extra_components as { name: string }[]).map((extra) => extra.name)
        expect(names).toHaveLength(13)
        const line = text(result).split('\n').find((entry) => entry.startsWith('Sent from the local scan'))!
        expect(line).toContain(`(${names.slice(0, 10).join(', ')}, and 3 more)`)
        expect(line).not.toContain(names[10])
    })

    it('scan false never scans an imported design', async () => {
        await start([{ id: 'c-own', name: 'Own', type: 'service', scan_keys: [`${sheet.repo.key}#service:own`] }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [], scan: false })

        expect(scanBody()).toEqual([])
        expect(text(result)).not.toMatch(/Sent from/)
    })
})

describe('check_drift default covers', () => {
    const twoRepos = () => [
        { id: 'c-own', name: 'Own', type: 'service', scan_keys: [`${sheet.repo.key}#service:own`] },
        { id: 'c-other', name: 'Other', type: 'service', scan_keys: ['other/repo#service:other'] },
        { id: 'c-plain', name: 'Plain', type: 'service' },
    ]

    it('takes covers from the import for the scanned repo', async () => {
        await start(twoRepos())
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().covers).toEqual(['c-own'])
        expect(text(result)).toContain('covers was taken from the import: 1 parts belong to this repo')
    })

    it('never overrides an explicit covers', async () => {
        await start(twoRepos())
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, covers: ['c-plain'], components: [] })

        expect(sent().covers).toEqual(['c-plain'])
        expect(text(result)).not.toContain('covers was taken from the import')
    })

    it('sends no covers when no imported part names this repo', async () => {
        await start([{ id: 'c-other', name: 'Other', type: 'service', scan_keys: ['other/repo#service:other'] }])
        const result = await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().covers).toBeNull()
        expect(text(result)).not.toContain('covers was taken from the import')
    })

    it('sends no covers when every imported part names this repo', async () => {
        await start([{ id: 'c-own', name: 'Own', type: 'service', scan_keys: [`${sheet.repo.key}#service:own`] }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().covers).toBeNull()
    })

    it('sends no covers for a design with no imported part', async () => {
        await start([{ id: 'c-plain', name: 'Plain', type: 'service' }])
        await harness!.call('check_drift', { project_id: PROJECT_ID, repo_root: root, components: [] })

        expect(sent().covers).toBeNull()
    })
})

describe('re-scan answer when the scan was cut short', () => {
    it('names the unread file and says how to scan everything', async () => {
        override = (s) => ({
            ...s,
            truncated: true,
            skipped: [...s.skipped, { path: 'deploy/big.yml', reason: 'too_large' }],
            skipped_counts: { ...s.skipped_counts, too_large: 1 },
        })
        api = fakeApi(
            baseRoutes([
                {
                    match: 'POST /api/v1/import-proposals',
                    status: 201,
                    body: {
                        id: 'p-new',
                        kind: 'observation',
                        status: 'pending',
                        replaced: false,
                        review_url: 'https://app.test.invalid/import/p-new',
                        counts: { components: 3 },
                        expires_at: null,
                        differences: 1,
                        gone_withheld: 2,
                    },
                },
            ]),
        )
        harness = await startHarness(api.fetch)
        const dry = await harness.call('propose_import', { repo_root: root })
        const result = await harness.call('propose_import', { repo_root: root, confirm_digest: String(dry.structuredContent?.['digest']) })

        expect(text(result)).toContain('the scan was cut short and could not read 1 file (deploy/big.yml)')
        expect(text(result)).toContain('import-ignore')
    })

    it('gives a next step when the scan was only cut short', async () => {
        override = (s) => ({ ...s, truncated: true })
        api = fakeApi(
            baseRoutes([
                {
                    match: 'POST /api/v1/import-proposals',
                    status: 201,
                    body: {
                        id: 'p-new',
                        kind: 'observation',
                        status: 'pending',
                        replaced: false,
                        review_url: 'https://app.test.invalid/import/p-new',
                        counts: { components: 3 },
                        expires_at: null,
                        differences: 1,
                        gone_withheld: 2,
                    },
                },
            ]),
        )
        harness = await startHarness(api.fetch)
        const dry = await harness.call('propose_import', { repo_root: root })
        const result = await harness.call('propose_import', { repo_root: root, confirm_digest: String(dry.structuredContent?.['digest']) })

        expect(text(result)).toContain('because the scan was cut short.')
        expect(text(result)).toContain('To scan everything, list folders to leave out in .skeletiq/import-ignore, then scan again.')
    })
})

describe('scanForDrift with parts from several repos', () => {
    const other = 'other/repo'
    const part = (id: string, name: string, keys?: string[], lifecycle?: string) => ({
        id,
        name,
        ...(keys ? { scan_keys: keys } : {}),
        ...(lifecycle ? { lifecycle } : {}),
    })
    const key = (name: string) => ownKey(name)
    const edges = (...pairs: [string, string][]) => pairs.map(([source, target]) => ({ source, target }))

    function ownParts() {
        return [part('c-api', 'api', [key('api')]), part('c-db', 'db', [key('db')]), part('c-web', 'web', [key('web')])]
    }

    it('an unchanged repo in a three-repo design reports no extra connection', () => {
        const design: DriftDesign = {
            components: [...ownParts(), part('f-api', 'API', [`${other}#service:api`]), part('f-web', 'Web', [`${other}#service:web`])],
            connections: edges(['c-api', 'c-db'], ['c-web', 'c-api'], ['f-web', 'f-api']),
        }
        const result = scanForDrift(sheet, design)

        expect(result.extra_connections).toEqual([])
        expect(result.extra_components).toEqual([])
    })

    it('a part from another repo is not matched by name', () => {
        const design: DriftDesign = {
            components: [part('f-api', 'API', [`${other}#service:api`]), part('f-web', 'Web', [`${other}#service:web`], 'existing')],
            connections: [],
        }
        const result = scanForDrift(sheet, design)

        expect(result.scan_found).toEqual([])
        expect(result.scan_missing).toEqual([])
        expect(result.extra_components.map((extra) => extra.name)).toContain('api')
    })

    it('a hand-drawn part with no scan key is still matched by name', () => {
        const result = scanForDrift(sheet, { components: [part('c-api', 'API')], connections: [] })

        expect(result.scan_found).toEqual(['c-api'])
        expect(result.extra_components.map((extra) => extra.name)).not.toContain('api')
    })

    it('a part whose own scan key is gone is still matched by name', () => {
        const result = scanForDrift(sheet, { components: [part('c-api', 'api', [`${sheet.repo.key}#service:renamed`])], connections: [] })

        expect(result.scan_found).toEqual(['c-api'])
    })

    it('two parts matched to one unit: a connection either holds is not extra', () => {
        const components = [part('c-api', 'api', [key('api')]), part('c-api2', 'api'), part('c-db', 'db', [key('db')])]
        for (const source of ['c-api', 'c-api2']) {
            const result = scanForDrift(sheet, { components, connections: edges([source, 'c-db']) })

            expect(result.extra_connections).toEqual([])
        }
    })

    it('a connection is named after the key-matched part before a name-matched one', () => {
        const design: DriftDesign = {
            components: [part('c-hand', 'api'), part('c-gate', 'Gateway', [key('api')]), part('c-db', 'db', [key('db')])],
            connections: [],
        }
        const result = scanForDrift(sheet, design)

        expect(result.extra_connections).toHaveLength(1)
        expect(result.extra_connections[0]).toMatchObject({ source: 'Gateway', target: 'db' })
    })
})
