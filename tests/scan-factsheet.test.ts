import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { canonicalKey, normalizeName } from '../src/scan/keys.js'
import { renderPreview } from '../src/scan/preview.js'
import { READERS, scanRepo, scanWith } from '../src/scan/scan.js'
import type { FactSheet } from '../src/scan/types.js'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-repo')

const temps: string[] = []
async function tempRepo(files: Record<string, string>): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'skeletiq-scan-'))
    temps.push(root)
    for (const [rel, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
        await writeFile(path.join(root, rel), text)
    }
    return root
}
afterEach(async () => {
    for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('scanRepo', () => {
    it('test_same_commit_twice_is_identical', async () => {
        const first = await scanRepo(FIXTURE)
        const second = await scanRepo(FIXTURE)
        expect(second).toEqual(first)
        expect(JSON.stringify(second)).toBe(JSON.stringify(first))
        expect(JSON.stringify(first)).not.toContain(FIXTURE)
    })

    it('merges a compose service, its Dockerfile and its manifest into one unit with three citations', async () => {
        const sheet = await scanRepo(FIXTURE)
        const keys = sheet.units.map((u) => u.key)
        expect(keys).toContain('compose:api')
        expect(keys).not.toContain('dockerfile:services/api')
        expect(keys).not.toContain('manifest:services/api')
        const api = sheet.units.find((u) => u.key === 'compose:api')
        const paths = api?.evidence.map((e) => e.path)
        expect(paths).toContain('compose.yaml')
        expect(paths).toContain('services/api/Dockerfile')
        expect(paths).toContain('services/api/package.json')
        expect(api?.technology).toBe('Express')
        expect(sheet.units.find((u) => u.key === 'compose:web')?.technology).toBe('Next.js')
        expect(sheet.units.find((u) => u.key === 'compose:db')).toMatchObject({ kind: 'database', technology: 'PostgreSQL' })
    })

    it('keeps a Dockerfile no compose service points at as its own unit', async () => {
        const root = await tempRepo({ 'tools/Dockerfile': 'FROM node:20\nCMD ["node","x.js"]\n' })
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => u.key)).toEqual(['dockerfile:tools'])
    })

    it('marks a generic name weak and a specific one strong', async () => {
        expect(canonicalKey({ key: 'compose:db', kind: 'database', name: 'db' }).identity).toBe('weak')
        expect(canonicalKey({ key: 'compose:Web', kind: 'service', name: 'Web' }).identity).toBe('weak')
        expect(canonicalKey({ key: 'compose:billing', kind: 'service', name: 'billing' }).identity).toBe('strong')
        expect(canonicalKey({ key: 'compose:x', kind: 'queue', name: 'x', resource: { queue: 'Orders-Created' } })).toEqual({
            canonical_key: 'queue:orderscreated',
            identity: 'strong',
        })
        expect(normalizeName('Ｏrders_API-v2')).toBe('ordersapiv2')
        const sheet = await scanRepo(FIXTURE)
        expect(sheet.units.find((u) => u.key === 'compose:db')?.identity).toBe('weak')
    })

    it('gives every unit a citation', async () => {
        const sheet = await scanRepo(FIXTURE)
        expect(sheet.units.length).toBeGreaterThanOrEqual(4)
        for (const unit of sheet.units) expect(unit.evidence.length).toBeGreaterThan(0)
    })

    it('attaches the OpenAPI file to the unit whose directory holds it', async () => {
        const sheet = await scanRepo(FIXTURE)
        expect(sheet.api_specs).toHaveLength(1)
        expect(sheet.api_specs[0]).toMatchObject({
            path: 'services/api/openapi.yaml',
            title: 'Orders API',
            unit_key: 'compose:api',
        })
    })

    it('leaves a spec with no unit holding it unattached', async () => {
        const root = await tempRepo({
            'docs/openapi.yaml': 'openapi: 3.0.0\ninfo:\n  title: T\n  version: "1"\npaths: {}\n',
            'svc/Dockerfile': 'FROM node:20\n',
        })
        const sheet = await scanRepo(root)
        expect(sheet.api_specs[0]?.unit_key).toBeNull()
        expect(renderPreview(sheet)).toContain('no unit')
    })

    it('never attaches a spec to a third-party unit', async () => {
        const root = await tempRepo({
            'services/billing/package.json': JSON.stringify({ name: 'billing', dependencies: { stripe: '^14.0.0' } }),
            'services/billing/openapi.yaml': 'openapi: 3.0.0\ninfo:\n  title: T\n  version: "1"\npaths: {}\n',
        })
        const sheet = await scanRepo(root)
        expect(sheet.api_specs).toHaveLength(1)
        expect(sheet.api_specs[0]?.unit_key).not.toBe('third-party:stripe')
    })

    it('lets a known image beat the manifest framework when they disagree', async () => {
        const root = await tempRepo({
            'compose.yaml': 'services:\n  edge:\n    build: ./edge\n',
            'edge/Dockerfile': 'FROM nginx:1.25\n',
            'edge/package.json': JSON.stringify({ name: 'edge', dependencies: { express: '^4.0.0' }, scripts: { start: 'node x.js' } }),
        })
        const sheet = await scanRepo(root)
        const edge = sheet.units.find((u) => u.key === 'compose:edge')
        expect(edge?.technology).toBe('NGINX')
    })

    it('turns each signal into the worklist, with the merged unit as its origin', async () => {
        const sheet = await scanRepo(FIXTURE)
        expect(sheet.signals.length).toBeGreaterThan(0)
        const keys = new Set(sheet.units.map((u) => u.key))
        for (const signal of sheet.signals) expect(keys.has(signal.from) || signal.from.startsWith('manifest:')).toBe(true)
        expect(sheet.signals.some((s) => s.from === 'compose:api' && s.kind === 'dependency')).toBe(true)
        const sorted = [...sheet.signals].map((s) => s.key).sort()
        expect(sheet.signals.map((s) => s.key)).toEqual(sorted)
    })

    it('test_empty_repo_says_what_it_looked_for', async () => {
        const root = await tempRepo({ 'README.md': '# nothing here\n' })
        const sheet = await scanRepo(root)
        expect(sheet.units).toEqual([])
        expect(sheet.truncated).toBe(false)
        const text = renderPreview(sheet)
        expect(text).toContain('Nothing found')
        expect(text).toContain('compose files')
        expect(text).toContain('Dockerfiles')
        expect(text).toContain('not a git checkout')
    })

    it('lists a reader that throws under reader_failed and goes on', async () => {
        const readers = READERS.map((r) =>
            r.name === 'compose'
                ? {
                      ...r,
                      run: async () => {
                          throw new Error('boom')
                      },
                  }
                : r,
        )
        const sheet = await scanWith(FIXTURE, {}, readers)
        expect(sheet.skipped).toContainEqual({ path: 'compose.yaml', reason: 'reader_failed' })
        expect(sheet.skipped_counts.reader_failed).toBe(1)
        expect(sheet.units.map((u) => u.key)).toContain('manifest:services/api')
    })
})

describe('renderPreview', () => {
    it('lists skipped files by reason and says when the scan was cut', async () => {
        const root = await tempRepo({
            'compose.yaml': 'services: [\n',
            'cert.pem': 'x',
        })
        const sheet = await scanRepo(root)
        const text = renderPreview(sheet)
        expect(text).toMatch(/unparseable: 1 \(compose\.yaml\)/)
        expect(text).toContain('secret_file')
        expect(text).toContain('The scan was not cut short.')
        const cut: FactSheet = { ...sheet, truncated: true }
        expect(renderPreview(cut)).toContain('The scan was cut short')
    })

    it('caps a table at 50 rows and counts the rest', async () => {
        const sheet = await scanRepo(FIXTURE)
        const unit = sheet.units[0]
        if (!unit) throw new Error('fixture has no units')
        const many: FactSheet = {
            ...sheet,
            units: Array.from({ length: 60 }, (_, i) => ({ ...unit, key: `compose:s${i}`, name: `s${i}` })),
        }
        const text = renderPreview(many)
        expect(text).toContain('## Units (kind | name | technology | state | identity | first citation | key) (60)')
        expect(text).toContain('... and 10 more')
        expect(text).toContain('compose:s49')
        expect(text).not.toContain('| compose:s50')
    })
})
