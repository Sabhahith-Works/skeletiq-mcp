import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const opened = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    return {
        ...actual,
        open: async (...args: Parameters<typeof actual.open>) => {
            opened.paths.push(String(args[0]))
            return actual.open(...args)
        },
        readFile: async (...args: Parameters<typeof actual.readFile>) => {
            opened.paths.push(String(args[0]))
            return (actual.readFile as (...a: unknown[]) => unknown)(...args) as never
        },
    }
})

import { readHead, readRepoRef } from '../src/scan/git.js'
import { MAX_SCAN_FILES, SCAN_DEADLINE_MS } from '../src/scan/limits.js'
import { scanForDrift } from '../src/scan/drift.js'
import { renderPreview } from '../src/scan/preview.js'
import { scanRepo } from '../src/scan/scan.js'
import { isEnvTemplate, readRepoFile, walkRepo } from '../src/scan/walk.js'

let base: string
let root: string
beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'scan-walk-'))
    root = path.join(base, 'repo')
    await mkdir(root)
})
afterEach(async () => {
    for (const rel of ['locked', 'sub']) await chmod(path.join(root, rel), 0o755).catch(() => undefined)
    await rm(base, { recursive: true, force: true })
})

async function put(rel: string, content = 'x'): Promise<void> {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
}

const BIG = 'x'.repeat(1_200_000)

describe('oversized files', () => {
    const reasonOf = (sheet: Awaited<ReturnType<typeof scanRepo>>, rel: string) => sheet.skipped.find((s) => s.path === rel)?.reason

    it('a 1.2 MB package-lock.json, data.json, logo.png and an uncited values.yaml are large_unread', async () => {
        for (const rel of ['package-lock.json', 'data.json', 'logo.png', 'values.yaml']) await put(rel, BIG)
        const sheet = await scanRepo(root)
        for (const rel of ['package-lock.json', 'data.json', 'logo.png', 'values.yaml']) expect(reasonOf(sheet, rel)).toBe('large_unread')
    })

    it('a 1.2 MB docker-compose.yml is too_large', async () => {
        await put('docker-compose.yml', BIG)
        expect(reasonOf(await scanRepo(root), 'docker-compose.yml')).toBe('too_large')
    })

    it('a 1.2 MB YAML file the lockfile cites is too_large', async () => {
        await put('values.yaml', BIG)
        const sheet = await scanRepo(root, { citedPaths: new Set(['values.yaml']) })
        expect(reasonOf(sheet, 'values.yaml')).toBe('too_large')
    })

    it('no oversized file is opened', async () => {
        for (const rel of ['package-lock.json', 'docker-compose.yml']) await put(rel, BIG)
        await put('docker-compose.small.yml', 'services: {}\n')
        opened.paths.length = 0
        const sheet = await scanRepo(root)
        expect(reasonOf(sheet, 'package-lock.json')).toBe('large_unread')
        expect(reasonOf(sheet, 'docker-compose.yml')).toBe('too_large')
        const names = opened.paths.map((p) => path.basename(p))
        expect(names).not.toContain('package-lock.json')
        expect(names).not.toContain('docker-compose.yml')
        expect(names).toContain('docker-compose.small.yml')
    })

})

