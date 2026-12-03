import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readHelm } from '../src/scan/readers/helm.js'
import { scanRepo } from '../src/scan/scan.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-helm-'))
})
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

async function put(rel: string, content: string): Promise<void> {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
}

const CHART = `apiVersion: v2
name: shop
version: 0.1.0
dependencies:
  - name: postgresql
    version: 15.0.0
    repository: https://charts.bitnami.com/bitnami
  - name: common
    version: 2.0.0
`

const TEMPLATE = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
spec:
  template:
    spec:
      containers:
        - name: app
          image: "{{ .Values.image }}"
`

describe('readHelm', () => {
    it('a chart with a postgresql dependency is a service, a database and one declared connection', async () => {
        await put('chart/Chart.yaml', CHART)
        const walked = await walkRepo(root)
        const result = await readHelm(walked.files, (rel) => readRepoFile(root, rel))
        expect(result.units.map((u) => [u.key, u.kind, u.state, u.identity])).toEqual([
            ['helm:chart', 'service', 'declared', 'strong'],
            ['helm:chart/postgresql', 'database', 'declared', 'weak'],
        ])
        expect(result.units[0]?.name).toBe('shop')
        expect(result.connections).toHaveLength(1)
        expect(result.connections[0]).toMatchObject({ source: 'helm:chart', target: 'helm:chart/postgresql' })
        expect(result.connections[0]?.evidence[0]?.start_line).toBe(5)
        expect(result.renderedBy).toEqual(['chart'])
    })

    it('templates under a read chart leave no unrendered count', async () => {
        await put('chart/Chart.yaml', CHART)
        await put('chart/templates/deployment.yaml', TEMPLATE)
        await put('other/deployment.yaml', TEMPLATE)
        const sheet = await scanRepo(root, {})
        const unrendered = sheet.skipped.filter((s) => s.reason === 'unrendered').map((s) => s.path)
        expect(unrendered).toEqual(['other/deployment.yaml'])
    })

    it('a chart with no dependencies is one unit', async () => {
        await put('Chart.yaml', 'apiVersion: v2\nname: solo\nversion: 1.0.0\n')
        const walked = await walkRepo(root)
        const result = await readHelm(walked.files, (rel) => readRepoFile(root, rel))
        expect(result.units).toHaveLength(1)
        expect(result.connections).toEqual([])
    })

    it('an unparseable chart is unparseable and its templates stay unrendered', async () => {
        await put('chart/Chart.yaml', 'name: [unclosed\n')
        await put('chart/templates/deployment.yaml', TEMPLATE)
        const sheet = await scanRepo(root, {})
        expect(sheet.skipped.map((s) => `${s.path}:${s.reason}`)).toEqual([
            'chart/Chart.yaml:unparseable',
            'chart/templates/deployment.yaml:unrendered',
        ])
    })

    it('two aliased dependencies on one chart are two databases and two connections', async () => {
        await put(
            'chart/Chart.yaml',
            'apiVersion: v2\nname: shop\nversion: 1.0.0\ndependencies:\n  - name: postgresql\n    alias: orders-db\n    version: 15.0.0\n  - name: postgresql\n    alias: users-db\n    version: 15.0.0\n',
        )
        const sheet = await scanRepo(root, {})
        const databases = sheet.units.filter((u) => u.kind === 'database')
        expect(databases.map((u) => u.name).sort()).toEqual(['orders-db', 'users-db'])
        expect(sheet.connections).toHaveLength(2)
        expect(sheet.connections.map((c) => c.evidence[0]?.start_line).sort()).toEqual([5, 8])
    })

    it('two charts that each depend on postgresql keep weak, distinct database keys', async () => {
        const chart = (name: string) =>
            `apiVersion: v2\nname: ${name}\nversion: 1.0.0\ndependencies:\n  - name: postgresql\n    version: 15.0.0\n`
        await put('orders/Chart.yaml', chart('orders'))
        await put('users/Chart.yaml', chart('users'))
        const sheet = await scanRepo(root, {})
        const databases = sheet.units.filter((u) => u.kind === 'database')
        expect(databases).toHaveLength(2)
        expect(databases.every((u) => u.identity === 'weak')).toBe(true)
        expect(new Set(databases.map((u) => u.canonical_key)).size).toBe(2)
    })

    it.each([
        ['quoted', 'apiVersion: v2\nname: "{{cookiecutter.slug}}"\nversion: 1.0.0\n'],
        ['unquoted', 'apiVersion: v2\nname: {{ cookiecutter.slug }}\nversion: 1.0.0\n'],
    ])('a %s templated chart name is unrendered, with no unit', async (_form, text) => {
        await put('chart/Chart.yaml', text)
        await put('chart/templates/deployment.yaml', TEMPLATE)
        const sheet = await scanRepo(root, {})
        expect(sheet.units.filter((u) => u.source === 'helm')).toEqual([])
        expect(sheet.skipped.map((s) => `${s.path}:${s.reason}`)).toEqual([
            'chart/Chart.yaml:unrendered',
            'chart/templates/deployment.yaml:unrendered',
        ])
    })
})

describe('a chart in a repo that deploys without it', () => {
    const PLAIN = 'apiVersion: v2\nname: shop-chart\nversion: 0.1.0\n'

    it('is observed beside a compose service or a plain workload, not declared', async () => {
        await put('chart/Chart.yaml', PLAIN)
        await put('docker-compose.yml', 'services:\n  web:\n    image: acme/web\n')
        const chart = async () => (await scanRepo(root)).units.find((u) => u.key === 'helm:chart')
        expect(await chart()).toMatchObject({ name: 'shop-chart', state: 'observed', evidence: [{ path: 'chart/Chart.yaml', start_line: 1, end_line: 3 }] })
        await rm(path.join(root, 'docker-compose.yml'))
        await put('k8s/web.yaml', 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n')
        expect((await chart())?.state).toBe('observed')
    })

    it('stays declared when only its own templates hold workloads', async () => {
        await put('chart/Chart.yaml', PLAIN)
        await put('chart/templates/web.yaml', TEMPLATE)
        await put('chart/templates/plain.yaml', 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n')
        expect((await scanRepo(root)).units.find((u) => u.key === 'helm:chart')?.state).toBe('declared')
    })
})
