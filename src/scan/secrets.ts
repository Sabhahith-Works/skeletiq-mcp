/**
 * The secret check run on a proposal's outgoing values (names, descriptions, paths, keys) before
 * anything is sent. `SECRET_RULES` is data; `findSecrets` walks a payload and `describeHits` words
 * the result. A hit names the field and the file, never the matched text, and the rules run on
 * values that leave, never on file contents.
 */

import { isRecord } from './readers/reader.js'

export interface SecretHit {
    /** Where in the payload the value sits, such as `components[2].description`. */
    field: string
    /** The name of the rule that matched. */
    rule: string
    /** The first cited file of the item the field belongs to, or null. */
    path: string | null
}

interface PatternRule {
    name: string
    pattern: RegExp
}

/** Named patterns, each tested against one string value. */
export const SECRET_RULES: PatternRule[] = [
    { name: 'aws-access-key-id', pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/ },
    { name: 'github-token', pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
    { name: 'gitlab-token', pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/ },
    { name: 'slack-token', pattern: /(?<![A-Za-z0-9])xox[abeprs]-[A-Za-z0-9-]{10,}/ },
    { name: 'stripe-live-key', pattern: /(?<![A-Za-z0-9])(?:sk|rk|pk)_live_[A-Za-z0-9]{16,}/ },
    { name: 'razorpay-live-key', pattern: /(?<![A-Za-z0-9])rzp_live_[A-Za-z0-9]{10,}/ },
    { name: 'google-api-key', pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/ },
    { name: 'private-key-header', pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
    { name: 'jwt', pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
    { name: 'url-credentials', pattern: /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@[^\s/]+/ },
    { name: 'password-assignment', pattern: /(?:password|passwd|secret)[A-Za-z0-9_]*\s*=\s*["']?[^\s"'$<{]{4,}/i },
]

/** Entropy rule: a run of this many base64 or hex characters is measured. */
export const MIN_ENTROPY_RUN = 32
export const BASE64_ENTROPY_BITS = 4.5
export const HEX_ENTROPY_BITS = 3.0
export const ENTROPY_RULE_NAME = 'high-entropy-string'

const MAX_LISTED_HITS = 20
const MAX_DEPTH = 32

const RUN = new RegExp(`[A-Za-z0-9+/_-]{${MIN_ENTROPY_RUN},}`, 'g')
const HEX_ONLY = /^[0-9a-fA-F]+$/
const COMMIT_ID = /^[0-9a-f]{40}$/
const PATH_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]*$/

/** A run of 3 or more `/`-separated plain names is a file path, not a key. */
function looksLikePath(run: string): boolean {
    const segments = run.split('/')
    return segments.length >= 3 && segments.every((segment) => PATH_SEGMENT.test(segment))
}

function shannon(text: string): number {
    const counts = new Map<string, number>()
    for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1)
    let bits = 0
    for (const n of counts.values()) {
        const p = n / text.length
        bits -= p * Math.log2(p)
    }
    return bits
}

function hasEntropyHit(value: string): boolean {
    for (const match of value.matchAll(RUN)) {
        const run = match[0]
        if (COMMIT_ID.test(run) || looksLikePath(run)) continue
        const bar = HEX_ONLY.test(run) ? HEX_ENTROPY_BITS : BASE64_ENTROPY_BITS
        if (shannon(run) >= bar) return true
    }
    return false
}

function rulesMatching(value: string): string[] {
    const names = SECRET_RULES.filter((rule) => rule.pattern.test(value)).map((rule) => rule.name)
    if (names.length === 0 && hasEntropyHit(value)) names.push(ENTROPY_RULE_NAME)
    return names
}

/** The first cited file of an item: its `evidence[0].path`, when it has one and it matches no rule. */
function firstCitedPath(item: Record<string, unknown>): string | null {
    const evidence = item.evidence
    if (!Array.isArray(evidence) || evidence.length === 0) return null
    const first: unknown = evidence[0]
    if (isRecord(first) && typeof first.path === 'string' && rulesMatching(first.path).length === 0) {
        return first.path
    }
    return null
}

function walk(value: unknown, field: string, path: string | null, depth: number, hits: SecretHit[]): void {
    if (depth > MAX_DEPTH) {
        hits.push({ field, rule: 'too-deep', path })
        return
    }
    if (typeof value === 'string') {
        for (const rule of rulesMatching(value)) hits.push({ field, rule, path })
        return
    }
    if (Array.isArray(value)) {
        value.forEach((entry, index) => walk(entry, `${field}[${index}]`, path, depth + 1, hits))
        return
    }
    if (isRecord(value)) {
        const own = firstCitedPath(value) ?? path
        for (const [key, entry] of Object.entries(value)) {
            walk(entry, field === '' ? key : `${field}.${key}`, own, depth + 1, hits)
        }
    }
}

/** Every string in the payload that looks like a secret. Non-strings are skipped; it never throws, and a value it cannot scan counts as a hit. */
export function findSecrets(payload: unknown): SecretHit[] {
    const hits: SecretHit[] = []
    try {
        walk(payload, '', null, 0, hits)
    } catch {
        hits.push({ field: '', rule: 'scan-failed', path: null })
    }
    return hits
}

/** Words the hits for a refusal: field, rule and file for each, and never the matched text. */
export function describeHits(hits: SecretHit[]): string {
    if (hits.length === 0) return 'No secret-looking text found.'
    const listed = hits.slice(0, MAX_LISTED_HITS).map((hit) => {
        const where = hit.path === null ? '' : `, file ${hit.path}`
        return `- ${hit.field === '' ? '(payload)' : hit.field} (rule ${hit.rule}${where})`
    })
    const more = hits.length - listed.length
    const tail = more > 0 ? [`...and ${more} more.`] : []
    return [`${hits.length} value(s) look like a secret, so nothing was sent:`, ...listed, ...tail].join('\n')
}
