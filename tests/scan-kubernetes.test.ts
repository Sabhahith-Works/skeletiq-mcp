import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readKubernetes } from '../src/scan/readers/kubernetes.js'
import { scanRepo } from '../src/scan/scan.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-k8s-'))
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
    return readKubernetes(walked.files, (rel) => readRepoFile(root, rel))
}

const MULTI = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: ghcr.io/acme/web:3
          env:
            - name: API_URL
              value: http://secretvalue.internal
---
apiVersion: v1
kind: Service
metadata:
  name: web-svc
  namespace: shop
spec:
  selector:
    app: web
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: edge
  namespace: shop
spec:
  ingressClassName: nginx
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: ignored
`

describe('readKubernetes', () => {
    it('reads multi-document files and joins a Service to its Deployment', async () => {
        await put('k8s/all.yaml', MULTI)
        const result = await run()
        expect(result.units.map((u) => u.key).sort()).toEqual(['k8s:Deployment/shop/web', 'k8s:Ingress/shop/edge'])
        const web = result.units.find((u) => u.key === 'k8s:Deployment/shop/web')
        expect(web?.kind).toBe('service')
        expect(web?.state).toBe('declared')
        expect(web?.technology).toBe('ghcr.io/acme/web')
        expect(web?.evidence.map((e) => [e.start_line, e.end_line])).toEqual([
            [1, 20],
            [22, 29],
        ])
        const edge = result.units.find((u) => u.key === 'k8s:Ingress/shop/edge')
        expect(edge?.kind).toBe('gateway')
        expect(result.envNames).toEqual(['API_URL'])
        expect(JSON.stringify(result)).not.toContain('secretvalue')
    })

    it('names a postgres image as a database called PostgreSQL', async () => {
        await put(
            'db.yaml',
            'apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: db\nspec:\n  template:\n    spec:\n      containers:\n        - name: db\n          image: postgres:16-alpine\n',
        )
        const result = await run()
        const db = result.units.find((u) => u.name === 'db')
        expect(db?.kind).toBe('database')
        expect(db?.technology).toBe('PostgreSQL')
    })

    it('does not add a unit for a Service', async () => {
        await put('svc.yaml', MULTI)
        const result = await run()
        expect(result.units.some((u) => u.key.includes('Service'))).toBe(false)
    })

    it('skips a Helm template as unrendered', async () => {
        await put(
            'chart/templates/deploy.yaml',
            'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n',
        )
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.skipped).toEqual([{ path: 'chart/templates/deploy.yaml', reason: 'unrendered' }])
    })

    it('skips unparseable manifests with the line', async () => {
        await put('bad.yaml', 'apiVersion: apps/v1\nkind: Deployment\nmetadata: [oops\n')
        const result = await run()
        expect(result.skipped).toEqual([{ path: 'bad.yaml', reason: 'unparseable', line: 4 }])
    })

    it('ignores yaml files that are not manifests', async () => {
        await put('.github/workflows/ci.yml', 'name: ci\non: push\n')
        const result = await run()
        expect(result).toEqual({ units: [], connections: [], signals: [], envNames: [], skipped: [] })
    })

    it('keeps a workload whose annotation carries a template expression', async () => {
        await put(
            'deploy.yaml',
            'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  annotations:\n    vault.hashicorp.com/agent-inject-template: "{{ with secret }}x{{ end }}"\nspec:\n  template:\n    spec:\n      containers:\n        - name: web\n          image: nginx\n',
        )
        const result = await run()
        expect(result.skipped).toEqual([])
        expect(result.units.map((u) => u.key)).toEqual(['k8s:Deployment/default/web'])
    })

    it('skips a file the reader cannot open as unreadable', async () => {
        await put('deploy.yaml', 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n')
        const walked = await walkRepo(root)
        const result = await readKubernetes(walked.files, async () => null)
        expect(result.skipped).toEqual([{ path: 'deploy.yaml', reason: 'unreadable' }])
    })

    it('skips a file whose read throws and keeps nothing from it', async () => {
        await put('deploy.yaml', 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n')
        const walked = await walkRepo(root)
        const result = await readKubernetes(walked.files, async () => {
            throw Object.assign(new Error('boom'), { code: 'EBOOM' })
        })
        expect(result.skipped).toEqual([{ path: 'deploy.yaml', reason: 'reader_failed', code: 'EBOOM' }])
        expect(result.units).toEqual([])
    })

    function deployment(name: string, image: string): string {
        return `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: ${name}\nspec:\n  template:\n    spec:\n      containers:\n        - name: c\n          image: ${image}\n`
    }

    it('a postgres image on a workload named app is a database', async () => {
        await put('app.yaml', deployment('app', 'postgres:16'))
        const unit = (await run()).units.find((u) => u.name === 'app')
        expect(unit?.kind).toBe('database')
    })

    it('a postgres-backup image is a service', async () => {
        await put('db.yaml', deployment('db', 'prodrigestivill/postgres-backup-local:16'))
        const unit = (await run()).units.find((u) => u.name === 'db')
        expect(unit?.kind).toBe('service')
    })

    it('a caddy image is a gateway', async () => {
        await put('web.yaml', deployment('web', 'caddy:2'))
        const unit = (await run()).units.find((u) => u.name === 'web')
        expect(unit?.kind).toBe('gateway')
        expect(unit?.key).toBe('k8s:Deployment/default/web')
        expect(unit?.canonical_key).toBe('k8s:Deployment/default/web')
    })

    it('a helper in command or args makes a service of a known image', async () => {
        const cases: [string, string][] = [
            ['command', '["sh", "-c", "pg_dump | restic backup"]'],
            ['args', '["pg_backup.sh"]'],
        ]
        for (const [field, value] of cases) {
            await put('db.yaml', `${deployment('db', 'postgres:16')}          ${field}: ${value}\n`)
            const unit = (await run()).units.find((u) => u.name === 'db')
            expect(unit?.kind, field).toBe('service')
            expect(unit?.technology, field).toBe('PostgreSQL')
            expect(unit?.key, field).toBe('k8s:Deployment/default/db')
            expect(unit?.canonical_key, field).toBe('k8s:Deployment/default/db')
        }
    })

    it('a database server given settings stays a database', async () => {
        await put('db.yaml', `${deployment('db', 'postgres:16')}          args: ["-c", "archive_command=wal-g wal-push %p"]\n`)
        const unit = (await run()).units.find((u) => u.name === 'db')
        expect(unit?.kind).toBe('database')
    })

    const workloadWithEnv = (name: string, env: string) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    spec:
      containers:
        - name: ${name}
          image: ghcr.io/acme/${name}:1
          env:
${env}
`
    const service = (name: string) => `---
apiVersion: v1
kind: Service
metadata:
  name: ${name}
spec:
  selector:
    app: ${name}
`

    it('an env value naming another Service makes a signal with the env name and no value', async () => {
        await put(
            'k8s/all.yaml',
            `${workloadWithEnv('web', '            - name: API_URL\n              value: http://api-svc:8080/v1\n            - name: CACHE\n              value: cache:6379')}${service('api-svc')}${service('cache')}`,
        )
        const result = await run()
        expect(result.signals.map((s) => [s.kind, s.name, s.hint, s.from, s.evidence[0]?.start_line]).sort()).toEqual([
            ['env_value', 'API_URL', 'api-svc', 'k8s:Deployment/default/web', 12],
            ['env_value', 'CACHE', 'cache', 'k8s:Deployment/default/web', 14],
        ])
        expect(JSON.stringify(result.signals)).not.toContain('8080')
        expect(JSON.stringify(result.signals)).not.toContain('6379')
    })

    it('an env value naming nothing known makes no signal', async () => {
        await put('k8s/all.yaml', `${workloadWithEnv('web', '            - name: API_URL\n              value: http://elsewhere.example.com')}${service('api-svc')}`)
        expect((await run()).signals).toEqual([])
    })

    it('a host is compared whole: a public host or a username that shares a Service name gives no signal', async () => {
        await put(
            'k8s/all.yaml',
            `${workloadWithEnv('web', '            - name: STRIPE\n              value: https://api.stripe.com/v1\n            - name: DSN\n              value: postgres://orders:1234@db:5432/x')}${service('api')}${service('orders')}${service('db')}`,
        )
        const result = await run()
        expect(result.signals.map((s) => [s.name, s.hint])).toEqual([['DSN', 'db']])
        expect(JSON.stringify(result.signals)).not.toContain('1234')
    })

    it('a cluster-qualified host names the Service', async () => {
        await put(
            'k8s/all.yaml',
            `${workloadWithEnv('web', '            - name: API\n              value: http://api.default.svc.cluster.local')}${service('api')}`,
        )
        expect((await run()).signals.map((s) => s.hint)).toEqual(['api'])
    })

    it('a qualified host carries the target namespace', async () => {
        const ns = (text: string, namespace: string) => text.replace('metadata:\n  name:', `metadata:\n  namespace: ${namespace}\n  name:`)
        const env = (url: string) => `            - name: API\n              value: ${url}`
        for (const [url, expected] of [
            ['http://api.backend.svc.cluster.local', ['api']],
            ['http://api.frontend.svc.cluster.local', []],
        ] as const) {
            await put('k8s/all.yaml', `${ns(workloadWithEnv('web', env(url)), 'frontend')}${ns(service('api'), 'backend')}`)
            expect((await run()).signals.map((s) => s.hint)).toEqual(expected)
        }
    })

    it('a bare host does not name a Service in another namespace when the own namespace has that name', async () => {
        const ns = (text: string, namespace: string) => text.replace('metadata:\n  name:', `metadata:\n  namespace: ${namespace}\n  name:`)
        await put(
            'k8s/all.yaml',
            `${ns(workloadWithEnv('web', '            - name: API\n              value: http://api:80').replace('  template:\n', '  template:\n    metadata:\n      labels:\n        app: api\n'), 'frontend')}${ns(service('api'), 'frontend')}${ns(service('api'), 'backend')}`,
        )
        expect((await run()).signals).toEqual([])
    })

    it('URL lists and credentials are split per URL', async () => {
        const cases: [string, string[]][] = [
            ['amqp://orders:1234@rabbit-0:5672,amqp://orders:1234@rabbit-1:5672', ['rabbit-0', 'rabbit-1']],
            ['http://web2,http://admin', ['web2', 'admin']],
            ['orders:1234@tcp(db:3306)/x', ['db']],
            ['orders:1234@db:5432', ['db']],
        ]
        for (const [value, expected] of cases) {
            await put(
                'k8s/all.yaml',
                `${workloadWithEnv('web', `            - name: URLS\n              value: "${value}"`)}${['orders', 'rabbit-0', 'rabbit-1', 'web2', 'admin', 'db'].map(service).join('')}`,
            )
            expect((await run()).signals.map((s) => s.hint).sort()).toEqual([...expected].sort())
        }
    })

    it('a workload does not signal the Service that selects it, whatever its name', async () => {
        await put(
            'k8s/all.yaml',
            `${workloadWithEnv('kafka', '            - name: LISTENERS\n              value: PLAINTEXT://kafka-headless:9092').replace('  template:\n', '  template:\n    metadata:\n      labels:\n        app: kafka\n')}${service('kafka-headless').replace('app: kafka-headless', 'app: kafka')}`,
        )
        expect((await run()).signals).toEqual([])
    })

    it('several hundred workloads across namespaces give the exact signals and a complete scan', async () => {
        const count = 300
        const docs: string[] = []
        for (let i = 0; i < count; i++) {
            const ns = `ns${i % 10}`
            const next = (i + 1) % count
            const env = Array.from({ length: 10 }, (_, e) =>
                e === 0
                    ? `            - name: PEER\n              value: http://app-${next}.ns${next % 10}:80`
                    : `            - name: FLAG_${e}\n              value: "true"`,
            ).join('\n')
            docs.push(`apiVersion: apps/v1
kind: Deployment
metadata:
  name: app-${i}
  namespace: ${ns}
spec:
  selector:
    matchLabels:
      app: app-${i}
  template:
    metadata:
      labels:
        app: app-${i}
    spec:
      containers:
        - name: app
          image: ghcr.io/acme/app:1
          env:
${env}
---
apiVersion: v1
kind: Service
metadata:
  name: svc-${i}
  namespace: ${ns}
spec:
  selector:
    app: app-${i}
`)
        }
        await put('k8s/all.yaml', docs.join('---\n'))
        const sheet = await scanRepo(root, {})
        expect(sheet.truncated).toBe(false)
        expect(sheet.signals.filter((s) => s.kind === 'env_value')).toHaveLength(count)
    })
})

