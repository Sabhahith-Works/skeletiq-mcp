/**
 * The three parsing libraries travel inside the built file, not beside it.
 *
 * Builds `src/scan/parsers.ts` with tsup into a temp dir and checks the output imports none of
 * them, then checks `package.json` still lists two dependencies and ships the notices file.
 * It also builds `src/index.ts` with `tsup.config.ts` and checks that the built server starts over
 * stdio and lists `scan_repo` and `propose_import`.
 */

import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build } from 'tsup'
import { describe, expect, it } from 'vitest'

import { ParseError, createIgnore, parseToml, parseYamlDocuments } from '../src/scan/parsers.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const START_TIMEOUT_MS = 15_000
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>

describe('bundled parsers', () => {
    it('leaves no bare import of the three libraries in the built output', async () => {
        const outDir = mkdtempSync(join(tmpdir(), 'skeletiq-bundle-'))
        try {
            await build({
                config: false,
                entry: [join(root, 'src/scan/parsers.ts')],
                format: ['esm'],
                target: 'node20',
                platform: 'node',
                outDir,
                dts: false,
                sourcemap: false,
                splitting: false,
                silent: true,
                external: Object.keys(pkg.dependencies as Record<string, string>),
            })
            const files = readdirSync(outDir).filter((f) => f.endsWith('.js'))
            expect(files.length).toBeGreaterThan(0)
            const out = files.map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n')
            for (const lib of ['yaml', 'ignore', 'smol-toml']) {
                expect(out).not.toMatch(new RegExp(`from\\s*["']${lib}["']`))
                expect(out).not.toMatch(new RegExp(`import\\s*["']${lib}["']`))
            }
        } finally {
            rmSync(outDir, { recursive: true, force: true })
        }
    }, 60_000)

    it('keeps two dependencies and ships the notices file', () => {
        expect(Object.keys(pkg.dependencies as Record<string, string>).sort()).toEqual([
            '@modelcontextprotocol/server',
            'zod',
        ])
        expect(pkg.files).toContain('THIRD-PARTY-NOTICES.md')
    })
})

describe('built server', () => {
    it('the built server starts and lists its tools', async () => {
        // Inside the package so the built file resolves its external dependencies from node_modules.
        const outDir = mkdtempSync(join(root, 'node_modules', '.skeletiq-start-'))
        let client: Client | undefined
        try {
            await build({
                config: join(root, 'tsup.config.ts'),
                outDir,
                silent: true,
            })
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: [join(outDir, 'index.js')],
                env: {
                    ...(process.env as Record<string, string>),
                    SKELETIQ_API_KEY: 'skq_test_bundle',
                    SKELETIQ_API_URL: 'http://127.0.0.1:9',
                },
                stderr: 'pipe',
            })
            let stderr = ''
            transport.stderr?.on('data', (chunk: Buffer) => {
                stderr += chunk.toString()
            })
            client = new Client({ name: 'bundle-test', version: '0.0.0' })
            try {
                await client.connect(transport, { timeout: START_TIMEOUT_MS })
                const { tools } = await client.listTools(undefined, { timeout: START_TIMEOUT_MS })
                const names = tools.map((t) => t.name)
                expect(names).toContain('scan_repo')
                expect(names).toContain('propose_import')
            } catch (err) {
                throw new Error(`built server did not start: ${String(err)}\nstderr: ${stderr}`)
            }
            expect(stderr).not.toContain('Dynamic require')
        } finally {
            await client?.close().catch(() => undefined)
            rmSync(outDir, { recursive: true, force: true })
        }
    }, 20_000)
})

describe('parser wrappers', () => {
    it('returns no documents for empty or comment-only YAML', () => {
        expect(parseYamlDocuments('')).toEqual([])
        expect(parseYamlDocuments('# just a comment\n')).toEqual([])
    })

    it('returns one value per YAML document', () => {
        const docs = parseYamlDocuments('a: 1\n---\nb: 2\n')
        expect(docs.map((d) => d.value)).toEqual([{ a: 1 }, { b: 2 }])
    })

    it('throws ParseError with the line for malformed YAML', () => {
        let caught: unknown
        try {
            parseYamlDocuments('a: [1\n')
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(ParseError)
        expect((caught as ParseError).line).toBe(2)
        expect((caught as ParseError).message).not.toMatch(/\n/)
    })

    it('throws ParseError, not a plain error, for an alias bomb', () => {
        const lines = ['a0: &a0 [x, x, x, x, x, x, x, x, x]']
        for (let i = 1; i < 10; i++) {
            const prev = `*a${i - 1}`
            lines.push(`a${i}: &a${i} [${Array(9).fill(prev).join(', ')}]`)
        }
        let caught: unknown
        try {
            parseYamlDocuments(lines.join('\n') + '\n')
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(ParseError)
        expect((caught as ParseError).line).toBe(1)
    })

    it('throws ParseError with line 1 for malformed TOML', () => {
        let caught: unknown
        try {
            parseToml('a = \n')
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(ParseError)
        expect((caught as ParseError).line).toBe(1)
    })

    it('reports 1-based inclusive lines for a key path, or null when absent', () => {
        const text = 'services:\n  web:\n    image: x\n    ports: [80]\n'
        const [doc] = parseYamlDocuments(text)
        expect(doc?.linesOf(['services', 'web'])).toEqual({ start_line: 3, end_line: 4 })
        expect(doc?.linesOf(['missing'])).toBeNull()
    })

    it('matches ignore patterns', () => {
        const ignored = createIgnore(['node_modules/'])
        expect(ignored('node_modules/x.js')).toBe(true)
        expect(ignored('src/x.js')).toBe(false)
    })
})

describe('built install-skill command', () => {
    it('installs the packaged skill without a token and rejects an unknown word', async () => {
        // `../skills` must resolve from the built file, so the output sits one level below a copy of it.
        const holder = mkdtempSync(join(root, 'node_modules', '.skeletiq-skill-'))
        const work = mkdtempSync(join(tmpdir(), 'skeletiq-skill-cwd-'))
        try {
            cpSync(join(root, 'skills'), join(holder, 'skills'), { recursive: true })
            const outDir = join(holder, 'dist')
            await build({ config: join(root, 'tsup.config.ts'), outDir, silent: true })
            const env = { ...(process.env as Record<string, string>) }
            delete env.SKELETIQ_API_KEY
            const ok = spawnSync(process.execPath, [join(outDir, 'index.js'), 'install-skill'], {
                cwd: work,
                env,
                encoding: 'utf8',
            })
            expect(ok.status).toBe(0)
            expect(ok.stdout).toContain('Wrote .claude/skills/skeletiq-import/SKILL.md')
            const rel = join('.claude', 'skills', 'skeletiq-import', 'SKILL.md')
            expect(readFileSync(join(work, rel)).equals(readFileSync(join(root, 'skills/skeletiq-import/SKILL.md')))).toBe(true)

            const bad = spawnSync(process.execPath, [join(outDir, 'index.js'), 'install-skil'], {
                cwd: work,
                env,
                encoding: 'utf8',
            })
            expect(bad.status).toBe(2)
            expect(bad.stderr).toContain('install-skill')
        } finally {
            rmSync(holder, { recursive: true, force: true })
            rmSync(work, { recursive: true, force: true })
        }
    }, 60_000)
})