describe('walkRepo', () => {
    it('test_walk_stops_at_cap_and_says_so', async () => {
        await mkdir(path.join(root, 'd'))
        for (let start = 0; start < MAX_SCAN_FILES + 5; start += 500) {
            await Promise.all(
                Array.from({ length: Math.min(500, MAX_SCAN_FILES + 5 - start) }, (_, i) =>
                    writeFile(path.join(root, 'd', `f${start + i}.txt`), ''),
                ),
            )
        }
        const result = await walkRepo(root)
        expect(result.files).toHaveLength(MAX_SCAN_FILES)
        expect(result.truncated).toBe(true)
        expect(result.skipped.filter((s) => s.reason === 'file_cap')).toHaveLength(5)
        expect(result.cause).toBe('file_cap')
    }, 120_000)

    it('test_walk_deadline_returns_truncated', async () => {
        await put('a/one.txt')
        await put('b/two.txt')
        let tick = 0
        const result = await walkRepo(root, { now: () => (tick++ === 0 ? 0 : SCAN_DEADLINE_MS + 1) })
        expect(result.truncated).toBe(true)
        expect(result.skipped.some((s) => s.reason === 'deadline')).toBe(true)
    })

    it('test_cut_walk_names_its_cause', async () => {
        await put('a.txt')
        const cut = await walkRepo(root, { now: (() => { let n = 0; return () => (n++ === 0 ? 0 : SCAN_DEADLINE_MS + 1) })() })
        expect(cut.cause).toBe('deadline')
        expect(cut.skipped.some((s) => s.reason === 'file_cap')).toBe(false)
        const whole = await walkRepo(root)
        expect(whole.cause).toBeNull()
        expect(whole.truncated).toBe(false)
    })

    it('never opens a .tfvars or Terraform state file', async () => {
        await put('prod.tfvars', 'password = "x"')
        await put('prod.auto.tfvars.json', '{"password":"x"}')
        await put('terraform.tfstate', '{}')
        await put('terraform.tfstate.backup', '{}')
        await put('main.tf', 'x')
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toEqual(['main.tf'])
        expect(result.skipped.filter((s) => s.reason === 'secret_file')).toHaveLength(4)
        expect(await readRepoFile(root, 'prod.tfvars')).toBeNull()
        expect(await readRepoFile(root, 'prod.auto.tfvars.json')).toBeNull()
        expect(await readRepoFile(root, 'terraform.tfstate')).toBeNull()
    })

    it('test_never_opens_secret_files_or_symlinks', async () => {
        await put('.env', 'SECRET=1')
        await put('server.pem', 'key')
        await put('ok.txt', 'fine')
        await symlink(path.join(root, 'ok.txt'), path.join(root, 'link.txt'))
        await symlink(base, path.join(root, 'linkdir'))
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toEqual(['ok.txt'])
        expect(result.skipped.filter((s) => s.reason === 'secret_file')).toHaveLength(2)
        expect(JSON.stringify(result.skipped)).not.toContain('.env')
        expect(JSON.stringify(result.skipped)).not.toContain('server.pem')
        expect(result.skipped.filter((s) => s.reason === 'symlink').map((s) => s.path)).toEqual(['link.txt', 'linkdir'])
        expect(await readRepoFile(root, '.env')).toBeNull()
        expect(await readRepoFile(root, 'link.txt')).toBeNull()
        expect(await readRepoFile(root, 'linkdir/../ok.txt')).toBe('fine')
        expect(await readRepoFile(root, '../outside.txt')).toBeNull()
    })

    it('test_crlf_and_spaces_keep_line_numbers', async () => {
        await put('my dir/my file.txt', 'one\r\ntwo\r\nthree\r\n')
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toEqual(['my dir/my file.txt'])
        const text = await readRepoFile(root, 'my dir/my file.txt')
        expect(text).toBe('one\r\ntwo\r\nthree\r\n')
        expect(text!.split('\n').findIndex((l) => l.startsWith('three')) + 1).toBe(3)
    })

    it('patterns in an import-ignore behind a linked .skeletiq folder are not applied', async () => {
        await put('elsewhere/import-ignore', 'samples/\n')
        await put('samples/a.txt')
        await symlink(path.join(root, 'elsewhere'), path.join(root, '.skeletiq'))
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toContain('samples/a.txt')
        expect(result.skipped).toContainEqual({ path: '.skeletiq', reason: 'symlink' })
    })

    it('readRepoFile still refuses a link in a parent folder', async () => {
        await put('real/file.txt', 'hello')
        await symlink(path.join(root, 'real'), path.join(root, 'linkdir'))
        expect(await readRepoFile(root, 'linkdir/file.txt')).toBeNull()
        expect(await readRepoFile(root, 'real/file.txt')).toBe('hello')
    })

    it('honours .gitignore, nested .gitignore and .skeletiq/import-ignore', async () => {
        await put('.gitignore', 'ignored.txt\nlogs/\n')
        await put('ignored.txt')
        await put('logs/a.log')
        await put('sub/.gitignore', 'local.txt\n')
        await put('sub/local.txt')
        await put('local.txt')
        await put('sub/keep.txt')
        await put('.skeletiq/import-ignore', 'samples/\n')
        await put('samples/f.txt')
        const paths = (await walkRepo(root)).files.map((f) => f.path)
        expect(paths).toContain('local.txt')
        expect(paths).toContain('sub/keep.txt')
        expect(paths).not.toContain('ignored.txt')
        expect(paths).not.toContain('logs/a.log')
        expect(paths).not.toContain('sub/local.txt')
        expect(paths).not.toContain('samples/f.txt')
    })

    it('a compose file under tests/fixtures is not read', async () => {
        await put('tests/fixtures/docker-compose.yml', 'services: {}\n')
        await put('app/docker-compose.yml', 'services: {}\n')
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toEqual(['app/docker-compose.yml'])
        expect(result.skipped.filter((s) => s.reason === 'test_fixture')).toEqual([{ path: 'tests/fixtures', reason: 'test_fixture' }])
        expect((await walkRepo(path.join(root, 'tests/fixtures'))).files.map((f) => f.path)).toEqual(['docker-compose.yml'])
    })

    it('a ! line brings a fixtures folder back', async () => {
        await put('.skeletiq/import-ignore', '!tests/fixtures\n')
        await put('tests/fixtures/docker-compose.yml', 'services: {}\n')
        await put('other/testdata/docker-compose.yml', 'services: {}\n')
        await put('.gitignore', '!other/testdata\n')
        const result = await walkRepo(root)
        const paths = result.files.map((f) => f.path)
        expect(paths).toContain('tests/fixtures/docker-compose.yml')
        expect(paths).not.toContain('other/testdata/docker-compose.yml')
        expect(result.skipped.map((s) => s.path)).toEqual(['other/testdata'])
    })

    it('the preview says how to include a left-out fixture folder', async () => {
        await put('tests/fixtures/docker-compose.yml', 'services: {}\n')
        const preview = renderPreview(await scanRepo(root))
        expect(preview).toContain(
            'Test fixture folders were left out (tests/fixtures). To include one, add a line starting with ! for it in .skeletiq/import-ignore.',
        )
    })

    it('the preview has no fixture line when none was left out', async () => {
        await put('app/docker-compose.yml', 'services: {}\n')
        expect(renderPreview(await scanRepo(root))).not.toContain('Test fixture folders were left out')
    })

    it('test_fixture is not a read error', async () => {
        await put('tests/fixtures/docker-compose.yml', 'services: {}\n')
        await put('app/docker-compose.yml', 'services: {}\n')
        const sheet = await scanRepo(root)
        expect(sheet.skipped_counts['test_fixture']).toBe(1)
        const result = scanForDrift(sheet, { components: [], connections: [] } as never)
        expect(result.scan_withheld).toBeNull()
    })

    it('reads an env template but not .env, and skips always-skipped dirs', async () => {
        await put('.env.example', 'A=')
        await put('.env.local', 'A=1')
        await put('node_modules/x/index.js')
        expect(isEnvTemplate('.env.example')).toBe(true)
        expect(isEnvTemplate('.env')).toBe(false)
        expect(await readRepoFile(root, '.env.example')).toBe('A=')
        expect(await readRepoFile(root, '.env.local')).toBeNull()
        expect((await walkRepo(root)).files.map((f) => f.path)).toEqual(['.env.example'])
    })

    it('.env.example.complete is a template', async () => {
        await put('.env.example.complete', 'A=')
        expect(isEnvTemplate('.env.example.complete')).toBe(true)
        expect(isEnvTemplate('.env.SAMPLE.Full')).toBe(true)
        expect(await readRepoFile(root, '.env.example.complete')).toBe('A=')
    })

    it('.env.example.local is never opened', async () => {
        await put('.env.example.local', 'A=1')
        expect(isEnvTemplate('.env.example.local')).toBe(false)
        expect(await readRepoFile(root, '.env.example.local')).toBeNull()
    })

    it('server.pem.example.full is not a template', async () => {
        await put('server.pem.example.full', 'KEY')
        expect(isEnvTemplate('server.pem.example.full')).toBe(false)
    })

    it('reads a compose file under a build folder and leaves a gitignored build folder out', async () => {
        await put('build/docker/docker-compose.yml', 'services: {}\n')
        await put('web/.gitignore', 'build/\n')
        await put('web/build/docker-compose.yml', 'services: {}\n')
        const paths = (await walkRepo(root)).files.map((f) => f.path)
        expect(paths).toContain('build/docker/docker-compose.yml')
        expect(paths).not.toContain('web/build/docker-compose.yml')
    })

    it('refuses a scope_path outside the root and walks one inside', async () => {
        await put('a/x.txt')
        await put('b/y.txt')
        await expect(walkRepo(root, { scopePath: '../' })).rejects.toThrow('outside')
        expect((await walkRepo(root, { scopePath: 'a' })).files.map((f) => f.path)).toEqual(['a/x.txt'])
    })

    it('returns a stable, sorted order; an empty repo is not truncated', async () => {
        expect(await walkRepo(root)).toMatchObject({ files: [], truncated: false })
        for (const name of ['z.txt', 'b/c.txt', 'a.txt', 'b/a.txt']) await put(name)
        const first = (await walkRepo(root)).files.map((f) => f.path)
        expect(first).toEqual(['a.txt', 'b/a.txt', 'b/c.txt', 'z.txt'])
        expect((await walkRepo(root)).files.map((f) => f.path)).toEqual(first)
    })

    it('lists a directory deeper than the depth limit as too_deep', async () => {
        const deep = Array.from({ length: 13 }, (_, i) => `d${i}`)
        await put(`${deep.join('/')}/leaf.txt`)
        const result = await walkRepo(root)
        expect(result.files).toEqual([])
        expect(result.skipped).toEqual([{ path: deep.join('/'), reason: 'too_deep' }])
    })

    it('skips an unreadable directory with its error code', async () => {
        await put('locked/a.txt')
        await put('ok.txt')
        await chmod(path.join(root, 'locked'), 0o000)
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toEqual(['ok.txt'])
        expect(result.skipped).toContainEqual({ path: 'locked', reason: 'unreadable', code: 'EACCES' })
    })

    it('does not walk a directory whose .gitignore cannot be read', async () => {
        await put('sub/.gitignore', 'secret.txt\n')
        await put('sub/secret.txt')
        await put('sub/other.txt')
        await put('ok.txt')
        await chmod(path.join(root, 'sub/.gitignore'), 0o000)
        const result = await walkRepo(root)
        expect(result.files.map((f) => f.path)).toEqual(['ok.txt'])
        expect(result.skipped).toContainEqual({ path: 'sub', reason: 'unreadable', code: 'EACCES' })
    })

    it('fails on a missing root', async () => {
        await expect(walkRepo(path.join(base, 'nope'))).rejects.toThrow('repository not found')
    })
})

