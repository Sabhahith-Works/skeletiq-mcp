import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { canonicalKey } from '../src/scan/keys.js'
import { readCompose } from '../src/scan/readers/compose.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-compose-'))
})
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

async function put(rel: string, content: string): Promise<void> {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
}

async function run() {
    const walked = await walkRepo(root)
    return readCompose(walked.files, (rel) => readRepoFile(root, rel))
}

const BASIC = `services:
  api:
    image: ghcr.io/acme/api:1.2
    depends_on:
      - db
    environment:
      DATABASE_URL: postgres://user:s3cretpass@db:5432/app
      CACHE_HOST: cache:6379
      DEBUG: "true"
  db:
    image: postgres:16-alpine
  cache:
    image: redis:7
`

describe('readCompose', () => {
    it('test_malformed_compose_is_skipped_and_reported', async () => {
        await put('docker-compose.yml', 'services:\n  api:\n    image: [unclosed\n')
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.skipped).toEqual([{ path: 'docker-compose.yml', reason: 'unparseable', line: 4 }])
    })

    it('skips a templated file as unrendered', async () => {
        await put('compose.yaml', 'services:\n  {{ .Values.name }}:\n    image: x\n')
        const result = await run()
        expect(result.skipped).toEqual([{ path: 'compose.yaml', reason: 'unrendered' }])
    })

    it('keeps a service when a quoted value carries a log tag template', async () => {
        await put(
            'docker-compose.yml',
            'services:\n  api:\n    image: x\n    logging:\n      options:\n        tag: "{{.Name}}"\n',
        )
        const result = await run()
        expect(result.skipped).toEqual([])
        expect(result.units.map((u) => u.key)).toEqual(['compose:api'])
    })

    it('returns an empty result when there is no compose file', async () => {
        await put('README.md', 'hello')
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.skipped).toEqual([])
    })

    it('does not treat nested keys as services', async () => {
        await put('docker-compose.yml', BASIC + 'volumes:\n  data: {}\nnetworks:\n  default: {}\n')
        const result = await run()
        expect(result.units.map((u) => u.key).sort()).toEqual(['compose:api', 'compose:cache', 'compose:db'])
    })

    it('reads every compose file', async () => {
        await put('docker-compose.yml', 'services:\n  a:\n    image: nginx\n')
        await put('docker-compose.override.yaml', 'services:\n  b:\n    image: nginx\n')
        await put('sub/compose.yml', 'services:\n  c:\n    image: nginx\n')
        const result = await run()
        expect(result.units.map((u) => u.name).sort()).toEqual(['a', 'b', 'c'])
    })

    it('names a postgres image as a database called PostgreSQL', async () => {
        await put('docker-compose.yml', BASIC)
        const result = await run()
        const db = result.units.find((u) => u.name === 'db')
        expect(db?.kind).toBe('database')
        expect(db?.technology).toBe('PostgreSQL')
    })

    it('cites the lines of each service block', async () => {
        await put('docker-compose.yml', BASIC)
        const result = await run()
        const byName = Object.fromEntries(result.units.map((u) => [u.name, u]))
        expect(byName.api?.evidence).toEqual([{ path: 'docker-compose.yml', start_line: 2, end_line: 9 }])
        expect(byName.db?.evidence).toEqual([{ path: 'docker-compose.yml', start_line: 10, end_line: 11 }])
        expect(byName.cache?.evidence).toEqual([{ path: 'docker-compose.yml', start_line: 12, end_line: 13 }])
        for (const unit of result.units) expect(unit.state).toBe('declared')
        expect(byName.api?.technology).toBe('ghcr.io/acme/api')
        expect(byName.api?.kind).toBe('service')
    })

    it('reads depends_on in list and map form, and links', async () => {
        await put(
            'docker-compose.yml',
            `services:
  a:
    image: x
    depends_on:
      b:
        condition: service_healthy
  b:
    image: x
    depends_on: [c]
  c:
    image: x
    links:
      - a:alias
`,
        )
        const result = await run()
        expect(result.connections.map((c) => [c.source, c.target]).sort()).toEqual([
            ['compose:a', 'compose:b'],
            ['compose:b', 'compose:c'],
            ['compose:c', 'compose:a'],
        ])
        for (const c of result.connections) expect(c.evidence).toHaveLength(1)
    })

    it('turns environment hosts into signals and names into env names', async () => {
        await put('docker-compose.yml', BASIC)
        const result = await run()
        expect(result.envNames.sort()).toEqual(['CACHE_HOST', 'DATABASE_URL', 'DEBUG'])
        const signals = result.signals.map((s) => [s.name, s.kind, s.hint]).sort()
        expect(signals).toEqual([
            ['CACHE_HOST', 'env_host', 'compose:cache'],
            ['DATABASE_URL', 'env_url', 'compose:db'],
        ])
    })

    it('never puts an environment value in the result', async () => {
        await put('docker-compose.yml', BASIC)
        const result = await run()
        const text = JSON.stringify(result)
        expect(text).not.toContain('s3cretpass')
        expect(text).not.toContain('5432')
        expect(text).not.toContain('true')
    })

    it('reads env_file names from the template only', async () => {
        await put(
            'docker-compose.yml',
            'services:\n  api:\n    image: x\n    env_file: [.env.example, .env]\n',
        )
        await put('.env.example', 'API_KEY=hunter2\nexport REGION=eu\n')
        await put('.env', 'SECRET_ONLY=abc\n')
        const result = await run()
        expect(result.envNames.sort()).toEqual(['API_KEY', 'REGION'])
        const text = JSON.stringify(result)
        expect(text).not.toContain('hunter2')
        expect(text).not.toContain('SECRET_ONLY')
    })

    it('joins a depends_on in an override file to a service in the base file', async () => {
        await put('docker-compose.yml', 'services:\n  db:\n    image: postgres:16\n')
        await put('docker-compose.override.yml', 'services:\n  api:\n    image: x\n    depends_on: [db]\n    environment:\n      DB: db:5432\n')
        const result = await run()
        expect(result.connections.map((c) => [c.source, c.target])).toEqual([['compose:api', 'compose:db']])
        expect(result.signals.map((s) => s.hint)).toEqual(['compose:db'])
    })

    it('reads a version 1 file whose services sit at the top level', async () => {
        await put(
            'docker-compose.yml',
            `configserver:
  image: acme/config
  ports:
   - "8888:8888"

accounts:
  image: acme/accounts
  links:
   - configserver
`,
        )
        const result = await run()
        expect(result.units.map((u) => [u.key, u.name])).toEqual([
            ['compose:configserver', 'configserver'],
            ['compose:accounts', 'accounts'],
        ])
        expect(result.units[1]?.evidence).toEqual([{ path: 'docker-compose.yml', start_line: 6, end_line: 9 }])
        expect(result.connections.map((c) => [c.source, c.target])).toEqual([['compose:accounts', 'compose:configserver']])
        expect(result.connections[0]?.evidence).toEqual([{ path: 'docker-compose.yml', start_line: 9, end_line: 9 }])
    })

    it('does not read a top-level mapping as version 1 services when an entry runs nothing', async () => {
        await put('docker-compose.yml', 'app:\n  image: x\nsettings:\n  debug: true\n')
        await put('compose.override.yml', 'version: "2"\nweb:\n  image: x\n')
        const result = await run()
        expect(result.units).toEqual([])
    })

    it('drops a services entry that names no image, build or extends unless another file defines it', async () => {
        await put(
            'docker-compose.yml',
            'services:\n  api:\n    image: x\n    links: [networks]\n  networks:\n    front-tier:\n      driver: bridge\n',
        )
        await put('docker-compose.override.yml', 'services:\n  api:\n    ports: ["80:80"]\n')
        const result = await run()
        expect(result.units.map((u) => [u.key, u.evidence.map((e) => e.path)])).toEqual([
            ['compose:api', ['docker-compose.override.yml']],
            ['compose:api', ['docker-compose.yml']],
        ])
        expect(result.connections).toEqual([])
    })

    it('skips a file the reader cannot open as unreadable', async () => {
        await put('docker-compose.yml', 'services:\n  a:\n    image: x\n')
        const walked = await walkRepo(root)
        const result = await readCompose(walked.files, async () => null)
        expect(result.skipped).toEqual([{ path: 'docker-compose.yml', reason: 'unreadable' }])
        expect(result.units).toEqual([])
    })

    it('keeps nothing from a file whose read fails part way', async () => {
        await put('docker-compose.yml', 'services:\n  a:\n    image: x\n    env_file: .env.example\n')
        const walked = await walkRepo(root)
        const result = await readCompose(walked.files, async (rel) => {
            if (rel === '.env.example') throw Object.assign(new Error('boom'), { code: 'EBOOM' })
            return readRepoFile(root, rel)
        })
        expect(result.skipped).toEqual([{ path: 'docker-compose.yml', reason: 'reader_failed', code: 'EBOOM' }])
        expect(result.units).toEqual([])
        expect(result.connections).toEqual([])
        expect(result.signals).toEqual([])
        expect(result.envNames).toEqual([])
    })

    it('a postgres image on a service named app is a database', async () => {
        await put('docker-compose.yml', 'services:\n  app:\n    image: postgres:16\n')
        const unit = (await run()).units.find((u) => u.name === 'app')
        expect(unit?.kind).toBe('database')
        expect(unit?.technology).toBe('PostgreSQL')
    })

    it('a postgres-backup image is a service', async () => {
        await put('docker-compose.yml', 'services:\n  db:\n    image: prodrigestivill/postgres-backup-local:16\n')
        const unit = (await run()).units.find((u) => u.name === 'db')
        expect(unit?.kind).toBe('service')
    })

    it('a caddy image is a gateway', async () => {
        await put('docker-compose.yml', 'services:\n  web:\n    image: caddy:2\n')
        const unit = (await run()).units.find((u) => u.name === 'web')
        expect(unit?.kind).toBe('gateway')
        expect(unit?.technology).toBe('Caddy')
    })

    it('a changed kind keeps the unit key and canonical key', async () => {
        const cases: [string, string, string][] = [
            ['postgres:16', 'app', 'database'],
            ['redis:7', 'main', 'cache'],
            ['caddy:2', 'web', 'gateway'],
            ['nginx:1', 'proxy', 'gateway'],
            ['kong:3', 'edge', 'gateway'],
            ['postgres-backup:1', 'db', 'service'],
            ['flyway/flyway:10', 'migrations', 'service'],
            ['ghcr.io/acme/api:1', 'api', 'service'],
        ]
        for (const [image, name, kind] of cases) {
            await put('docker-compose.yml', `services:\n  ${name}:\n    image: ${image}\n`)
            const unit = (await run()).units.find((u) => u.name === name)
            expect(unit?.kind, image).toBe(kind)
            expect(unit?.key, image).toBe(`compose:${name}`)
            expect(unit?.canonical_key, image).toBe(`compose:${name}`)
            expect(canonicalKey(unit!).canonical_key, image).toBe(`service:${name}`)
        }
    })

    it('a helper command makes a service of a known image and keeps its technology', async () => {
        await put('docker-compose.yml', 'services:\n  db:\n    image: postgres:16\n    command: ["sh", "-c", "pg_dump | restic backup"]\n')
        let unit = (await run()).units.find((u) => u.name === 'db')
        expect(unit?.kind).toBe('service')
        expect(unit?.technology).toBe('PostgreSQL')
        await put('docker-compose.yml', 'services:\n  nightly:\n    image: postgres:16\n    command: pg_backup.sh\n')
        unit = (await run()).units.find((u) => u.name === 'nightly')
        expect(unit?.kind).toBe('service')
        expect(unit?.technology).toBe('PostgreSQL')
    })

    it('a database server given settings stays a database', async () => {
        const commands = [
            '["postgres", "-c", "shared_preload_libraries=pg_cron"]',
            '["postgres", "-c", "archive_command=pgbackrest archive-push %p"]',
            '"postgres -c archive_command=\'wal-g wal-push %p\'"',
        ]
        for (const command of commands) {
            await put('docker-compose.yml', `services:\n  db:\n    image: postgres:16\n    command: ${command}\n`)
            const unit = (await run()).units.find((u) => u.name === 'db')
            expect(unit?.kind, command).toBe('database')
        }
    })

    it('a registry host or tag that reads as a helper does not change the kind', async () => {
        for (const image of ['registry.backup.io/postgres:16', 'postgres:16-pg_cron']) {
            await put('docker-compose.yml', `services:\n  db:\n    image: ${image}\n`)
            const unit = (await run()).units.find((u) => u.name === 'db')
            expect(unit?.kind, image).toBe('database')
        }
    })
})
