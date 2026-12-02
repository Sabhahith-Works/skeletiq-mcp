/**
 * `scan_repo` and `propose_import` through the harness: what each sends, and when.
 */

import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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

    it('refuses a stale digest without a request', async () => {
        const result = await harness!.call('propose_import', { repo_root: root, confirm_digest: 'stale' })

        expect(result.isError).toBe(true)
        expect(importCalls()).toEqual([])
    })
})