const SHA = 'a'.repeat(40)

describe('git metadata', () => {
    it('test_commit_read_without_git_process', async () => {
        await put('.git/HEAD', 'ref: refs/heads/main\n')
        await put('.git/refs/heads/main', `${SHA}\n`)
        expect(await readHead(root)).toEqual({ commit: SHA, branch: 'main' })

        await rm(path.join(root, '.git/refs'), { recursive: true })
        await put('.git/packed-refs', `# pack-refs\n${'b'.repeat(40)} refs/heads/main\n`)
        expect(await readHead(root)).toEqual({ commit: 'b'.repeat(40), branch: 'main' })

        await put('.git/HEAD', `${SHA}\n`)
        expect(await readHead(root)).toEqual({ commit: SHA, branch: null })

        expect(await readHead(path.join(base, 'nowhere'))).toEqual({ commit: null, branch: null })
    })

    it('follows a gitdir pointer', async () => {
        const real = path.join(base, 'gitdata')
        await mkdir(real)
        await writeFile(path.join(real, 'HEAD'), 'ref: refs/heads/dev\n')
        await mkdir(path.join(real, 'refs/heads'), { recursive: true })
        await writeFile(path.join(real, 'refs/heads/dev'), `${SHA}\n`)
        await put('.git', `gitdir: ${real}\n`)
        expect(await readHead(root)).toEqual({ commit: SHA, branch: 'dev' })
    })

    it('ignores a .git that is a symlink', async () => {
        const real = path.join(base, 'gitdata')
        await mkdir(path.join(real, 'refs/heads'), { recursive: true })
        await writeFile(path.join(real, 'HEAD'), 'ref: refs/heads/dev\n')
        await writeFile(path.join(real, 'refs/heads/dev'), `${SHA}\n`)
        await symlink(real, path.join(root, '.git'))
        expect(await readHead(root)).toEqual({ commit: null, branch: null })
    })

    it('a symlinked HEAD gives no commit and no branch', async () => {
        await put('real-head', 'ref: refs/heads/main\n')
        await put('.git/refs/heads/main', `${SHA}\n`)
        await symlink(path.join(root, 'real-head'), path.join(root, '.git/HEAD'))
        expect(await readHead(root)).toEqual({ commit: null, branch: null })
    })

    it('a packed-refs file over 1 MB is still read', async () => {
        await put('.git/HEAD', 'ref: refs/heads/main\n')
        const pad = `# ${'p'.repeat(1_000_100)}\n`
        await put('.git/packed-refs', `${pad}${'c'.repeat(40)} refs/heads/main\n`)
        expect(await readHead(root)).toEqual({ commit: 'c'.repeat(40), branch: 'main' })
    })

    it('a linked loose ref gives no commit even when packed-refs holds an older one', async () => {
        await put('.git/HEAD', 'ref: refs/heads/main\n')
        await put('.git/packed-refs', `${'b'.repeat(40)} refs/heads/main\n`)
        await put('real-ref', `${SHA}\n`)
        await mkdir(path.join(root, '.git/refs/heads'), { recursive: true })
        await symlink(path.join(root, 'real-ref'), path.join(root, '.git/refs/heads/main'))
        expect(await readHead(root)).toEqual({ commit: null, branch: 'main' })
    })

    it('a linked .git/refs folder gives no commit', async () => {
        await put('.git/HEAD', 'ref: refs/heads/main\n')
        await put('.git/packed-refs', `${'b'.repeat(40)} refs/heads/main\n`)
        await put('realrefs/heads/main', `${SHA}\n`)
        await symlink(path.join(root, 'realrefs'), path.join(root, '.git/refs'))
        expect(await readHead(root)).toEqual({ commit: null, branch: 'main' })
    })

    it('test_strips_credentials_from_remote_url', async () => {
        await put('.git/HEAD', 'ref: refs/heads/main\n')
        await put('.git/config', '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://user:pa55@GitHub.com/Acme/My Repo.git\n')
        const ref = await readRepoRef(root, 'svc')
        expect(ref.key).toBe('github.com/acme/my-repo')
        expect(ref.key_source).toBe('remote')
        expect(ref.name).toBe('My Repo')
        expect(ref.scope_path).toBe('svc')
        expect(JSON.stringify(ref)).not.toContain('pa55')
        expect(ref.key).toMatch(/^[A-Za-z0-9._/-]{1,255}$/)

        await put('.git/config', '[remote "origin"]\n\turl = git@gitlab.com:team/app.git\n')
        expect((await readRepoRef(root)).key).toBe('gitlab.com/team/app')
        await put('.git/config', '[remote "origin"]\n\turl = ssh://git@host.io:2222/o/r.git\n')
        expect((await readRepoRef(root)).key).toBe('host.io/o/r')
    })

    it('falls back to the folder name', async () => {
        const ref = await readRepoRef(root)
        expect(ref).toMatchObject({ key: 'repo', key_source: 'folder', name: 'repo', commit: null, scope_path: null })
    })
})

describe('byte-order mark', () => {
    it('readRepoFile drops a leading byte-order mark', async () => {
        await writeFile(path.join(root, 'a.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]))
        expect(await readRepoFile(root, 'a.json')).toBe('{"a":1}')
    })

    it('an ignore file that starts with a byte-order mark still applies its first pattern', async () => {
        await mkdir(path.join(root, '.skeletiq'))
        await mkdir(path.join(root, 'vendored'))
        await writeFile(path.join(root, '.skeletiq', 'import-ignore'), '\uFEFFvendored/\n')
        await writeFile(path.join(root, 'vendored', 'x.txt'), 'x')
        await writeFile(path.join(root, 'kept.txt'), 'x')
        const result = await walkRepo(root)
        expect(result.files.some((f) => f.path.startsWith('vendored/'))).toBe(false)
        expect(result.files.map((f) => f.path)).toContain('kept.txt')
    })
})
