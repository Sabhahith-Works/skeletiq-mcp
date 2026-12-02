import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readDockerfiles } from '../src/scan/readers/dockerfile.js'
import { readManifests } from '../src/scan/readers/manifests.js'
import { classifyDependency, classifyImage } from '../src/scan/rules/technologies.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-manifests')

async function scan(sub: string, reader: typeof readManifests) {
    const root = path.join(FIXTURES, sub)
    const walked = await walkRepo(root)
    return reader(walked.files, (rel) => readRepoFile(root, rel))
}

describe('technology table', () => {
    it('names postgres:16-alpine a database called PostgreSQL', () => {
        expect(classifyImage('postgres:16-alpine')).toEqual({ kind: 'database', technology: 'PostgreSQL' })
    })

    it('ignores registry, tag and case on the image', () => {
        expect(classifyImage('docker.io/library/Redis:7')).toEqual({ kind: 'cache', technology: 'Redis' })
        expect(classifyImage('registry.local:5000/bitnami/postgresql:16@sha256:abc')?.technology).toBe('PostgreSQL')
    })

    it('returns null for an unknown image and for a lookalike', () => {
        expect(classifyImage('ghcr.io/acme/api:1.2')).toBeNull()
        expect(classifyImage('acme/postgres-exporter')).toBeNull()
    })

    it('classifies a client library by ecosystem and folds PyPI names', () => {
        expect(classifyDependency('npm', 'pg')?.technology).toBe('PostgreSQL')
        expect(classifyDependency('pypi', 'Psycopg2_Binary')?.technology).toBe('PostgreSQL')
        expect(classifyDependency('npm', 'lodash')).toBeNull()
    })
})

describe('readManifests', () => {
    it('makes a unit of a workspace member with a start script or a framework dependency', async () => {
        const result = await scan('npm', readManifests)
        const keys = result.units.map((u) => u.key).sort()
        expect(keys).toEqual(['manifest:services/api', 'manifest:services/web'])
        const api = result.units.find((u) => u.name === 'api')
        expect(api?.technology).toBe('Express')
        expect(api?.state).toBe('declared')
        expect(api?.kind).toBe('service')
        expect(result.units.find((u) => u.name === 'web')?.technology).toBe('Next.js')
    })

    it('yields an observed Stripe unit for the stripe package', async () => {
        const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-env')
        const walked = await walkRepo(root)
        const result = await readManifests(walked.files, (rel) => readRepoFile(root, rel))
        const stripe = result.units.find((u) => u.key === 'third-party:Stripe')
        expect(stripe).toMatchObject({ kind: 'external', state: 'observed', name: 'Stripe' })
        expect(stripe?.evidence).toEqual([{ path: 'package.json', start_line: 8, end_line: 8, match: { token: 'stripe', in: 'lines' } }])
    })

    it('treats a package without a start script or framework as a library', async () => {
        const result = await scan('npm', readManifests)
        expect(result.units.some((u) => u.key === 'manifest:services/lib')).toBe(false)
        expect(result.signals.some((s) => s.name === 'redis')).toBe(false)
    })

    it('records a client library as a signal with its line, not as a store', async () => {
        const result = await scan('npm', readManifests)
        expect(result.units.every((u) => u.kind === 'service')).toBe(true)
        const signal = result.signals.find((s) => s.name === 'pg')
        expect(signal?.kind).toBe('dependency')
        expect(signal?.from).toBe('manifest:services/api')
        expect(signal?.hint).toBe('PostgreSQL')
        expect(signal?.evidence).toEqual([{ path: 'services/api/package.json', start_line: 8, end_line: 8 }])
    })

    it('reads grouped and single-line go require entries', async () => {
        const result = await scan('go', readManifests)
        expect(result.units.map((u) => [u.key, u.name, u.technology])).toEqual([['manifest:.', 'orders', 'Gin']])
        expect(result.signals.map((s) => s.name).sort()).toEqual(['github.com/jackc/pgx/v5', 'github.com/segmentio/kafka-go'])
    })

    it('reads project.dependencies and Poetry tables from pyproject.toml', async () => {
        const result = await scan('python', readManifests)
        const byDir = Object.fromEntries(result.units.map((u) => [u.key, u]))
        expect(byDir['manifest:project']?.technology).toBe('FastAPI')
        expect(byDir['manifest:poetry']?.technology).toBe('Flask')
        expect(byDir['manifest:poetry']?.name).toBe('reports')
        expect(result.signals.map((s) => s.name).sort()).toEqual(['asyncpg', 'psycopg2_binary', 'redis'])
    })

    it('reads requirements.txt', async () => {
        const result = await scan('python', readManifests)
        const pip = result.units.find((u) => u.key === 'manifest:pip')
        expect(pip?.technology).toBe('Django')
        expect(pip?.evidence).toEqual([{ path: 'pip/requirements.txt', start_line: 2, end_line: 2, match: { token: 'Django', in: 'lines' } }])
    })

    it('reads a pom.xml with two modules and finds the deployable one', async () => {
        const result = await scan('maven', readManifests)
        expect(result.units.map((u) => [u.key, u.technology])).toEqual([['manifest:api', 'Spring Boot']])
        expect(result.signals.map((s) => s.name)).toEqual(['postgresql'])
    })

    it('cites the name line and one line for a framework listed in both pyproject tables', async () => {
        const result = await scan('python', readManifests)
        const both = result.units.find((u) => u.key === 'manifest:both')
        expect(both?.evidence).toEqual([
            { path: 'both/pyproject.toml', start_line: 2, end_line: 2 },
            { path: 'both/pyproject.toml', start_line: 4, end_line: 4, match: { token: 'fastapi', in: 'lines' } },
        ])
    })

    it('cites the line that states the name of a package.json and a go.mod', async () => {
        const npm = await scan('npm', readManifests)
        expect(npm.units.find((u) => u.name === 'api')?.evidence[0]).toEqual({ path: 'services/api/package.json', start_line: 2, end_line: 2 })
        const go = await scan('go', readManifests)
        expect(go.units[0]?.evidence[0]).toEqual({ path: 'go.mod', start_line: 1, end_line: 1 })
    })

    it('names a Maven module by its own artifactId, runs it by the Spring Boot plugin, and skips a parent pom', async () => {
        const result = await scan('maven-boot', readManifests)
        expect(result.units.map((u) => [u.key, u.name, u.technology])).toEqual([['manifest:gateway', 'edge-gateway', 'Spring Boot']])
        expect(result.units[0]?.evidence).toEqual([
            { path: 'gateway/pom.xml', start_line: 5, end_line: 5 },
            { path: 'gateway/pom.xml', start_line: 15, end_line: 15, match: { token: 'spring-boot-maven-plugin', in: 'lines' } },
        ])
    })

    it('runs a Gradle module by the Spring Boot plugin, cites its settings line, and skips the multi-project root', async () => {
        const result = await scan('gradle', readManifests)
        expect(result.units.map((u) => [u.key, u.name, u.technology])).toEqual([['manifest:orders', 'orders', 'Spring Boot']])
        expect(result.units[0]?.evidence).toEqual([
            { path: 'orders/build.gradle', start_line: 2, end_line: 2, match: { token: 'org.springframework.boot', in: 'lines' } },
            { path: 'settings.gradle', start_line: 2, end_line: 2 },
        ])
    })

    it('skips a manifest the reader cannot read as unreadable', async () => {
        const root = path.join(FIXTURES, 'npm')
        const walked = await walkRepo(root)
        const result = await readManifests(walked.files, async () => null)
        expect(result.units).toEqual([])
        expect(result.skipped.length).toBeGreaterThan(0)
        expect(result.skipped.every((s) => s.reason === 'unreadable')).toBe(true)
    })

    it('skips a Gradle settings file the reader cannot read as unreadable', async () => {
        const root = path.join(FIXTURES, 'gradle')
        const walked = await walkRepo(root)
        const result = await readManifests(walked.files, async (rel) => (rel === 'settings.gradle' ? null : readRepoFile(root, rel)))
        expect(result.skipped).toContainEqual({ path: 'settings.gradle', reason: 'unreadable' })
    })

    it('skips an unparseable manifest with its reason', async () => {
        const result = await scan('bad', readManifests)
        expect(result.units).toEqual([])
        expect(result.skipped).toHaveLength(1)
        expect(result.skipped[0]).toMatchObject({ path: 'package.json', reason: 'unparseable' })
    })

    it('returns an empty result when there is no manifest', async () => {
        const result = await scan('docker', readManifests)
        expect(result.units).toEqual([])
        expect(result.skipped).toEqual([])
    })
})

