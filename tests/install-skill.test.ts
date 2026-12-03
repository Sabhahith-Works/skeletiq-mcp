import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installSkill } from '../src/install-skill.js'

const packaged = fileURLToPath(new URL('../skills/skeletiq-import/SKILL.md', import.meta.url))
const rel = path.join('.claude', 'skills', 'skeletiq-import', 'SKILL.md')

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'install-skill-'))
})
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

async function run(force = false) {
    const lines: string[] = []
    const code = await installSkill(root, { force, out: (line) => lines.push(line) })
    return { code, lines }
}

describe('install-skill', () => {
    it('writes the skill into an empty folder and prints the path', async () => {
        const { code, lines } = await run()
        const size = (await readFile(packaged)).length
        expect(code).toBe(0)
        expect(lines).toEqual([
            `Wrote .claude/skills/skeletiq-import/SKILL.md (${size} bytes). Nothing else was changed.`,
        ])
    })

    it('a second run with the same contents exits 0 and writes nothing', async () => {
        await run()
        const target = path.join(root, rel)
        const old = new Date('2020-01-01T00:00:00Z')
        await utimes(target, old, old)
        const { code, lines } = await run()
        expect(code).toBe(0)
        expect(lines).toEqual(['.claude/skills/skeletiq-import/SKILL.md is already up to date. Nothing was changed.'])
        expect((await stat(target)).mtimeMs).toBe(old.getTime())
    })

    it.skipIf(process.getuid?.() === 0)('a read-only folder prints the system error and exits 1', async () => {
        await chmod(root, 0o555)
        try {
            const { code, lines } = await run()
            expect(code).toBe(1)
            expect(lines[0]).toContain('EACCES')
            expect(lines[0]).toContain(root)
            await expect(stat(path.join(root, '.claude'))).rejects.toThrow()
        } finally {
            await chmod(root, 0o755)
        }
    })

    it('an edited skill is kept unless --force', async () => {
        await run()
        const target = path.join(root, rel)
        await writeFile(target, 'my edits')
        const kept = await run()
        expect(kept.code).toBe(1)
        expect(kept.lines[0]).toContain('already exists and differs. Pass --force to replace it.')
        expect(await readFile(target, 'utf8')).toBe('my edits')
        const forced = await run(true)
        expect(forced.code).toBe(0)
        expect((await readFile(target)).equals(await readFile(packaged))).toBe(true)
    })

    it('a symlinked .claude folder is refused', async () => {
        const elsewhere = await mkdtemp(path.join(tmpdir(), 'install-skill-elsewhere-'))
        try {
            await symlink(elsewhere, path.join(root, '.claude'))
            const { code, lines } = await run()
            expect(code).toBe(1)
            expect(lines[0]).toContain('symbolic link')
            await expect(readFile(path.join(elsewhere, 'skills', 'skeletiq-import', 'SKILL.md'))).rejects.toThrow()
        } finally {
            await rm(elsewhere, { recursive: true, force: true })
        }
    })

    it('a symlinked SKILL.md is refused', async () => {
        const dir = path.join(root, '.claude', 'skills', 'skeletiq-import')
        await mkdir(dir, { recursive: true })
        await symlink(path.join(root, 'other.md'), path.join(dir, 'SKILL.md'))
        const { code, lines } = await run()
        expect(code).toBe(1)
        expect(lines[0]).toContain('symbolic link')
    })

    it('the written file equals the packaged file byte for byte', async () => {
        await run()
        const written = await readFile(path.join(root, rel))
        expect(written.equals(await readFile(packaged))).toBe(true)
    })
})
