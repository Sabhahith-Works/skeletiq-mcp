import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readPlatformFiles } from '../src/scan/readers/platform.js'
import { scanRepo } from '../src/scan/scan.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-platform-'))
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
    return readPlatformFiles(walked.files, (rel) => readRepoFile(root, rel))
}

describe('readPlatformFiles', () => {
    it('a Procfile with web and worker gives two services', async () => {
        await put('shop/Procfile', 'web: gunicorn app:app\nworker: celery -A app worker\n')
        const result = await run()
        expect(result.units.map((u) => [u.key, u.name, u.kind, u.identity])).toEqual([
            ['platform:shop:web', 'shop', 'service', 'weak'],
            ['platform:shop:worker', 'shop-worker', 'service', 'weak'],
        ])
        expect(result.units[1]?.evidence).toMatchObject([{ path: 'shop/Procfile', start_line: 2, end_line: 2 }])
        expect(result.takes).toEqual({ 'platform:shop:web': ['shop'] })
    })

    it('a fly.toml app is one strongly named service', async () => {
        await put('svc/fly.toml', 'app = "acme-billing"\n\n[mounts]\n  source = "data"\n  destination = "/data"\n')
        const result = await run()
        expect(result.units).toHaveLength(1)
        expect(result.units[0]).toMatchObject({
            key: 'platform:svc:fly',
            name: 'acme-billing',
            kind: 'service',
            identity: 'strong',
            evidence: [{ path: 'svc/fly.toml', start_line: 1, end_line: 1 }],
        })
        expect(result.connections).toEqual([])
        expect(result.takes).toEqual({ 'platform:svc:fly': ['svc'] })
    })

    it('a fly.toml with processes gives one unit per process', async () => {
        await put('fly.toml', 'app = "acme"\n[processes]\n  app = "node server.js"\n  cron = "node cron.js"\n')
        const result = await run()
        expect(result.units.map((u) => [u.key, u.name])).toEqual([
            ['platform:.:fly-app', 'acme-app'],
            ['platform:.:fly-cron', 'acme-cron'],
        ])
        expect(result.takes).toEqual({ 'platform:.:fly-app': ['.'] })
    })

    it('a fly.toml that cannot be parsed is unparseable', async () => {
        await put('fly.toml', 'app = \n[[[')
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.skipped).toMatchObject([{ path: 'fly.toml', reason: 'unparseable' }])
    })

    it('an empty Procfile gives nothing', async () => {
        await put('Procfile', '\n# nothing here\nno colon line\n')
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.takes).toBeUndefined()
    })
})

describe('platform units in a scan', () => {
    it('a Procfile web process and the manifest in its folder are one unit', async () => {
        await put('app/Procfile', 'web: node server.js\nworker: node worker.js\n')
        await put('app/package.json', '{"name":"app","dependencies":{"express":"4.0.0"}}\n')
        const sheet = await scanRepo(root)
        const keys = sheet.units.map((u) => u.key)
        expect(keys).toContain('platform:app:web')
        expect(keys).toContain('platform:app:worker')
        expect(keys).not.toContain('manifest:app')
        const web = sheet.units.find((u) => u.key === 'platform:app:web')
        expect(web?.evidence.map((e) => e.path).sort()).toEqual(['app/Procfile', 'app/package.json'])
        expect(sheet.units.find((u) => u.key === 'platform:app:worker')?.evidence).toHaveLength(1)
    })

    it('a folder a compose service builds stays with the compose service', async () => {
        await put('compose.yaml', 'services:\n  api:\n    build: ./app\n')
        await put('app/Procfile', 'web: node server.js\n')
        await put('app/package.json', '{"name":"app","dependencies":{"express":"4.0.0"}}\n')
        const sheet = await scanRepo(root)
        const keys = sheet.units.map((u) => u.key)
        expect(keys).toContain('compose:api')
        expect(keys).not.toContain('manifest:app')
        const compose = sheet.units.find((u) => u.key === 'compose:api')
        expect(compose?.evidence.map((e) => e.path)).toContain('app/package.json')
        const web = sheet.units.find((u) => u.key === 'platform:app:web')
        expect(web?.evidence.map((e) => e.path)).toEqual(['app/Procfile'])
    })

    it('a root Procfile names web by the repo and any other process by its own name', async () => {
        await put('Procfile', 'web: node server.js\nworker: node worker.js\n')
        const sheet = await scanRepo(root)
        const repoName = sheet.repo.name
        expect(sheet.units.find((u) => u.key === 'platform:.:web')?.name).toBe(repoName)
        expect(sheet.units.find((u) => u.key === 'platform:.:worker')?.name).toBe('worker')
    })

    it('a fly.toml unit takes the folder over the Procfile web unit', async () => {
        await put('app/Procfile', 'web: node server.js\n')
        await put('app/fly.toml', 'app = "acme"\n')
        await put('app/package.json', '{"name":"app","dependencies":{"express":"4.0.0"}}\n')
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => u.key)).not.toContain('manifest:app')
        const fly = sheet.units.find((u) => u.key === 'platform:app:fly')
        expect(fly?.evidence.map((e) => e.path).sort()).toEqual(['app/fly.toml', 'app/package.json'])
        expect(sheet.units.find((u) => u.key === 'platform:app:web')?.evidence.map((e) => e.path)).toEqual(['app/Procfile'])
    })

    it('a Procfile with no web process gives takes to its first process', async () => {
        await put('svc/Procfile', 'worker: node w.js\nclock: node c.js\n')
        const result = await run()
        expect(result.takes).toEqual({ 'platform:svc:worker': ['svc'] })
    })
})

describe('Procfile.dev and compose', () => {
    it('reads Procfile.dev, with a process in both files as one unit', async () => {
        await put('Procfile', 'worker: bundle exec sidekiq\n')
        await put('Procfile.dev', '# local\nworker: bundle exec sidekiq\nvite: yarn dev\n')
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => [u.key, u.name, u.state, u.evidence])).toEqual([
            ['platform:.:vite', 'vite', 'declared', [{ path: 'Procfile.dev', start_line: 3, end_line: 3 }]],
            ['platform:.:worker', 'worker', 'declared', [{ path: 'Procfile', start_line: 1, end_line: 1 }, { path: 'Procfile.dev', start_line: 2, end_line: 2 }]],
        ])
    })

    it('a process the compose file beside it declares is that service', async () => {
        await put('docker-compose.yml', 'services:\n  web:\n    image: acme/web\n')
        await put('Procfile.dev', 'web: rails server\n')
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => [u.key, u.evidence])).toEqual([
            ['compose:web', [{ path: 'docker-compose.yml', start_line: 2, end_line: 3 }, { path: 'Procfile.dev', start_line: 1, end_line: 1 }]],
        ])
    })
})
