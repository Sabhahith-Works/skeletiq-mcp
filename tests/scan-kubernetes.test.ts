import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readKubernetes } from '../src/scan/readers/kubernetes.js'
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
})
