/**
 * `skeletiq-mcp install-skill`: copies the packaged import skill into the current folder's
 * `.claude/skills/skeletiq-import/`. It needs no token, makes no network call, and changes
 * nothing else.
 */

import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_FOLDERS = ['.claude', 'skills', 'skeletiq-import']
const SKILL_FILE = 'SKILL.md'
const TARGET_LABEL = '.claude/skills/skeletiq-import/SKILL.md'

/** The lstat of a path, or null when nothing is there. */
async function look(target: string) {
    try {
        return await lstat(target)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
    }
}

export async function installSkill(
    cwd: string,
    opts: { force: boolean; out: (line: string) => void },
): Promise<number> {
    const packaged = fileURLToPath(new URL(`../skills/skeletiq-import/${SKILL_FILE}`, import.meta.url))
    let content: Buffer
    try {
        content = await readFile(packaged)
    } catch {
        opts.out('This install has no skill file; reinstall the package.')
        return 1
    }

    let current = cwd
    try {
        for (const folder of SKILL_FOLDERS) {
            current = path.join(current, folder)
            const seen = await look(current)
            if (seen?.isSymbolicLink()) {
                opts.out(`Not written: ${current} is a symbolic link. Replace it with a plain folder, then run this again.`)
                return 1
            }
            if (seen && !seen.isDirectory()) {
                opts.out(`Not written: ${current} is not a folder. Move it out of the way or replace it with a plain folder, then run this again.`)
                return 1
            }
            if (!seen) await mkdir(current)
        }

        const target = path.join(current, SKILL_FILE)
        const existing = await look(target)
        if (existing?.isSymbolicLink()) {
            opts.out(`Not written: ${target} is a symbolic link. Replace it with a plain file, or delete it, then run this again.`)
            return 1
        }
        if (existing) {
            if (!existing.isFile()) {
                opts.out(`Not written: ${target} is not a regular file. Move it out of the way, then run this again.`)
                return 1
            }
            const same = (await readFile(target)).equals(content)
            if (same) {
                opts.out(`${TARGET_LABEL} is already up to date. Nothing was changed.`)
                return 0
            }
            if (!opts.force) {
                opts.out(`${target} already exists and differs. Pass --force to replace it.`)
                return 1
            }
        }
        await writeFile(target, content)
        opts.out(`Wrote ${TARGET_LABEL} (${content.length} bytes). Nothing else was changed.`)
        return 0
    } catch (error) {
        opts.out(`Could not write ${TARGET_LABEL}: ${(error as Error).message}. Check that the folder is writable, then run this again.`)
        return 1
    }
}
