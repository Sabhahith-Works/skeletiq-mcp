import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readDockerfiles } from '../src/scan/readers/dockerfile.js'
import { readEnvNames } from '../src/scan/readers/env.js'
import { readManifests } from '../src/scan/readers/manifests.js'
import { THIRD_PARTY_SERVICES, matchDependency } from '../src/scan/rules/third-party.js'
import { classifyDependency, classifyImage, frameworkFor } from '../src/scan/rules/technologies.js'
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

    it('knows an image of an unlisted publisher by its own name', () => {
        expect(classifyImage('wurstmeister/kafka')).toEqual({ kind: 'queue', technology: 'Kafka' })
        expect(classifyImage('ghcr.io/acme/postgres:14')).toEqual({ kind: 'database', technology: 'PostgreSQL' })
        expect(classifyImage('mcr.microsoft.com/mssql/server')).toEqual({ kind: 'database', technology: 'SQL Server' })
        expect(classifyImage('pgvector/pgvector:pg16')?.technology).toBe('PostgreSQL')
        expect(classifyImage('gcr.io/google_containers/heapster-influxdb-amd64:v1.3.3')?.technology).toBe('InfluxDB')
        expect(classifyImage('acme/server')).toBeNull()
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

describe('manifest connections to third-party providers', () => {
    const pkg = (deps: Record<string, string>): string =>
        JSON.stringify({ name: 'svc', scripts: { start: 'node index.js' }, dependencies: deps }, null, 2)
    const run = (contents: Record<string, string>) =>
        readManifests(
            Object.keys(contents).map((p) => ({ path: p, size: 1 })),
            async (rel) => contents[rel] ?? null,
        )

    it('a stripe dependency connects the unit to Stripe with the manifest line', async () => {
        const result = await run({ 'package.json': pkg({ stripe: '^14.0.0' }) })
        expect(result.connections).toEqual([
            {
                key: 'manifest:.->third-party:Stripe',
                source: 'manifest:.',
                target: 'third-party:Stripe',
                protocol: 'https',
                evidence: [{ path: 'package.json', start_line: 7, end_line: 7, match: { token: 'stripe', in: 'lines' } }],
            },
        ])
    })

    it('an env template match alone makes no connection', async () => {
        const contents: Record<string, string> = { 'package.json': pkg({ express: '^4.0.0' }), '.env.example': 'STRIPE_SECRET_KEY=\n' }
        const files = Object.keys(contents).map((p) => ({ path: p, size: 1 }))
        const read = async (rel: string) => contents[rel] ?? null
        const manifests = await readManifests(files, read)
        const env = await readEnvNames(files, read)
        const all = [...manifests.units, ...env.units]
        expect(all.some((u) => u.key === 'third-party:Stripe')).toBe(true)
        expect([...manifests.connections, ...env.connections]).toEqual([])
    })

    it('a provider listed twice in one unit makes one connection citing the first line', async () => {
        const result = await run({ 'package.json': pkg({ stripe: '^14.0.0', '@stripe/stripe-js': '^2.0.0' }) })
        expect(result.connections).toHaveLength(1)
        expect(result.connections[0]?.key).toBe('manifest:.->third-party:Stripe')
        expect(result.connections[0]?.evidence).toEqual([{ path: 'package.json', start_line: 7, end_line: 7, match: { token: 'stripe', in: 'lines' } }])
    })

    it('a go.mod indirect requirement makes no connection, a direct one does', async () => {
        const gomod = [
            'module example.com/svc',
            '',
            'require (',
            '\tgithub.com/gin-gonic/gin v1.9.0',
            '\tgithub.com/getsentry/sentry-go v0.28.0 // indirect',
            '\tgithub.com/stripe/stripe-go/v76 v76.0.0',
            ')',
        ].join('\n')
        const result = await run({ 'go.mod': gomod })
        expect(result.connections.map((c) => c.target)).toEqual(['third-party:Stripe'])
    })

    it('a single-line go.mod indirect requirement makes no connection', async () => {
        const gomod = ['module example.com/svc', 'require github.com/gin-gonic/gin v1.9.0', 'require github.com/getsentry/sentry-go v0.28.0 // indirect'].join('\n')
        const result = await run({ 'go.mod': gomod })
        expect(result.connections).toEqual([])
    })

    it('two units listing the same provider get one connection each', async () => {
        const result = await run({ 'a/package.json': pkg({ stripe: '1' }), 'b/package.json': pkg({ stripe: '1' }) })
        expect(result.connections.map((c) => c.source).sort()).toEqual(['manifest:a', 'manifest:b'])
        expect(result.connections.every((c) => c.target === 'third-party:Stripe')).toBe(true)
    })

    it('each catalogue entry matches its listed packages', () => {
        for (const service of THIRD_PARTY_SERVICES) {
            for (const [ecosystem, names] of Object.entries(service.dependencies)) {
                for (const name of names) {
                    expect(matchDependency(ecosystem as keyof typeof service.dependencies, name)?.name, `${service.name} ${ecosystem} ${name}`).toBe(
                        service.name,
                    )
                }
            }
        }
    })

    it('adds the five providers with their SDK packages', () => {
        expect(matchDependency('npm', 'cloudinary')?.name).toBe('Cloudinary')
        expect(matchDependency('npm', 'pusher')?.name).toBe('Pusher')
        expect(matchDependency('npm', '@aws-sdk/client-sqs')?.name).toBe('AWS SQS')
        expect(matchDependency('npm', '@aws-sdk/client-sns')?.name).toBe('AWS SNS')
        expect(matchDependency('npm', '@aws-sdk/client-ses')?.name).toBe('AWS SES')
    })
})

describe('Rust, Ruby, PHP and .NET manifests', () => {
    const lineOf = (file: string, needle: string, from = 0) => {
        const found = file.split('\n').findIndex((line, index) => index >= from && line.includes(needle))
        return found + 1
    }
    const text = async (sub: string, name: string) => (await import('node:fs/promises')).readFile(path.join(FIXTURES, sub, name), 'utf8')
    const cites = (unit: { evidence: { start_line: number }[] } | undefined, line: number) => unit?.evidence.some((ref) => ref.start_line === line)

    it('a Cargo.toml is a unit named by its package, with a framework, data stores and a provider', async () => {
        const result = await scan('rust', readManifests)
        const source = await text('rust', 'Cargo.toml')
        const unit = result.units.find((u) => u.key === 'manifest:.')
        expect(unit).toMatchObject({ name: 'ledger-api', kind: 'service', technology: 'Axum', state: 'declared' })
        expect(cites(unit, lineOf(source, 'name = "ledger-api"'))).toBe(true)
        expect(cites(unit, lineOf(source, 'axum ='))).toBe(true)
        expect(result.signals.map((s) => [s.hint, s.evidence[0]?.start_line]).sort()).toEqual(
            [['PostgreSQL', lineOf(source, 'tokio-postgres')], ['Redis', lineOf(source, 'redis =')]].sort(),
        )
        expect(result.connections).toHaveLength(1)
        expect(result.connections[0]).toMatchObject({ source: 'manifest:.', target: 'third-party:Stripe', evidence: [{ start_line: lineOf(source, 'async-stripe') }] })
    })

    it('a Gemfile is a unit named for its folder, and a gem with a version or a group is one dependency', async () => {
        const result = await scan('rails', readManifests)
        const source = await text('rails', 'Gemfile')
        const unit = result.units.find((u) => u.key === 'manifest:.')
        expect(unit).toMatchObject({ name: 'root', kind: 'service', technology: 'Rails', state: 'declared' })
        expect(cites(unit, lineOf(source, 'gem "rails"'))).toBe(true)
        expect(result.signals.map((s) => [s.hint, s.evidence[0]?.start_line])).toEqual([['PostgreSQL', lineOf(source, "gem 'pg'")]])
        expect(result.connections).toHaveLength(1)
        expect(result.connections[0]).toMatchObject({ target: 'third-party:Stripe', evidence: [{ start_line: lineOf(source, 'gem "stripe"') }] })
    })

    it('a composer.json is a unit named by its package, and require-dev is not read', async () => {
        const result = await scan('laravel', readManifests)
        const source = await text('laravel', 'composer.json')
        const unit = result.units.find((u) => u.key === 'manifest:.')
        expect(unit).toMatchObject({ name: 'acme/shop', kind: 'service', technology: 'Laravel', state: 'declared' })
        expect(cites(unit, lineOf(source, '"name"'))).toBe(true)
        expect(result.signals.map((s) => [s.hint, s.evidence[0]?.start_line])).toEqual([['Redis', lineOf(source, 'predis')]])
        expect(result.connections).toHaveLength(1)
        expect(result.connections[0]).toMatchObject({ target: 'third-party:Stripe', evidence: [{ start_line: lineOf(source, 'stripe/stripe-php') }] })
    })

    it('a .csproj is a unit named after its file, with its Sdk as the framework', async () => {
        const result = await scan('dotnet', readManifests)
        const source = await text('dotnet', 'Api.csproj')
        const unit = result.units.find((u) => u.key === 'manifest:.')
        expect(unit).toMatchObject({ name: 'Api', kind: 'service', technology: 'ASP.NET Core', state: 'declared' })
        expect(cites(unit, lineOf(source, '<Project Sdk'))).toBe(true)
        expect(result.signals.map((s) => [s.hint, s.evidence[0]?.start_line])).toEqual([['PostgreSQL', lineOf(source, 'Npgsql')]])
        expect(result.connections).toHaveLength(1)
        expect(result.connections[0]).toMatchObject({ target: 'third-party:Stripe', evidence: [{ start_line: lineOf(source, 'Stripe.net') }] })
    })

    const run = (contents: Record<string, string>) =>
        readManifests(
            Object.keys(contents).map((p) => ({ path: p, size: 1 })),
            async (rel) => contents[rel] ?? null,
        )

    it('a Cargo workspace lists its members as units', async () => {
        const result = await run({
            'Cargo.toml': '[workspace]\nmembers = ["crates/api", "crates/worker"]\n',
            'crates/api/Cargo.toml': '[package]\nname = "api"\n\n[dependencies]\naxum = "0.7"\n',
            'crates/worker/Cargo.toml': '[package]\nname = "worker"\n\n[dependencies]\nactix-web = "4"\n',
        })
        expect(result.skipped).toEqual([])
        expect(result.units.map((u) => [u.key, u.name, u.technology]).sort()).toEqual([
            ['manifest:crates/api', 'api', 'Axum'],
            ['manifest:crates/worker', 'worker', 'Actix Web'],
        ])
    })

    it('a Cargo root package with a [workspace] table is a unit when it names a framework', async () => {
        const result = await run({
            'Cargo.toml': '[workspace]\nmembers = ["crates/api"]\n\n[package]\nname = "root"\n\n[dependencies]\naxum = "0.7"\n',
            'crates/api/Cargo.toml': '[package]\nname = "api"\n\n[dependencies]\ntonic = "0.12"\n',
        })
        expect(result.units.map((u) => [u.key, u.name]).sort()).toEqual([
            ['manifest:.', 'root'],
            ['manifest:crates/api', 'api'],
        ])
    })

    it('a Cargo package name is cited under [package], not at an earlier [[bin]] name', async () => {
        const text = '[[bin]]\nname = "cli"\npath = "src/main.rs"\n\n[package]\nname = "real"\n\n[dependencies]\naxum = "1"\n'
        const result = await run({ 'Cargo.toml': text })
        const unit = result.units.find((u) => u.key === 'manifest:.')
        expect(unit?.name).toBe('real')
        expect(unit?.evidence.some((e) => e.start_line === 6 && e.match === undefined)).toBe(true)
    })

    it('a Cargo dependency is cited in the dependency tables, not at a [features] entry', async () => {
        const text = '[package]\nname = "x"\n\n[features]\nredis = ["dep:redis"]\n\n[dependencies]\naxum = "1"\n\n[dependencies.redis]\nversion = "0.25"\n'
        const result = await run({ 'Cargo.toml': text })
        expect(result.signals.map((s) => [s.hint, s.evidence[0]?.start_line])).toEqual([['Redis', 10]])
        const between = '[package]\nname = "x"\n\n[dependencies]\naxum = "1"\n\n[features]\nredis = ["dep:redis"]\n\n[dependencies.redis]\nversion = "1"\n'
        const second = await run({ 'Cargo.toml': between })
        expect(second.signals.map((s) => s.evidence[0]?.start_line)).toEqual([10])
    })

    it('a renamed Cargo dependency is read by its package name', async () => {
        const text = '[package]\nname = "x"\n\n[dependencies]\nweb = { package = "axum", version = "1" }\npg = { package = "tokio-postgres", version = "0.7" }\npay = { package = "async-stripe" }\n\n[dependencies.cache]\nversion = "0.25"\npackage = "redis"\n'
        const result = await run({ 'Cargo.toml': text })
        const unit = result.units.find((u) => u.key === 'manifest:.')
        expect(unit).toMatchObject({ technology: 'Axum' })
        expect(result.signals.map((s) => [s.hint, s.evidence[0]?.start_line]).sort()).toEqual([
            ['PostgreSQL', 6],
            ['Redis', 11],
        ])
        expect(result.connections.map((c) => [c.target, c.evidence[0]?.start_line])).toEqual([['third-party:Stripe', 7]])
    })

    it('a provider dependency is a connection and not also a signal', async () => {
        const result = await run({ 'Cargo.toml': '[package]\nname = "x"\n\n[dependencies]\naxum = "1"\naws-sdk-s3 = "1"\n' })
        expect(result.connections.map((c) => c.target)).toEqual(['third-party:Amazon S3'])
        expect(result.signals).toEqual([])
    })

    it('a .csproj with a Web Sdk and no packages is one unit with no signals', async () => {
        const result = await run({ 'x/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>' })
        expect(result.units).toHaveLength(1)
        expect(result.units[0]).toMatchObject({ key: 'manifest:x', name: 'Api' })
        expect(result.signals).toEqual([])
        expect(result.connections).toEqual([])
    })

    it('a .csproj with no Project element and a malformed composer.json are unparseable', async () => {
        const result = await run({ 'a/B.csproj': '<Other/>', 'c/composer.json': '{ "require": ' })
        expect(result.skipped.map((s) => [s.path, s.reason]).sort()).toEqual([
            ['a/B.csproj', 'unparseable'],
            ['c/composer.json', 'unparseable'],
        ])
        expect(result.units).toEqual([])
    })

    it('the four new ecosystems match their provider packages', () => {
        const rows: [Parameters<typeof matchDependency>[0], string, string][] = [
            ['cargo', 'octocrab', 'GitHub'],
            ['cargo', 'resend-rs', 'Resend'],
            ['rubygems', 'razorpay', 'Razorpay'],
            ['rubygems', 'newrelic_rpm', 'New Relic'],
            ['composer', 'sentry/sentry', 'Sentry'],
            ['composer', 'kreait/firebase-php', 'Firebase'],
            ['composer', 'league/flysystem-aws-s3-v3', 'Amazon S3'],
            ['nuget', 'Sentry', 'Sentry'],
            ['nuget', 'AWSSDK.SimpleEmailV2', 'AWS SES'],
            ['nuget', 'Azure.Storage.Blobs', 'Azure Blob Storage'],
            ['rubygems', 'openai', 'OpenAI'],
            ['nuget', 'Supabase', 'Supabase'],
            ['composer', 'league/oauth2-google', 'Google OAuth'],
            ['composer', 'socialiteproviders/gitlab', 'GitLab'],
            ['composer', 'socialiteproviders/microsoft-azure', 'Microsoft Azure'],
            ['composer', 'socialiteproviders/okta', 'Okta'],
            ['rubygems', 'jd-paperclip-azure', 'Azure Blob Storage'],
            ['rubygems', 'hcaptcha', 'hCaptcha'],
            ['pypi', 'boto3', 'AWS'],
            ['pypi', 'langchain-google-alloydb-pg', 'Google Cloud AlloyDB'],
            ['go', 'cloud.google.com/go/profiler', 'Google Cloud Profiler'],
            ['nuget', 'Google.Cloud.Spanner.Data', 'Google Cloud Spanner'],
            ['go', 'cloud.google.com/go/spanner', 'Google Cloud Spanner'],
            ['pypi', 'google-cloud-trace', 'Google Cloud Operations'],
            ['npm', '@google-cloud/trace-agent', 'Google Cloud Operations'],
            ['maven', 'spring-ai-starter-model-openai', 'OpenAI'],
        ]
        for (const [eco, name, provider] of rows) expect(matchDependency(eco, name)?.name).toBe(provider)
        expect(classifyDependency('composer', 'aws/aws-sdk-php')).toBeNull()
        expect(matchDependency('composer', 'google/apiclient')).toBeNull()
    })

    it('a malformed Cargo.toml is unparseable and stops nothing else', async () => {
        const result = await run({
            'Cargo.toml': '[package\nname = "x"\n',
            'package.json': JSON.stringify({ name: 'web', dependencies: { express: '^4' } }),
        })
        expect(result.skipped).toEqual([{ path: 'Cargo.toml', reason: 'unparseable', line: 1 }])
        expect(result.units.map((u) => u.key)).toEqual(['manifest:.'])
    })

    it('an empty Gemfile or a Cargo.toml with no dependencies gives no unit', async () => {
        const result = await run({ 'Gemfile': '', 'svc/Cargo.toml': '[package]\nname = "lib"\n' })
        expect(result.units).toEqual([])
    })

    it('sanic and tornado name a PyPI framework', () => {
        expect(frameworkFor('pypi', 'Sanic')).toBe('Sanic')
        expect(frameworkFor('pypi', 'tornado')).toBe('Tornado')
    })
})

describe('gateway libraries', () => {
    it.each([
        ['pom.xml', '<project>\n<artifactId>edge</artifactId>\n<dependencies>\n<dependency><artifactId>spring-boot-starter-web</artifactId></dependency>\n<dependency><artifactId>spring-cloud-starter-zuul</artifactId></dependency>\n</dependencies>\n</project>\n', 'Spring Cloud Zuul', 'spring-cloud-starter-zuul'],
        ['pom.xml', '<project>\n<artifactId>edge</artifactId>\n<dependencies>\n<dependency><artifactId>spring-boot-starter-webflux</artifactId></dependency>\n<dependency><artifactId>spring-cloud-starter-gateway</artifactId></dependency>\n</dependencies>\n</project>\n', 'Spring Cloud Gateway', 'spring-cloud-starter-gateway'],
        ['Edge.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web">\n<ItemGroup>\n\n\n<PackageReference Include="Yarp.ReverseProxy" Version="2.1.0" />\n</ItemGroup>\n</Project>\n', 'YARP', 'Yarp.ReverseProxy'],
    ])('%s: a web service that depends on a gateway library is a gateway', async (file, text, technology, token) => {
        const result = await readManifests([{ path: `edge/${file}`, size: text.length }], () => Promise.resolve(text))
        expect(result.units).toMatchObject([{ key: 'manifest:edge', kind: 'gateway', technology }])
        expect(result.units[0]?.evidence).toContainEqual({ path: `edge/${file}`, start_line: 5, end_line: 5, match: { token, in: 'lines' } })
    })
})

describe('what a Dockerfile builds', () => {
    const build = async (text: string) => (await readDockerfiles([{ path: 'x/Dockerfile', size: text.length }], () => Promise.resolve(text))).units[0]

    it('a database image that starts a backup script is a service', async () => {
        const unit = await build('FROM postgres:16\nCOPY backup.sh /backup.sh\nENTRYPOINT ["/backup.sh"]\n')
        expect(unit).toMatchObject({ kind: 'service', technology: 'PostgreSQL' })
        expect((await build('FROM postgres:16\nCMD ["postgres", "-c", "log_statement=all"]\n'))?.kind).toBe('database')
    })

    it('a web server with pages copied into it is the service that serves them', async () => {
        const unit = await build('FROM node:20 AS build\nRUN npm run build\nFROM nginx:1\nCOPY --from=build /app/dist /usr/share/nginx/html\n')
        expect(unit).toMatchObject({ kind: 'service', technology: 'NGINX', evidence: [{ path: 'x/Dockerfile', start_line: 3, end_line: 3 }] })
        expect((await build('FROM nginx:1\nCOPY nginx.conf /etc/nginx/nginx.conf\n'))?.kind).toBe('gateway')
    })

    it('an image that turns on the Apache proxy module is a gateway', async () => {
        const unit = await build('FROM ubuntu:20.04\nRUN apt-get install -y apache2 && \\\n    a2enmod rewrite proxy proxy_http\nCMD apache2ctl -D FOREGROUND\n')
        expect(unit).toMatchObject({ kind: 'gateway', technology: 'Apache HTTP Server' })
        expect((await build('FROM ubuntu:20.04\nRUN apt-get install -y apache2 && a2enmod rewrite\n'))?.kind).toBe('service')
    })
})

describe('byte-order mark', () => {
    async function unitsFor(file: string, text: string) {
        const root = await mkdtemp(path.join(tmpdir(), 'scan-bom-'))
        try {
            await writeFile(path.join(root, file), text)
            const walked = await walkRepo(root)
            return await readManifests(walked.files, (rel) => readRepoFile(root, rel))
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    }

    it('a package.json that starts with a byte-order mark is read like one without', async () => {
        const text = JSON.stringify({ name: 'web', dependencies: { express: '^4.0.0' } }, null, 2)
        const plain = await unitsFor('package.json', text)
        const marked = await unitsFor('package.json', '\uFEFF' + text)
        expect(plain.units.length).toBeGreaterThan(0)
        expect(marked.units).toEqual(plain.units)
        expect(marked.skipped.filter((s) => s.reason === 'unparseable')).toEqual([])
    })

    it('a pyproject.toml that starts with a byte-order mark is read like one without', async () => {
        const text = '[project]\nname = "api"\ndependencies = ["fastapi>=0.100"]\n'
        const plain = await unitsFor('pyproject.toml', text)
        const marked = await unitsFor('pyproject.toml', '\uFEFF' + text)
        expect(plain.units.length).toBeGreaterThan(0)
        expect(marked.units).toEqual(plain.units)
        expect(marked.skipped.filter((s) => s.reason === 'unparseable')).toEqual([])
    })
})
