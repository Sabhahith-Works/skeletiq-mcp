import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

const opens = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    return {
        ...actual,
        open: async (...args: Parameters<typeof actual.open>) => {
            opens.paths.push(String(args[0]))
            return actual.open(...args)
        },
        readFile: async (...args: Parameters<typeof actual.readFile>) => {
            opens.paths.push(String(args[0]))
            return (actual.readFile as (...a: unknown[]) => unknown)(...args) as never
        },
    }
})

import { canonicalKey, normalizeName } from '../src/scan/keys.js'
import { ParseError, parseYamlDocuments } from '../src/scan/parsers.js'
import { renderPreview } from '../src/scan/preview.js'
import { DeadlineError, READERS, scanRepo, scanWith } from '../src/scan/scan.js'
import { emptyResult, type Reader } from '../src/scan/readers/reader.js'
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

    it('merges a compose service, its Dockerfile and its manifest into one unit, keeping the citations that pass their check', async () => {
        const sheet = await scanRepo(FIXTURE)
        const keys = sheet.units.map((u) => u.key)
        expect(keys).toContain('compose:api')
        expect(keys).not.toContain('dockerfile:services/api')
        expect(keys).not.toContain('manifest:services/api')
        const api = sheet.units.find((u) => u.key === 'compose:api')
        // The Dockerfile's lines are checked against the folder in their path, the framework line
        // against the package it names, and the other lines against the unit's name.
        expect(api?.evidence).toEqual([
            { path: 'compose.yaml', start_line: 2, end_line: 7 },
            { path: 'services/api/Dockerfile', start_line: 1, end_line: 1, match: { token: 'api', in: 'path' } },
            { path: 'services/api/Dockerfile', start_line: 4, end_line: 4, match: { token: 'api', in: 'path' } },
            { path: 'services/api/package.json', start_line: 2, end_line: 2 },
            { path: 'services/api/package.json', start_line: 5, end_line: 5, match: { token: 'express', in: 'lines' } },
        ])
        expect(api?.state).toBe('declared')
        expect(api?.technology).toBe('Express')
        expect(sheet.units.find((u) => u.key === 'compose:web')?.technology).toBe('Next.js')
        expect(sheet.units.find((u) => u.key === 'compose:db')).toMatchObject({ kind: 'database', technology: 'PostgreSQL' })
    })

    it('keeps a Dockerfile no compose service points at as its own unit', async () => {
        const root = await tempRepo({ 'tools/Dockerfile': 'FROM node:20\nCMD ["node","x.js"]\n' })
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => u.key)).toEqual(['dockerfile:tools'])
        // No line says "tools": the unit is observed and keeps the lines it was found on.
        expect(sheet.units[0]?.state).toBe('observed')
        expect(sheet.units[0]?.evidence.map((e) => e.start_line)).toEqual([1, 2])
    })

    it('joins the Dockerfile a compose build names by its dockerfile path', async () => {
        const root = await tempRepo({
            'compose.yaml': 'services:\n  admin:\n    build:\n      context: .\n      dockerfile: packages/admin/Dockerfile\n',
            'packages/admin/Dockerfile': 'FROM python:3.12\nCMD ["uvicorn", "admin.main:app"]\n',
            'packages/admin/pyproject.toml': '[project]\nname = "skeletiq-admin"\ndependencies = ["fastapi"]\n',
        })
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => u.key)).toEqual(['compose:admin'])
        expect(sheet.units[0]?.technology).toBe('FastAPI')
        expect(sheet.units[0]?.evidence).toEqual([
            { path: 'compose.yaml', start_line: 2, end_line: 5 },
            { path: 'packages/admin/Dockerfile', start_line: 1, end_line: 1, match: { token: 'admin', in: 'path' } },
            { path: 'packages/admin/Dockerfile', start_line: 2, end_line: 2, match: { token: 'admin', in: 'path' } },
            { path: 'packages/admin/pyproject.toml', start_line: 2, end_line: 2 },
            { path: 'packages/admin/pyproject.toml', start_line: 3, end_line: 3, match: { token: 'fastapi', in: 'lines' } },
        ])
    })

    it('joins a Dockerfile in a build-layout directory to the module that holds it', async () => {
        const root = await tempRepo({
            'billing/pom.xml':
                '<project>\n  <artifactId>billing</artifactId>\n  <dependencies>\n    <dependency>\n      <artifactId>spring-boot-starter-web</artifactId>\n    </dependency>\n  </dependencies>\n</project>\n',
            'billing/src/main/docker/Dockerfile': 'FROM openjdk:17\nADD billing.jar /app/\nEXPOSE 8080\n',
        })
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => [u.key, u.name, u.state])).toEqual([['manifest:billing', 'billing', 'declared']])
        expect(sheet.units[0]?.evidence).toEqual([
            { path: 'billing/pom.xml', start_line: 2, end_line: 2 },
            { path: 'billing/pom.xml', start_line: 5, end_line: 5, match: { token: 'spring-boot-starter-web', in: 'lines' } },
            { path: 'billing/src/main/docker/Dockerfile', start_line: 1, end_line: 1, match: { token: 'billing', in: 'path' } },
            { path: 'billing/src/main/docker/Dockerfile', start_line: 2, end_line: 2 },
            { path: 'billing/src/main/docker/Dockerfile', start_line: 3, end_line: 3, match: { token: 'billing', in: 'path' } },
        ])
    })

    it('joins a module to the compose service of the same name, or the one running an image named like it', async () => {
        const root = await tempRepo({
            'docker-compose.yml':
                'services:\n  customers-service:\n    image: acme/spring-petclinic-customers-service\n  zuul:\n    image: acme/edge\n',
            'spring-petclinic-customers-service/pom.xml':
                '<project>\n  <artifactId>spring-petclinic-customers-service</artifactId>\n  <dependencies>\n    <dependency>\n      <artifactId>spring-boot-starter-web</artifactId>\n    </dependency>\n  </dependencies>\n</project>\n',
            'zuul/Dockerfile': 'FROM java:8\nCOPY zuul.jar /app/\n',
        })
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => u.key)).toEqual(['compose:customers-service', 'compose:zuul'])
        expect(sheet.units[0]?.technology).toBe('Spring Boot')
        expect(sheet.units[0]?.evidence.map((e) => e.path)).toEqual([
            'docker-compose.yml',
            'spring-petclinic-customers-service/pom.xml',
            'spring-petclinic-customers-service/pom.xml',
        ])
        expect(sheet.units[1]?.evidence).toEqual([
            { path: 'docker-compose.yml', start_line: 4, end_line: 5 },
            { path: 'zuul/Dockerfile', start_line: 1, end_line: 1, match: { token: 'zuul', in: 'path' } },
            { path: 'zuul/Dockerfile', start_line: 2, end_line: 2 },
        ])
    })

    it('marks a manifest unit no compose service or workload runs observed, when the repo has some', async () => {
        const files = {
            'tools/package.json': JSON.stringify({ name: 'tools', scripts: { start: 'node x.js' } }, null, 2),
        }
        const alone = await scanRepo(await tempRepo(files))
        expect(alone.units.map((u) => [u.key, u.state])).toEqual([['manifest:tools', 'declared']])
        const withCompose = await scanRepo(await tempRepo({ ...files, 'compose.yaml': 'services:\n  db:\n    image: postgres:16\n' }))
        expect(withCompose.units.map((u) => [u.key, u.state])).toEqual([
            ['compose:db', 'declared'],
            ['manifest:tools', 'observed'],
        ])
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
        expect(text).toContain('Helm charts')
        expect(text).toContain('Terraform')
        for (const name of ['Cargo.toml', 'Gemfile', 'composer.json', '.csproj', 'Procfile', 'fly.toml', 'Serverless and SAM templates', 'Spring config']) {
            expect(text).toContain(name)
        }
        expect(text).toContain('not a git checkout')
    })

    it('prints a note about code-defined infrastructure under the header', async () => {
        const root = await tempRepo({ 'infra/cdk.json': '{}\n' })
        const text = renderPreview(await scanRepo(root))
        expect(text).toContain('Note: Infrastructure here is defined in code (infra/cdk.json)')
    })

    it('reads Terraform resources into units', async () => {
        const root = await tempRepo({ 'infra/main.tf': 'resource "aws_s3_bucket" "assets" {\n  bucket = "acme-assets"\n}\n' })
        const sheet = await scanRepo(root)
        expect(sheet.units.find((u) => u.key === 'terraform:infra/aws_s3_bucket.assets')).toMatchObject({
            canonical_key: 'bucket:acmeassets',
            identity: 'strong',
            kind: 'storage',
            source: 'terraform',
        })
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

describe('the scan time limit', () => {
    const files = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => [`${n}.txt`, n]))
    const textReader = (run: Reader) => ({ name: 'text', run, owns: (rel: string) => rel.endsWith('.txt') })

    it('a scan that passes its deadline while reading stops and is marked truncated', async () => {
        const root = await tempRepo(files)
        let opened = 0
        opens.paths.length = 0
        const now = () => (opened >= 3 ? 1e9 : 0)
        const run: Reader = async (list, read) => {
            const result = emptyResult()
            for (const file of list) {
                try {
                    await read(file.path)
                    opened++
                } catch {
                    result.skipped.push({ path: file.path, reason: 'reader_failed' })
                }
            }
            return result
        }
        const sheet = await scanWith(root, { now }, [textReader(run)])
        expect(sheet.truncated).toBe(true)
        expect(sheet.skipped_counts.deadline).toBeGreaterThan(0)
        expect(sheet.skipped_counts.reader_failed).toBeUndefined()
        expect(opens.paths.filter((p) => p.endsWith('.txt')).map((p) => path.basename(p))).toEqual(['a.txt', 'b.txt', 'c.txt'])
    })

    it('a reader that swallows the deadline error still yields deadline, not reader_failed', async () => {
        const root = await tempRepo(files)
        let opened = 0
        const now = () => (opened >= 2 ? 1e9 : 0)
        const run: Reader = async (list, read) => {
            const result = emptyResult()
            for (const file of list) {
                try {
                    await read(file.path)
                    opened++
                } catch (error) {
                    expect(error).toBeInstanceOf(DeadlineError)
                    result.skipped.push({ path: file.path, reason: 'reader_failed' })
                }
            }
            return result
        }
        const sheet = await scanWith(root, { now }, [textReader(run)])
        expect(sheet.skipped_counts.deadline).toBe(4)
        expect(sheet.skipped_counts.reader_failed).toBeUndefined()
        expect(sheet.truncated).toBe(true)
    })

    it('a reader that lets the deadline error out has its unread files recorded as deadline', async () => {
        const root = await tempRepo(files)
        let opened = 0
        const now = () => (opened >= 2 ? 1e9 : 0)
        const run: Reader = async (list, read) => {
            for (const file of list) {
                await read(file.path)
                opened++
            }
            return emptyResult()
        }
        const sheet = await scanWith(root, { now }, [textReader(run)])
        expect(sheet.skipped_counts.deadline).toBe(6)
        expect(sheet.skipped_counts.reader_failed).toBeUndefined()
        expect(sheet.truncated).toBe(true)
    })

    it('files an earlier reader read are not reader_failed when a later reader lets the deadline error out', async () => {
        const root = await tempRepo(files)
        let opened = 0
        let second = false
        const now = () => (second && opened >= 8 ? 1e9 : 0)
        const first: Reader = async (list, read) => {
            for (const file of list) {
                await read(file.path)
                opened++
            }
            return emptyResult()
        }
        const later: Reader = async (list, read) => {
            second = true
            for (const file of list) {
                await read(file.path)
                opened++
            }
            return emptyResult()
        }
        const sheet = await scanWith(root, { now }, [
            { ...textReader(first), name: 'first' },
            { ...textReader(later), name: 'later' },
        ])
        expect(sheet.skipped_counts.reader_failed).toBeUndefined()
        expect(sheet.skipped_counts.deadline).toBe(6)
        expect(sheet.truncated).toBe(true)
    })

    it('readers run one after another', async () => {
        const root = await tempRepo(files)
        let running = 0
        let max = 0
        const make = (name: string) => ({
            name,
            owns: (rel: string) => rel.endsWith('.txt'),
            run: (async (list, read) => {
                running++
                max = Math.max(max, running)
                for (const file of list) await read(file.path)
                await new Promise((resolve) => setTimeout(resolve, 5))
                running--
                return emptyResult()
            }) as Reader,
        })
        await scanWith(root, {}, [make('one'), make('two'), make('three')])
        expect(max).toBe(1)
    })

    it('a YAML alias bomb is unparseable, not a hang', async () => {
        const lines = ['a0: &a0 [x, x, x, x, x, x, x, x, x, x]']
        for (let i = 1; i < 12; i++) lines.push(`a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]`)
        const started = Date.now()
        expect(() => parseYamlDocuments(lines.join('\n'))).toThrow(ParseError)
        expect(Date.now() - started).toBeLessThan(5000)
    })
})
