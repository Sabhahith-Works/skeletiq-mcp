/**
 * The secret check run on a proposal's outgoing values (names, descriptions, paths, keys) before
 * it is shown or sent. `SECRET_RULES` is data; `findSecrets` walks a payload and `describeHits` words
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
    /** Global when the rule has a `confirm`, which is asked about every match. */
    pattern: RegExp
    confirm?: (match: string) => boolean
}

/** Named patterns, each tested against one string value. */
export const SECRET_RULES: PatternRule[] = [
    { name: 'aws-access-key-id', pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16,}/ },
    { name: 'github-token', pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{22,})/ },
    { name: 'gitlab-token', pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}/ },
    { name: 'slack-token', pattern: /(?<![A-Za-z0-9])xox[abeprs]-[A-Za-z0-9-]{10,}/ },
    { name: 'stripe-live-key', pattern: /(?<![A-Za-z0-9])(?:sk|rk|pk)_live_[A-Za-z0-9]{16,}/ },
    { name: 'razorpay-live-key', pattern: /(?<![A-Za-z0-9])rzp_live_[A-Za-z0-9]{10,}/ },
    { name: 'google-api-key', pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{16,}/ },
    {
        // The lookahead passes over hyphenated words, such as `sk-telecom-billing-service`.
        name: 'sk-key',
        pattern:
            /(?<![A-Za-z0-9])sk-(?!(?:[a-z]{1,15}[0-9]{0,3}|[0-9]{1,3})(?:-(?:[a-z]{1,15}[0-9]{0,3}|[0-9]{1,3}))+(?![A-Za-z0-9_-]))[A-Za-z0-9_-]{16,}/,
    },
    { name: 'private-key-header', pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
    {
        // Two runs of 60 or more base64 characters, neither of them a `/`-separated path of plain names.
        name: 'pem-body',
        pattern:
            /(?:(?<![A-Za-z0-9+/])(?![A-Za-z][A-Za-z0-9]*(?:\/[A-Za-z][A-Za-z0-9]*){2,}(?![A-Za-z0-9+/]))[A-Za-z0-9+/]{60,}(?![A-Za-z0-9+/])[\s\S]*?){2}/,
    },
    {
        // Three base64url pieces joined by dots. Dotted names have the same shape, so outside the
        // `eyJ` form the pieces must also change character class as often as random text does.
        name: 'jwt',
        pattern:
            /(?<![A-Za-z0-9_-])(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
        confirm: (match) => /^eyJ[^.]+\.eyJ/.test(match) || classChangeShare(match) >= CLASS_CHANGE_SHARE,
    },
    { name: 'url-credentials', pattern: /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@[^\s/]+/ },
    { name: 'url-credential-no-user', pattern: /:\/\/:[^@\s/]{3,}@/ },
    { name: 'password-assignment', pattern: /(?:password|passwd|secret)[A-Za-z0-9_]*\s*=\s*["']?[^\s"'$<{]{4,}/i },
    {
        // `password: value` in YAML, JSON or prose, with a digit in the value. The first lookahead passes
        // over a scan key (`signal:manifest:token:...`) and an image tag (`acme/auth-token:1.2.3-alpine`).
        name: 'yaml-credential',
        pattern:
            /(?=pass|secret|token|api)(?!(?<=\bsignal:\S*|\/[A-Za-z0-9_.-]*)[A-Za-z_-]+:[^\s"'])(?:password|passwd|secret|token|api[_-]?key)(?:[_-](?:access[_-])?key)?["']?\s*[:=]\s*["']?(?=[^\s"'{}$<]*\d)[^\s"'{}$<]{8,}/i,
    },
]

/** Random-string rule: a run of this many base64url, base64 or hex characters is measured. */
export const MIN_RANDOM_RUN = 24
/** A run this long of one letter case and digits is random when it holds enough of each. */
export const MIN_SINGLE_CASE_RUN = 32
export const MIN_LETTERS_AND_DIGITS = 4
/** The share of neighbouring characters that change class from which a run counts as random. */
export const CLASS_CHANGE_SHARE = 0.23
export const RANDOM_RULE_NAME = 'random-string'

const MAX_LISTED_HITS = 20
const MAX_DEPTH = 32

const RUN = new RegExp(`[A-Za-z0-9+/_-]{${MIN_RANDOM_RUN},}`, 'g')
const SEPARATOR = /[+/_-]/
const SINGLE_CASE_RUN = new RegExp(`^(?:[a-z0-9]{${MIN_SINGLE_CASE_RUN},}|[A-Z0-9]{${MIN_SINGLE_CASE_RUN},})$`)
const UUID = /(?<![0-9a-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-z])/gi
const COMMIT_FIELD = 'repo.commit'
const COMMIT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
const PATH_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]*$/

/** A run of 3 or more `/`-separated plain names is a file path, not a key. */
function looksLikePath(run: string): boolean {
    const segments = run.split('/')
    return segments.length >= 3 && segments.every((segment) => PATH_SEGMENT.test(segment))
}

type CharClass = 'lower' | 'upper' | 'digit' | 'separator'

function charClass(ch: string): CharClass {
    if (ch >= 'a' && ch <= 'z') return 'lower'
    if (ch >= 'A' && ch <= 'Z') return 'upper'
    if (ch >= '0' && ch <= '9') return 'digit'
    return 'separator'
}

/**
 * The share of neighbouring letters and digits that change class. A capital followed by a lowercase
 * letter starts a word and is not a change; pairs holding a separator are left out. `getUserById`
 * counts one change a word and `my-app-us-east-1` counts none.
 */
function classChangeShare(text: string): number {
    let pairs = 0
    let changes = 0
    let previous: CharClass = 'separator'
    for (const ch of text) {
        const current = charClass(ch)
        if (previous !== 'separator' && current !== 'separator') {
            pairs += 1
            if (current !== previous && !(previous === 'upper' && current === 'lower')) changes += 1
        }
        previous = current
    }
    return pairs === 0 ? 0 : changes / pairs
}

/** Whether a run of `MIN_RANDOM_RUN` or more characters reads as generated rather than as a name. */
export function looksRandom(run: string): boolean {
    if (SINGLE_CASE_RUN.test(run)) {
        const digits = run.replace(/[^0-9]/g, '').length
        if (digits >= MIN_LETTERS_AND_DIGITS && run.length - digits >= MIN_LETTERS_AND_DIGITS) return true
    }
    return classChangeShare(run) >= CLASS_CHANGE_SHARE
}

/** Measures each run, and each long part of it on its own. A path is measured by its parts only, and UUIDs are passed over. */
function hasRandomRun(value: string): boolean {
    for (const match of value.replace(UUID, ' ').matchAll(RUN)) {
        const run = match[0]
        const whole = looksLikePath(run) ? run.split('/') : [run]
        const parts = [...whole, ...run.split(SEPARATOR)]
        if (parts.some((part) => part.length >= MIN_RANDOM_RUN && looksRandom(part))) return true
    }
    return false
}

function ruleMatches(rule: PatternRule, value: string): boolean {
    const { pattern, confirm } = rule
    if (confirm === undefined) return pattern.test(value)
    return [...value.matchAll(pattern)].some((match) => confirm(match[0]))
}

function rulesMatching(value: string): string[] {
    const names = SECRET_RULES.filter((rule) => ruleMatches(rule, value)).map((rule) => rule.name)
    if (names.length === 0 && hasRandomRun(value)) names.push(RANDOM_RULE_NAME)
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
        if (field === COMMIT_FIELD && COMMIT_ID.test(value)) return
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
    return [`${hits.length} value(s) look like a secret:`, ...listed, ...tail].join('\n')
}