describe('readDockerfiles', () => {
    it('yields one unit for a multi-stage file, with the final stage as evidence', async () => {
        const result = await scan('docker', readDockerfiles)
        const svc = result.units.find((u) => u.key === 'dockerfile:svc')
        expect(svc?.kind).toBe('service')
        expect(svc?.technology).toBe('node')
        expect(svc?.evidence.map((e) => e.start_line)).toEqual([8, 9, 10, 11])
        expect(result.units.filter((u) => u.key === 'dockerfile:svc')).toHaveLength(1)
    })

    it('names a unit past build-layout directories, cites the line naming it, and calls it observed', async () => {
        const result = await scan('docker', readDockerfiles)
        const billing = result.units.find((u) => u.key === 'dockerfile:billing/src/main/docker')
        expect(billing).toMatchObject({ name: 'billing', state: 'observed' })
        expect(billing?.evidence.map((e) => e.start_line)).toEqual([1, 3, 2])
        // The instruction lines are checked against the folder that names the unit; the naming line against the name.
        expect(billing?.evidence.map((e) => e.match)).toEqual([{ token: 'billing', in: 'path' }, { token: 'billing', in: 'path' }, undefined])
        expect(result.units.find((u) => u.key === 'dockerfile:svc')?.state).toBe('observed')
    })

    it('names a database from a Dockerfile* base image', async () => {
        const result = await scan('docker', readDockerfiles)
        const other = result.units.find((u) => u.key === 'dockerfile:other')
        expect(other?.kind).toBe('database')
        expect(other?.technology).toBe('PostgreSQL')
    })

    it('resolves a final FROM that names an earlier stage', async () => {
        const result = await scan('docker', readDockerfiles)
        expect(result.units.find((u) => u.key === 'dockerfile:next')?.technology).toBe('node')
        const chain = result.units.find((u) => u.key === 'dockerfile:chain')
        expect(chain?.kind).toBe('database')
        expect(chain?.technology).toBe('PostgreSQL')
    })

    it('skips a Dockerfile with no FROM as unparseable', async () => {
        const result = await scan('docker', readDockerfiles)
        expect(result.skipped).toContainEqual({ path: 'nofrom/Dockerfile', reason: 'unparseable', line: 1 })
    })

    it('skips a Dockerfile the reader cannot read as unreadable', async () => {
        const root = path.join(FIXTURES, 'docker')
        const walked = await walkRepo(root)
        const result = await readDockerfiles(walked.files, async () => null)
        expect(result.units).toEqual([])
        expect(result.skipped).toContainEqual({ path: 'svc/Dockerfile', reason: 'unreadable' })
    })
})
