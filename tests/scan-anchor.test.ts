import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkAnchor, checkCitation, checkReadable, readLines } from '../src/scan/anchor.js'
import { MAX_SCAN_FILE_BYTES } from '../src/scan/limits.js'

let base: string
let root: string
beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'scan-anchor-'))
    root = path.join(base, 'repo')
    await mkdir(root)
})
afterEach(async () => {
    await rm(base, { recursive: true, force: true })
})

async function put(rel: string, content: string): Promise<void> {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
}

describe('checkCitation', () => {
    it('test_anchor_needs_name_in_cited_lines', async () => {
        await put('a.ts', 'one\nconst client = new Redis()\nthree\n')
        const ok = await checkCitation(root, { path: 'a.ts', start_line: 2, end_line: 2 }, 'redis')
        expect(ok.status).toBe('verified')
        const part = await checkCitation(root, { path: 'a.ts', start_line: 2, end_line: 2 }, 'red')
        expect(part.status).toBe('failed')
    })

    it('fails when the name is only in a neighbouring line', async () => {
        await put('a.ts', 'redis\nother\nmore\n')
        const result = await checkCitation(root, { path: 'a.ts', start_line: 2, end_line: 3 }, 'redis')
        expect(result.status).toBe('failed')
        expect(result.reason).toBe('name not found in the cited lines')
    })

    it('fails a path outside the repository', async () => {
        await put('../outside.ts', 'redis\n')
        const result = await checkCitation(root, { path: '../outside.ts', start_line: 1, end_line: 1 }, 'redis')
        expect(result).toMatchObject({ status: 'failed', reason: 'outside the repository' })
    })

    it('refuses a 201-line range as too wide', async () => {
        await put('big.ts', Array.from({ length: 300 }, () => 'redis').join('\n'))
        const wide = await checkCitation(root, { path: 'big.ts', start_line: 1, end_line: 201 }, 'redis')
        expect(wide.status).toBe('failed')
        expect(wide.reason).toContain('too wide')
        const edge = await checkCitation(root, { path: 'big.ts', start_line: 1, end_line: 200 }, 'redis')
        expect(edge.status).toBe('verified')
    })

    it('fails a missing file and a secret-named file', async () => {
        await put('.env', 'redis=1\n')
        expect((await checkCitation(root, { path: 'nope.ts', start_line: 1, end_line: 1 }, 'x')).reason).toBe('file not found')
        const secret = await checkCitation(root, { path: '.env', start_line: 1, end_line: 1 }, 'redis')
        expect(secret.status).toBe('failed')
        expect(secret.reason).toBe('file is secret-named, a link, or not readable text')
    })

    it('fails a file over the size limit', async () => {
        await put('huge.ts', 'a'.repeat(MAX_SCAN_FILE_BYTES + 1))
        const result = await checkCitation(root, { path: 'huge.ts', start_line: 1, end_line: 1 }, 'a')
        expect(result.status).toBe('failed')
        expect(result.reason).toBe(`file too large (over ${MAX_SCAN_FILE_BYTES} bytes)`)
    })

    it('checks a citation against the token the scan matched, not the name', async () => {
        await put('.env.example', 'ANTHROPIC_API_KEY=\nOTHER=1\n')
        const ref = { path: '.env.example', start_line: 1, end_line: 1 }
        expect((await checkCitation(root, ref, 'Anthropic')).status).toBe('failed')
        const matched = await checkCitation(root, { ...ref, match: { token: 'ANTHROPIC_API_KEY', in: 'lines' } }, 'Anthropic')
        expect(matched.status).toBe('verified')
        const elsewhere = await checkCitation(root, { ...ref, start_line: 2, end_line: 2, match: { token: 'ANTHROPIC_API_KEY', in: 'lines' } }, 'other')
        expect(elsewhere).toMatchObject({ status: 'failed', reason: 'token not found in the cited lines' })
    })

    it('checks a folder token against the cited path and still reads the lines', async () => {
        await put('apps/catalog-app/Dockerfile', 'FROM node:20\n')
        const ref = { path: 'apps/catalog-app/Dockerfile', start_line: 1, end_line: 1 }
        expect((await checkCitation(root, { ...ref, match: { token: 'Catalog-App', in: 'path' } }, 'x')).status).toBe('verified')
        const other = await checkCitation(root, { ...ref, match: { token: 'orders', in: 'path' } }, 'x')
        expect(other).toMatchObject({ status: 'failed', reason: 'folder not in the cited path' })
        const fileName = await checkCitation(root, { ...ref, match: { token: 'Dockerfile', in: 'path' } }, 'x')
        expect(fileName.status).toBe('failed')
        const past = await checkCitation(root, { ...ref, start_line: 5, end_line: 5, match: { token: 'catalog-app', in: 'path' } }, 'x')
        expect(past).toMatchObject({ status: 'failed', reason: 'cited lines are past the end of the file' })
    })
})

