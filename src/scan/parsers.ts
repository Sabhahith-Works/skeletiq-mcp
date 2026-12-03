/**
 * The only file that imports the three parsing libraries (`yaml`, `ignore`, `smol-toml`).
 *
 * They are dev dependencies bundled into the built file, so everything else in the scan goes
 * through the wrappers here. A malformed document throws `ParseError` with the line it failed on;
 * a wrapper never returns a partial document as if it were whole.
 */

import ignoreModule from 'ignore'
import { parse as tomlParse, TomlError } from 'smol-toml'
import { LineCounter, parseAllDocuments, isNode, isCollection } from 'yaml'
import type { Node, ScalarTag, CollectionTag } from 'yaml'

// `ignore` ships CommonJS typings; under NodeNext the default import is the module namespace.
const ignoreFactory = ignoreModule as unknown as typeof ignoreModule.default

export class ParseError extends Error {
    readonly line: number

    constructor(message: string, line: number) {
        super(message)
        this.name = 'ParseError'
        this.line = line
    }
}

export interface ParsedYaml {
    value: unknown
    /** 1-based, inclusive lines of the node at this key path, or null when the path is absent. */
    linesOf(path: (string | number)[]): { start_line: number; end_line: number } | null
}

export interface YamlOptions {
    /** Turn each CloudFormation short-form tag (`!Ref X`) into its long form (`{ Ref: 'X' }`). */
    cloudFormationTags?: boolean
}

const CLOUDFORMATION_FUNCTIONS = [
    'Sub',
    'Join',
    'ImportValue',
    'FindInMap',
    'If',
    'Select',
    'Split',
    'Equals',
    'Not',
    'And',
    'Or',
    'Base64',
    'Cidr',
    'GetAZs',
]

function cloudFormationTags(): (ScalarTag | CollectionTag)[] {
    const tags: (ScalarTag | CollectionTag)[] = []
    const add = (name: string, wrap: (value: unknown) => unknown) => {
        const tag = `!${name}`
        tags.push({ tag, resolve: (str: string) => wrap(str) } as ScalarTag)
        tags.push({ tag, collection: 'seq', resolve: (seq: { toJSON(): unknown }) => wrap(seq.toJSON()) } as CollectionTag)
        tags.push({ tag, collection: 'map', resolve: (map: { toJSON(): unknown }) => wrap(map.toJSON()) } as CollectionTag)
    }
    add('Ref', (value) => ({ Ref: value }))
    add('GetAtt', (value) => {
        if (typeof value !== 'string') return { 'Fn::GetAtt': value }
        const dot = value.indexOf('.')
        return { 'Fn::GetAtt': dot === -1 ? [value] : [value.slice(0, dot), value.slice(dot + 1)] }
    })
    add('Condition', (value) => ({ Condition: value }))
    for (const name of CLOUDFORMATION_FUNCTIONS) add(name, (value) => ({ [`Fn::${name}`]: value }))
    return tags
}

export function parseYamlDocuments(text: string, options?: YamlOptions): ParsedYaml[] {
    if (text.trim() === '') return []
    const lineCounter = new LineCounter()
    const docs = parseAllDocuments(text, options?.cloudFormationTags ? { lineCounter, customTags: cloudFormationTags() } : { lineCounter })
    const list = Array.isArray(docs) ? docs : [docs]
    for (const doc of list) {
        const err = doc.errors[0]
        if (err) {
            throw new ParseError(err.message.split('\n')[0] ?? err.code, err.linePos?.[0]?.line ?? 1)
        }
    }
    const result: ParsedYaml[] = []
    for (const doc of list) {
        // A document with no content (a bare `---`) holds no value.
        if (doc.contents === null) continue
        let value: unknown
        try {
            value = doc.toJS({ maxAliasCount: 100 })
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            throw new ParseError(
                message.split('\n')[0] ?? 'yaml',
                lineCounter.linePos(doc.range?.[0] ?? 0).line,
            )
        }
        result.push({
            value,
            linesOf(path) {
                let node: unknown = doc.contents
                for (const key of path) {
                    if (!isCollection(node)) return null
                    node = node.get(key, true)
                    if (node === undefined) return null
                }
                if (!isNode(node)) return null
                const range = (node as Node).range
                if (!range) return null
                const start = lineCounter.linePos(range[0]).line
                // `range[1]` is one past the last character; step back to the last one that is
                // not trailing whitespace so a block's end line is the line holding its content.
                let end = range[1]
                while (end > range[0] && /\s/.test(text.charAt(end - 1))) end--
                const endLine = lineCounter.linePos(Math.max(range[0], end - 1)).line
                return { start_line: start, end_line: Math.max(start, endLine) }
            },
        })
    }
    return result
}

export function createIgnore(patterns: string[]): (rel: string) => boolean {
    const ig = ignoreFactory().add(patterns)
    return (rel: string) => ig.ignores(rel)
}

export function createIgnoreTest(patterns: string[]): (rel: string) => { ignored: boolean; unignored: boolean } {
    const ig = ignoreFactory().add(patterns)
    return (rel: string) => {
        const { ignored, unignored } = ig.test(rel)
        return { ignored, unignored }
    }
}

export function parseToml(text: string): unknown {
    try {
        return tomlParse(text)
    } catch (error) {
        if (error instanceof TomlError) {
            throw new ParseError(error.message.split('\n')[0] ?? 'toml', error.line)
        }
        throw error
    }
}