describe('connections from a workload', () => {
    const deployment = (name: string, container: string, extra = '') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      containers:
        - name: main
${container}
${extra}---
`
    const svc = (name: string, app: string) => `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\nspec:\n  selector:\n    app: ${app}\n---\n`

    it('an env value naming a Service connects to the workload it selects and stays a signal', async () => {
        await put('all.yaml', deployment('web', '          image: acme/web\n          env:\n            - name: API_ADDR\n              value: api-svc:8080') + deployment('api', '          image: acme/api') + svc('api-svc', 'api'))
        const result = await run()
        expect(result.connections).toEqual([
            {
                key: 'k8s:Deployment/default/web->k8s:Deployment/default/api',
                source: 'k8s:Deployment/default/web',
                target: 'k8s:Deployment/default/api',
                protocol: null,
                evidence: [{ path: 'all.yaml', start_line: 15, end_line: 16, match: { token: 'API_ADDR', in: 'lines' } }],
            },
        ])
        expect(result.signals.map((s) => [s.name, s.hint])).toEqual([['API_ADDR', 'api-svc']])
    })

    it('a whole value is a host only for a variable named like one or a cluster host name', async () => {
        const env = '          image: acme/web\n          env:\n            - name: DB_HOST\n              value: db\n            - name: ZIPKIN\n              value: traces.default.svc.cluster.local\n            - name: OWNER\n              value: api'
        await put('all.yaml', ['db', 'traces', 'api'].map((name) => deployment(name, `          image: acme/${name}`)).join('') + deployment('web', env))
        expect((await run()).connections.map((c) => c.target)).toEqual(['k8s:Deployment/default/db', 'k8s:Deployment/default/traces'])
    })

    it('a variable that lists who may call the workload stays a signal and connects nothing', async () => {
        const env = '          image: acme/api\n          env:\n            - name: CORS_ORIGIN\n              value: http://web:3000\n            - name: ALLOWED_HOSTS\n              value: web'
        await put('all.yaml', deployment('api', env) + deployment('web', '          image: acme/web'))
        const result = await run()
        expect(result.connections).toEqual([])
        expect(result.signals.map((s) => [s.name, s.hint])).toEqual([['CORS_ORIGIN', 'web'], ['ALLOWED_HOSTS', 'web']])
    })

    it('a host in the command or the arguments connects, cited there', async () => {
        await put('all.yaml', deployment('heap', '          image: acme/heap\n          command:\n            - /heap\n            - --sink=influxdb:http://metrics:8086') + deployment('metrics', '          image: influxdb'))
        expect((await run()).connections).toMatchObject([
            { source: 'k8s:Deployment/default/heap', target: 'k8s:Deployment/default/metrics', evidence: [{ path: 'all.yaml', start_line: 15, end_line: 16, match: { token: 'metrics', in: 'lines' } }] },
        ])
    })

    it('a variable of an outside service connects the workload to it', async () => {
        await put('all.yaml', deployment('ai', '          image: acme/ai\n          env:\n            - name: ALLOYDB_CLUSTER_NAME\n              value: main'))
        const result = await run()
        expect(result.units.map((u) => [u.name, u.state])).toEqual([['ai', 'declared'], ['Google Cloud AlloyDB', 'observed']])
        expect(result.connections).toMatchObject([{ target: 'third-party:Google Cloud AlloyDB', protocol: 'https', evidence: [{ start_line: 15, end_line: 16 }] }])
    })

    it('reads the items of a List', async () => {
        await put('list.yaml', 'apiVersion: v1\nkind: List\nitems:\n- apiVersion: apps/v1\n  kind: Deployment\n  metadata:\n    name: tracing\n  spec:\n    template:\n      spec:\n        containers:\n        - name: main\n          image: acme/tracing\n')
        expect((await run()).units).toMatchObject([{ key: 'k8s:Deployment/default/tracing', evidence: [{ path: 'list.yaml', start_line: 4, end_line: 13 }] }])
    })

    it('a container port named after a store gives an unknown image its kind', async () => {
        await put('all.yaml', deployment('user-db', '          image: acme/user-db\n          ports:\n            - name: mongo\n              containerPort: 27017') + deployment('web', '          image: acme/web\n          ports:\n            - name: http\n              containerPort: 80'))
        expect((await run()).units.map((u) => [u.name, u.kind, u.technology])).toEqual([
            ['user-db', 'database', 'MongoDB'],
            ['web', 'service', 'acme/web'],
        ])
    })
})