describe('checkReadable', () => {
    it('verifies a line it can read, whatever the line holds', async () => {
        await put('a.ts', 'one\ntwo\n')
        expect(await checkReadable(root, { path: 'a.ts', start_line: 2, end_line: 2 })).toEqual({
            path: 'a.ts',
            start_line: 2,
            end_line: 2,
            status: 'verified',
        })
    })

    it('fails with the reason for a missing file, a secret-named file and lines that cannot be read', async () => {
        await put('a.ts', 'one\ntwo\n')
        await put('.env', 'redis=1\n')
        const reason = async (path: string, start_line = 1, end_line = 1) => {
            const result = await checkReadable(root, { path, start_line, end_line })
            expect(result.status).toBe('failed')
            return result.reason
        }
        expect(await reason('nope.ts')).toBe('file not found')
        expect(await reason('.env')).toBe('file is secret-named, a link, or not readable text')
        expect(await reason('../outside.ts')).toBe('outside the repository')
        expect(await reason('a.ts', 2, 9)).toBe('cited lines are past the end of the file')
        expect(await reason('a.ts', 2, 1)).toBe('line range is not valid (1-based, start at or before end)')
    })
})

describe('readLines', () => {
    it('reads a 1-based inclusive span and normalises line endings', async () => {
        await put('a.txt', 'a\r\nb\r\nc\r\n')
        expect(await readLines(root, { path: 'a.txt', start_line: 2, end_line: 3 })).toBe('b\nc')
        expect(await readLines(root, { path: 'a.txt', start_line: 3, end_line: 4 })).toBeNull()
    })
})

describe('checkAnchor', () => {
    it('is anchored only when both ends hold their names', async () => {
        await put('a.ts', 'api calls db\n')
        await put('b.ts', 'db server\n')
        const both = await checkAnchor(root, {
            sourceRefs: [{ path: 'a.ts', start_line: 1, end_line: 1 }],
            sourceName: 'api',
            targetRefs: [{ path: 'b.ts', start_line: 1, end_line: 1 }],
            targetName: 'db',
        })
        expect(both.state).toBe('anchored')
        const one = await checkAnchor(root, {
            sourceRefs: [{ path: 'a.ts', start_line: 1, end_line: 1 }],
            sourceName: 'api',
            targetRefs: [{ path: 'b.ts', start_line: 1, end_line: 1 }],
            targetName: 'cache',
        })
        expect(one.state).toBe('proposed')
        expect(one.evidence).toHaveLength(2)
    })

    it('says which side holds its name', async () => {
        await put('a.ts', 'api calls db\n')
        const refs = [{ path: 'a.ts', start_line: 1, end_line: 1 }]
        const sides = async (sourceName: string, targetName: string) => {
            const { sourceHolds, targetHolds } = await checkAnchor(root, { sourceRefs: refs, sourceName, targetRefs: refs, targetName })
            return [sourceHolds, targetHolds]
        }
        expect(await sides('api', 'db')).toEqual([true, true])
        expect(await sides('api', 'cache')).toEqual([true, false])
        expect(await sides('web', 'db')).toEqual([false, true])
        expect(await sides('web', 'cache')).toEqual([false, false])
    })
})
