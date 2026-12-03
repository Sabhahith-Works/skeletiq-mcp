/**
 * The shipped import skill, checked against the server it describes.
 *
 * The skill is a document, so nothing else ties the tool names it uses to the tools the server
 * registers. These read the file and the live tool list.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { baseRoutes, fakeApi, startHarness, type Harness } from './harness.js'

const skill = readFileSync(
    fileURLToPath(new URL('../skills/skeletiq-import/SKILL.md', import.meta.url)),
    'utf8',
)

let harness: Harness | undefined
afterEach(async () => {
    await harness?.close()
    harness = undefined
})

function frontmatter(text: string): Record<string, string> {
    const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
    if (!match) throw new Error('no frontmatter')
    const fields: Record<string, string> = {}
    for (const line of match[1]!.split('\n')) {
        const at = line.indexOf(':')
        fields[line.slice(0, at).trim()] = line.slice(at + 1).trim()
    }
    return fields
}

describe('the import skill', () => {
    it('has frontmatter that names it and says when to use it', () => {
        const fields = frontmatter(skill)
        expect(fields.name).toBe('skeletiq-import')
        expect(fields.description!.length).toBeGreaterThan(20)
    })

    it('says test fixture folders are left out and how to include one', () => {
        expect(skill).toContain('The scan leaves out test fixture folders')
        expect(skill).toContain('add a line starting with ! for it in .skeletiq/import-ignore')
    })

    it('says what a send writes and how to add what the scan did not ask about', () => {
        expect(skill).toContain('`.skeletiq/scan.lock.json`')
        expect(skill).toContain('`connections`')
        expect(skill).toContain('`questions`')
        expect(skill).toContain("cite lines that hold each unit's scanned name")
    })

    it('says to read the dry run with show and its digest', () => {
        expect(skill).toContain('call `propose_import` with `show`, `page` and `digest` set to the dry run\'s digest')
        expect(skill).toContain('A call without your grouping after a grouped dry run is refused unless `grouping` is `scan_only`.')
    })

    it('is the file the README and SECURITY.md say install-skill writes', () => {
        const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8')
        const security = readFileSync(fileURLToPath(new URL('../SECURITY.md', import.meta.url)), 'utf8')
        for (const doc of [readme, security]) {
            expect(doc).toContain('install-skill')
            expect(doc).toContain('.claude/skills/skeletiq-import/SKILL.md')
        }
    })

    it('names only tools the server registers', async () => {
        harness = await startHarness(fakeApi(baseRoutes()).fetch)
        const registered = new Set((await harness.listTools()).map((tool) => tool.name))

        const named = new Set<string>()
        for (const [, token] of skill.matchAll(/`([a-z]+(?:_[a-z]+)+)(?:\(|`)/g)) named.add(token!)
        const tools = [...named].filter((token) => !['confirm_digest', 'repo_root', 'scope_path', 'project_id', 'new_project', 'unit_keys', 'source_refs', 'target_refs', 'review_url', 'open_question', 'scan_only'].includes(token))

        expect(tools).toContain('scan_repo')
        expect(tools).toContain('propose_import')
        for (const name of tools) expect(registered.has(name), name).toBe(true)
    })
})
