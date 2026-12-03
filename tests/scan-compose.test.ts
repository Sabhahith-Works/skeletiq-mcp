import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { scanRepo } from '../src/scan/scan.js'
import { canonicalKey } from '../src/scan/keys.js'
import { imageName } from '../src/scan/readers/reader.js'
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

    it('an image that is only a required variable gives no technology', async () => {
        await put('docker-compose.yml', 'services:\n  web:\n    image: ${IMAGE_WEB:?set IMAGE_WEB}\n')
        const unit = (await run()).units.find((u) => u.name === 'web')
        expect(unit?.technology).toBeNull()
        expect(unit?.kind).toBe('service')
    })

    it('an image with a default is read from the default', async () => {
        await put('docker-compose.yml', 'services:\n  db:\n    image: ${IMAGE:-postgres:16}\n')
        const unit = (await run()).units.find((u) => u.name === 'db')
        expect(unit?.kind).toBe('database')
        expect(unit?.technology).toBe('PostgreSQL')
    })

    it('an image named inside an error message is not read', async () => {
        await put('docker-compose.yml', 'services:\n  db:\n    image: ${IMAGE_DB:?set it, e.g. docker.io/library/postgres:16}\n')
        const unit = (await run()).units.find((u) => u.name === 'db')
        expect(unit?.kind).toBe('service')
        expect(unit?.technology).toBeNull()
    })

    it('nested variables keep a default image and never read an error message', async () => {
        await put('docker-compose.yml', 'services:\n  db:\n    image: ${IMAGE:-${REG:-docker.io}/postgres:16}\n  other:\n    image: ${IMAGE_DB:?set ${X} or docker.io/library/postgres:16}\n')
        const units = (await run()).units
        const db = units.find((u) => u.name === 'db')
        expect(db?.kind).toBe('database')
        expect(db?.technology).toBe('PostgreSQL')
        const other = units.find((u) => u.name === 'other')
        expect(other?.kind).toBe('service')
        expect(other?.technology).toBeNull()
    })

    it('reads the name of an image that holds variables', () => {
        const cases: [string, string | null][] = [
            ['${IMAGE_WEB:?set IMAGE_WEB}', null],
            ['${IMAGE:-postgres:16}', 'postgres'],
            ['${REG:?x}/web:1', 'web'],
            ['acme/${APP}:1', null],
            ['web-${ENV}:1', null],
            ['nginx:${TAG}', 'nginx'],
            ['${IMAGE:-${REG:-docker.io}/postgres:16}', 'docker.io/postgres'],
            ['${IMAGE:-postgres:${V}}', 'postgres'],
            ['${IMAGE_DB:?set ${X} or docker.io/library/postgres:16}', null],
        ]
        for (const [image, expected] of cases) expect(imageName(image), image).toBe(expected)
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

describe('connections from variables, commands and merged services', () => {
    const links = (result: Awaited<ReturnType<typeof run>>) => result.connections.map((c) => [c.source, c.target, c.evidence[0]?.start_line])

    it('a variable whose value is the host of another service connects to it and stays a signal', async () => {
        await put('docker-compose.yml', BASIC)
        const result = await run()
        expect(links(result)).toEqual([
            ['compose:api', 'compose:db', 5],
            ['compose:api', 'compose:cache', 8],
        ])
        expect(result.connections[1]?.evidence).toEqual([{ path: 'docker-compose.yml', start_line: 8, end_line: 8, match: { token: 'cache', in: 'lines' } }])
        expect(result.signals.map((s) => s.name)).toEqual(['DATABASE_URL', 'CACHE_HOST'])
    })

    it('an external link to a service of the folder connects to it, one to anything else does not', async () => {
        await put('docker-compose.yml', 'services:\n  user:\n    image: acme/user\n    external_links:\n      - elk\n      - kafka:broker\n  kafka:\n    image: wurstmeister/kafka\n')
        const result = await run()
        expect(result.connections.map((c) => [c.source, c.target, c.evidence])).toEqual([['compose:user', 'compose:kafka', [{ path: 'docker-compose.yml', start_line: 5, end_line: 6 }]]])
    })

    it('a default in a variable counts as its value', async () => {
        await put('docker-compose.yml', 'services:\n  api:\n    image: acme/api\n    environment:\n      - REDIS_HOST=${REDIS_HOST:-cache}\n      - DB_URL=${DB_URL}\n  cache:\n    image: redis\n')
        expect(links(await run())).toEqual([['compose:api', 'compose:cache', 5]])
    })

    it('a value that only equals a service name does not connect to it', async () => {
        await put('docker-compose.yml', 'services:\n  shop:\n    image: acme/shop\n  db:\n    image: postgres\n    environment:\n      POSTGRES_USER: shop\n')
        expect((await run()).connections).toEqual([])
    })

    it('a host flag or a URL in the command connects, a bare word does not', async () => {
        await put(
            'docker-compose.yml',
            'services:\n  router:\n    image: traefik\n  load:\n    image: acme/load\n    command: "-d 60 -h router"\n  probe:\n    image: acme/probe\n    command: ["check", "http://router:80/health"]\n  worker:\n    image: acme/app\n    command: run router\n',
        )
        expect(links(await run())).toEqual([
            ['compose:load', 'compose:router', 6],
            ['compose:probe', 'compose:router', 9],
        ])
    })

    it('a service written with a merge key has the image, variables and links of what it merges', async () => {
        await put(
            'docker-compose.yml',
            `x-env: &env
  BROKER_URL: amqp://mq:5672
x-app: &app
  image: postgres:16
services:
  store:
    <<: *app
  worker:
    image: acme/worker
    environment:
      <<: *env
      MODE: fast
    depends_on:
      - store
  mq:
    image: rabbitmq
`,
        )
        const result = await run()
        expect(result.units.map((u) => [u.name, u.kind])).toEqual([['store', 'database'], ['worker', 'service'], ['mq', 'queue']])
        expect(links(result)).toEqual([
            ['compose:worker', 'compose:store', 14],
            ['compose:worker', 'compose:mq', 2],
        ])
        expect(result.envNames.sort()).toEqual(['BROKER_URL', 'MODE'])
    })

    it('a variable or build argument of an outside service connects the service to it', async () => {
        await put(
            'docker-compose.yml',
            `services:
  web:
    build:
      context: .
      args:
        VITE_SENTRY_DSN: \${VITE_SENTRY_DSN:-}
    environment:
      - OPENAI_API_KEY=\${OPENAI_API_KEY}
      - STRIPE_KEY=
      - S3_BUCKET=uploads
      - S3_ENDPOINT=http://files:9000
  files:
    image: minio/minio
`,
        )
        const result = await run()
        expect(result.connections.filter((c) => c.target.startsWith('third-party:')).map((c) => [c.target, c.protocol, c.evidence])).toEqual([
            ['third-party:OpenAI', 'https', [{ path: 'docker-compose.yml', start_line: 8, end_line: 8, match: { token: 'OPENAI_API_KEY', in: 'lines' } }]],
            ['third-party:Sentry', 'https', [{ path: 'docker-compose.yml', start_line: 6, end_line: 6, match: { token: 'VITE_SENTRY_DSN', in: 'lines' } }]],
        ])
        expect(result.units.find((u) => u.key === 'third-party:OpenAI')).toMatchObject({ kind: 'external', state: 'observed' })
        // The bucket is on this repo's own store, so it names no outside service.
        expect(links(result)).toContainEqual(['compose:web', 'compose:files', 11])
        expect(result.units.map((u) => u.name)).not.toContain('Amazon S3')
    })

    describe('where a merged entry is cited', () => {
        const DBS = '  db1:\n    image: postgres\n  db2:\n    image: postgres\n'
        const cited = async (text: string) => {
            await put('docker-compose.yml', text)
            return (await run()).connections.map((c) => [c.source, c.target, c.evidence[0]?.start_line, c.evidence[0]?.end_line, c.evidence[0]?.match?.token])
        }

        it('a variable, at the mapping the service merges when two set it', async () => {
            const anchors = 'x-a: &a\n  DB_HOST: db1\nx-b: &b\n  DB_HOST: db2\nservices:\n'
            const service = (name: string, environment: string) => `  ${name}:\n    image: acme/app\n    environment:${environment}\n`
            expect(await cited(`${anchors}${service('one', '\n      <<: *a')}${service('two', '\n      <<: *b')}${service('three', ' *b')}${service('four', '\n      <<: [*b, *a]')}${DBS}`)).toEqual([
                ['compose:one', 'compose:db1', 2, 2, 'db1'],
                ['compose:two', 'compose:db2', 4, 4, 'db2'],
                ['compose:three', 'compose:db2', 4, 4, 'db2'],
                ['compose:four', 'compose:db2', 4, 4, 'db2'],
            ])
        })

        it('a command, a variable and a dependency of a merged service, at that service', async () => {
            const base = (name: string, db: string) => `x-${name}: &${name}\n  image: acme/app\n  command: probe -h ${db}\n  environment:\n    - OTHER_HOST=${db === 'db1' ? 'db2' : 'db1'}\n`
            expect(await cited(`${base('a', 'db1')}${base('b', 'db2')}services:\n  one:\n    <<: *a\n  two:\n    <<: *b\n${DBS}`)).toEqual([
                ['compose:one', 'compose:db2', 5, 5, 'db2'],
                ['compose:one', 'compose:db1', 3, 3, 'db1'],
                ['compose:two', 'compose:db1', 10, 10, 'db1'],
                ['compose:two', 'compose:db2', 8, 8, 'db2'],
            ])
            expect(await cited(`x-a: &a\n  depends_on:\n    - db1\nx-b: &b\n  depends_on:\n    - db2\nservices:\n  two:\n    <<: *b\n    image: acme/app\n${DBS}`)).toEqual([['compose:two', 'compose:db2', 6, 6, undefined]])
        })

        it('a value that is an alias, by the name of its variable', async () => {
            expect(await cited(`x-host: &host db2\nservices:\n  one:\n    image: acme/app\n    environment:\n      DB_HOST: *host\n${DBS}`)).toEqual([['compose:one', 'compose:db2', 6, 6, 'DB_HOST']])
        })
    })

    it('a variable that lists who may call the service connects to none of them', async () => {
        await put(
            'docker-compose.yml',
            'services:\n  api:\n    image: acme/api\n    environment:\n      CORS_ORIGIN: http://web:3000\n      ALLOWED_HOSTS: web\n      CSRF_TRUSTED_ORIGINS: http://web:3000,https://github.com\n  web:\n    image: acme/web\n    environment:\n      API_URL: http://api:8000\n',
        )
        const result = await run()
        expect(links(result)).toEqual([['compose:web', 'compose:api', 11]])
        expect(result.units.map((u) => u.name)).toEqual(['api', 'web'])
        expect(result.signals.map((s) => s.name)).toContain('CORS_ORIGIN')
    })
})

describe('the kind of a service', () => {
    it('comes from the file that names the image when an override file is read first', async () => {
        await put('docker-compose.override.yml', 'services:\n  ordersdb:\n    environment:\n      - A=1\n')
        await put('docker-compose.yml', 'services:\n  ordersdb:\n    image: postgres\n')
        const sheet = await scanRepo(root)
        expect(sheet.units).toMatchObject([
            { key: 'compose:ordersdb', kind: 'database', technology: 'PostgreSQL', evidence: [{ path: 'docker-compose.override.yml', start_line: 2 }, { path: 'docker-compose.yml', start_line: 2 }] },
        ])
    })

    it('comes from the Dockerfile for each of the services that build it', async () => {
        await put('store/Dockerfile', 'FROM mongo:3\nADD init.sh /init.sh\n')
        await put('docker-compose.yml', 'services:\n  a-store:\n    build: store\n  b-store:\n    image: acme/store\n    build: ./store\n')
        const sheet = await scanRepo(root)
        expect(sheet.units.filter((u) => u.key.startsWith('compose:')).map((u) => [u.name, u.kind, u.technology])).toEqual([
            ['a-store', 'database', 'MongoDB'],
            ['b-store', 'database', 'MongoDB'],
        ])
    })

    it('a web server with its pages mounted is a service', async () => {
        await put('docker-compose.yml', 'services:\n  site:\n    image: nginx\n    volumes:\n      - ./dist:/usr/share/nginx/html\n  proxy:\n    image: nginx\n    volumes:\n      - ./nginx.conf:/etc/nginx/nginx.conf\n')
        expect((await run()).units.map((u) => [u.name, u.kind])).toEqual([['site', 'service'], ['proxy', 'gateway']])
    })
})
