import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const failure = vi.hoisted(() => ({ rename: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    return {
        ...actual,
        rename: async (...args: Parameters<typeof actual.rename>) => {
            if (failure.rename) throw Object.assign(new Error('boom'), { code: 'EXDEV' })
            return actual.rename(...args)
        },
    }
})

import { MAX_SCAN_FILE_BYTES } from '../src/scan/limits.js'
import { citedPaths, hashLines, LOCKFILE_PATH, readLockfile, staleEntries, writeLockfile, type Lockfile } from '../src/scan/lockfile.js'

let root: string
beforeEach(async () => {
    failure.rename = false
    root = await mkdtemp(path.join(tmpdir(), 'scan-lock-'))
})
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

function lock(overrides: Partial<Lockfile> = {}): Lockfile {
    return { version: 1, commit: 'abc', last_proposal_id: null, project_id: null, entries: {}, resolutions: {}, ...overrides }
}

describe('lockfile', () => {
    it('returns null without a problem when the file is missing', async () => {
        expect(await readLockfile(root)).toEqual({ lock: null, problem: null })
    })

    it('a symlinked lockfile is not read and is named in the result', async () => {
        const elsewhere = path.join(root, 'elsewhere')
        await writeLockfile(elsewhere, lock({ last_proposal_id: 'linked-id' }))
        await mkdir(path.join(root, '.skeletiq'))
        await symlink(path.join(elsewhere, LOCKFILE_PATH), path.join(root, LOCKFILE_PATH))
        expect(await readLockfile(root)).toEqual({
            lock: null,
            problem: 'The lockfile .skeletiq/scan.lock.json is a symbolic link, so it was not read.',
        })
    })

    it('a symlinked .skeletiq folder is not read', async () => {
        const elsewhere = path.join(root, 'elsewhere')
        await writeLockfile(elsewhere, lock({ last_proposal_id: 'linked-id' }))
        await symlink(path.join(elsewhere, '.skeletiq'), path.join(root, '.skeletiq'))
        expect(await readLockfile(root)).toEqual({
            lock: null,
            problem: 'The lockfile folder .skeletiq is a symbolic link, so it was not read.',
        })
    })

    it('a lockfile over the size limit is not read and the problem says why', async () => {
        await mkdir(path.join(root, '.skeletiq'))
        await writeFile(path.join(root, LOCKFILE_PATH), 'x'.repeat(MAX_SCAN_FILE_BYTES + 1))
        expect(await readLockfile(root)).toEqual({
            lock: null,
            problem: `${LOCKFILE_PATH} could not be read (it must be a readable, regular file of at most 1,000,000 bytes); it will be replaced on the next send`,
        })
    })

    it('a lockfile that starts with a byte-order mark is read', async () => {
        await mkdir(path.join(root, '.skeletiq'))
        await writeFile(path.join(root, LOCKFILE_PATH), '\uFEFF' + JSON.stringify(lock({ last_proposal_id: 'bom-id' })))
        const read = await readLockfile(root)
        expect(read.problem).toBeNull()
        expect(read.lock?.last_proposal_id).toBe('bom-id')
    })

    it('writes the hidden folder and reads the file back', async () => {
        await writeLockfile(root, lock({ last_proposal_id: 'p1' }))
        const read = await readLockfile(root)
        expect(read.problem).toBeNull()
        expect(read.lock?.last_proposal_id).toBe('p1')
    })

    it('test_lockfile_write_is_atomic', async () => {
        await writeLockfile(root, lock({ last_proposal_id: 'old' }))
        failure.rename = true
        await expect(writeLockfile(root, lock({ last_proposal_id: 'new' }))).rejects.toThrow(/\(EXDEV\); check that the repo folder is writable and that \.skeletiq is a plain folder, then send again/)
        failure.rename = false
        expect((await readLockfile(root)).lock?.last_proposal_id).toBe('old')
        expect(await readdir(path.join(root, '.skeletiq'))).toEqual(['scan.lock.json'])
    })

    it('test_corrupt_lockfile_is_reported_and_rebuilt', async () => {
        await mkdir(path.join(root, '.skeletiq'))
        await writeFile(path.join(root, LOCKFILE_PATH), '{not json')
        const read = await readLockfile(root)
        expect(read.lock).toBeNull()
        expect(read.problem).toContain('not valid JSON')
        await writeLockfile(root, lock())
        expect((await readLockfile(root)).problem).toBeNull()
    })

    it('treats a newer version like a corrupt one and leaves it untouched', async () => {
        await mkdir(path.join(root, '.skeletiq'))
        const text = JSON.stringify({ version: 2 })
        await writeFile(path.join(root, LOCKFILE_PATH), text)
        const read = await readLockfile(root)
        expect(read.lock).toBeNull()
        expect(read.problem).toContain('version 2')
        expect(await readFile(path.join(root, LOCKFILE_PATH), 'utf8')).toBe(text)
    })

    it('shows an edited cited line as stale and never holds a quote', async () => {
        await writeFile(path.join(root, 'a.ts'), 'secret-looking quote\nsecond\n')
        const sha256 = hashLines('secret-looking quote')
        const saved = lock({ entries: { u1: [{ path: 'a.ts', start_line: 1, end_line: 1, sha256 }] } })
        await writeLockfile(root, saved)
        expect(await staleEntries(root, saved)).toEqual([])
        expect(await readFile(path.join(root, LOCKFILE_PATH), 'utf8')).not.toContain('quote')
        await writeFile(path.join(root, 'a.ts'), 'changed\nsecond\n')
        expect(await staleEntries(root, saved)).toEqual(['u1'])
    })
})

describe('citedPaths', () => {
    it('lists the path of every entry, and is empty for no lockfile', () => {
        const entry = (file: string) => ({ path: file, start_line: 1, end_line: 2, sha256: 'a' })
        expect(citedPaths(lock({ entries: { u1: [entry('a.yaml'), entry('b.yaml')], u2: [entry('a.yaml')] } }))).toEqual(
            new Set(['a.yaml', 'b.yaml']),
        )
        expect(citedPaths(null).size).toBe(0)
    })
})
