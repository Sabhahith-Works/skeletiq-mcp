/**
 * `scan_repo` and `propose_import` through the harness: what each sends, and when.
 */

import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { hashLines } from '../src/scan/lockfile.js'
import { baseRoutes, fakeApi, startHarness, type FakeApi, type Harness, type ToolCallResult } from './harness.js'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-repo')

const FILED = {
    id: 'p-new',
    kind: 'proposal',
    status: 'pending',
    replaced: false,
    review_url: 'https://app.test.invalid/import/p-new',
    counts: { components: 3 },
    expires_at: null,
}

let harness: Harness | undefined
let api: FakeApi
let root: string

beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'skq-scan-tools-'))
    await cp(FIXTURE, root, { recursive: true })
    api = fakeApi(baseRoutes([{ match: 'POST /api/v1/import-proposals', status: 201, body: FILED }]))
    harness = await startHarness(api.fetch)
})

afterEach(async () => {
    await harness?.close()
    harness = undefined
    await rm(root, { recursive: true, force: true })
})

function text(result: ToolCallResult): string {
    return result.content.map((block) => block.text ?? '').join('\n')
}

function importCalls(): FakeApi['calls'] {
    return api.calls.filter((call) => call.url.includes('/import-proposals'))
}

describe('scan_repo', () => {
    it('returns the preview of the fixture repo and makes no request', async () => {
        const result = await harness!.call('scan_repo', { repo_root: root })

        expect(result.isError).toBeFalsy()
        expect(result.structuredContent?.['units']).toBeGreaterThan(0)
        expect(text(result).length).toBeGreaterThan(0)
        expect(api.calls).toEqual([])
    })

    it('fails in words when repo_root cannot be read', async () => {
        const result = await harness!.call('scan_repo', { repo_root: path.join(root, 'missing') })

        expect(result.isError).toBe(true)
        expect(text(result)).toMatch(/cannot be read/)
    })
})

describe('propose_import', () => {
    it('without a digest makes no request and returns one', async () => {
        const result = await harness!.call('propose_import', { repo_root: root })

        expect(result.isError).toBeFalsy()
        expect(typeof result.structuredContent?.['digest']).toBe('string')
        expect(text(result)).toMatch(/Dry run: nothing was sent/)
        expect(importCalls()).toEqual([])
    })

    it('with the digest posts once to /import-proposals and returns the review link', async () => {
        const dry = await harness!.call('propose_import', { repo_root: root })
        const digest = String(dry.structuredContent?.['digest'])

        const sent = await harness!.call('propose_import', { repo_root: root, confirm_digest: digest })

        expect(sent.isError).toBeFalsy()
        const posts = importCalls().filter((call) => call.method === 'POST')
        expect(posts).toHaveLength(1)
        expect(new URL(posts[0]!.url).pathname).toBe('/api/v1/import-proposals')
        expect(text(sent)).toContain(FILED.review_url)
    })

    it('a dry run with a secret in a component name is refused before any section is printed', async () => {
        const result = await harness!.call('propose_import', {
            repo_root: root,
            show: 'components',
            components: [{ name: 'api password: hunter2xyz', type: 'service', unit_keys: ['compose:api'] }],
        })

        expect(result.isError).toBe(true)
        expect(text(result)).toContain('components[0].name (rule yaml-credential')
        expect(text(result)).toMatch(/Nothing was shown or sent\.$/)
        expect(text(result)).not.toContain('## components')
        expect(JSON.stringify(result)).not.toContain('hunter2xyz')
        expect(result.structuredContent).toBeUndefined()
        expect(api.calls).toEqual([])
    })

    it('refuses a stale digest without a request', async () => {
        const result = await harness!.call('propose_import', { repo_root: root, confirm_digest: 'stale' })

        expect(result.isError).toBe(true)
        expect(importCalls()).toEqual([])
    })
})

describe('oversized files', () => {
    it('a re-scan answer that withheld gone parts names the unread file and the next step', async () => {
        await writeFile(path.join(root, 'docker-compose.big.yml'), 'x'.repeat(1_200_000))
        await harness!.close()
        api = fakeApi(
            baseRoutes([
                { match: 'POST /api/v1/import-proposals', status: 201, body: { ...FILED, kind: 'observation', differences: 1, gone_withheld: 2 } },
            ]),
        )
        harness = await startHarness(api.fetch)
        const dry = await harness.call('propose_import', { repo_root: root })
        const sent = await harness.call('propose_import', { repo_root: root, confirm_digest: String(dry.structuredContent?.['digest']) })

        expect(text(sent)).toContain('2 parts were not marked as gone because the scan could not read 1 file (docker-compose.big.yml).')
        expect(text(sent)).toMatch(/import-ignore.*scan again/)
    })

    it('a large YAML file the lockfile cites is read-limited as too_large, not large_unread', async () => {
        await writeFile(path.join(root, 'k8s-big.yaml'), 'x'.repeat(1_200_000))
        await mkdir(path.join(root, '.skeletiq'), { recursive: true })
        const lock = {
            version: 1,
            commit: null,
            last_proposal_id: null,
            project_id: null,
            entries: { 'service:a': [{ path: 'k8s-big.yaml', start_line: 1, end_line: 1, sha256: hashLines('x') }] },
            resolutions: {},
        }
        await writeFile(path.join(root, '.skeletiq', 'scan.lock.json'), JSON.stringify(lock))
        const result = await harness!.call('scan_repo', { repo_root: root })
        const counts = result.structuredContent?.['skipped_counts'] as Record<string, number>
        expect(counts['too_large']).toBe(1)
        expect(counts['large_unread']).toBeUndefined()
    })

    it('a send keeps the lockfile citation of an oversized file it could not read', async () => {
        await writeFile(path.join(root, 'k8s-big.yaml'), 'x'.repeat(1_200_000))
        await mkdir(path.join(root, '.skeletiq'), { recursive: true })
        const lock = {
            version: 1,
            commit: null,
            last_proposal_id: null,
            project_id: null,
            entries: { 'service:a': [{ path: 'k8s-big.yaml', start_line: 1, end_line: 1, sha256: hashLines('x') }] },
            resolutions: {},
        }
        const lockPath = path.join(root, '.skeletiq', 'scan.lock.json')
        await writeFile(lockPath, JSON.stringify(lock))

        const dry = await harness!.call('propose_import', { repo_root: root })
        await harness!.call('propose_import', { repo_root: root, confirm_digest: String(dry.structuredContent?.['digest']) })

        const written = JSON.parse(await readFile(lockPath, 'utf8')) as { entries: Record<string, { path: string }[]> }
        expect(Object.values(written.entries).flat().map((entry) => entry.path)).toContain('k8s-big.yaml')

        const scan = await harness!.call('scan_repo', { repo_root: root })
        const counts = scan.structuredContent?.['skipped_counts'] as Record<string, number>
        expect(counts['too_large']).toBe(1)
        expect(counts['large_unread']).toBeUndefined()
    })
})
