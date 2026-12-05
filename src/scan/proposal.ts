/**
 * Building the exact request `propose_import` sends, from a fact sheet and an agent's grouping.
 *
 * Declared facts (units, their states, declared connections, env names, skip counts and whether
 * the scan was cut short) come from the fact sheet. The agent's input can name groups, close
 * signals, add connections and questions, and cite lines; it cannot set a unit's state or a
 * component's or connection's `declared` state, because the request is built field by field and
 * the input has no state field that is copied through.
 */

import { createHash } from 'node:crypto'

import { checkAnchor, checkCitation, checkReadable, readLines, type AnchorResult, type CitationResult } from './anchor.js'
import { composeFolder, folderLabel } from './keys.js'
import { hashLines, readLockfile, type LockEntry, type Lockfile, type Resolution } from './lockfile.js'
import { display } from './preview.js'
import {
    MAX_IMPORT_COMPONENTS,
    MAX_IMPORT_CONNECTIONS,
    MAX_IMPORT_ENV_NAMES,
    MAX_IMPORT_EVIDENCE,
    MAX_IMPORT_QUESTIONS,
    MAX_IMPORT_UNIT_CONNECTIONS,
    MAX_IMPORT_UNIT_KEYS_PER_COMPONENT,
    MAX_IMPORT_UNITS,
    IMPORT_SCHEMA_VERSION,
    DESCRIPTION_MAX,
    NAME_MAX,
    PATH_MAX,
    PROTOCOL_MAX,
    QUESTION_MAX,
    REASON_MAX,
    proposedConnection,
    type CodeEvidence,
    type FactSheet,
    type ImportProposalRequest,
    type LineRef,
    type ScanSignal,
    type ScanUnit,
    type UnitKind,
} from './types.js'

type Target = NonNullable<ImportProposalRequest['target']>
type Component = ImportProposalRequest['components'][number]
type Connection = NonNullable<ImportProposalRequest['connections']>[number]
type Question = NonNullable<ImportProposalRequest['open_questions']>[number]

/** One group an agent proposes: the unit keys it holds and how to present them. */
export interface ComponentInput {
    name: string
    type: UnitKind
    description?: string
    technology?: string
    unit_keys: string[]
}

/** How an agent closes one signal. */
export interface ResolutionInput {
    signal_key: string
    kind: 'connection' | 'dismissed' | 'open_question'
    /** Required for `dismissed`; the question text for `open_question` when given. */
    reason?: string
    /** `connection`: the unit the signal is found in is the source unless this names another. */
    source_unit_key?: string
    /** `connection`: the unit the signal points at. */
    target_unit_key?: string
    /** `connection`: lines that hold the source's name; defaults to the signal's own citations. */
    source_refs?: LineRef[]
    /** `connection`: lines that hold the target's name. */
    target_refs?: LineRef[]
    protocol?: string
    label?: string
    is_async?: boolean
}

/** A connection the agent found in the code that no signal asks about. */
export interface AddedConnection {
    source_unit_key: string
    target_unit_key: string
    /** Lines that hold the source's name. */
    source_refs: LineRef[]
    /** Lines that hold the target's name. */
    target_refs: LineRef[]
    protocol?: string
    label?: string
    is_async?: boolean
}

/** A question of the agent's own, for a person to answer. */
export interface AddedQuestion {
    text: string
    refs?: LineRef[]
}

export interface ProposalInput {
    grouping: 'agent' | 'scan_only'
    target?: Target | undefined
    components?: ComponentInput[] | undefined
    resolutions?: ResolutionInput[] | undefined
    added_connections?: AddedConnection[] | undefined
    added_questions?: AddedQuestion[] | undefined
}

export interface BuiltProposal {
    request: ImportProposalRequest
    digest: string
    problems: string[]
    /** What the lockfile should hold once the proposal is filed. */
    lock: Pick<Lockfile, 'entries' | 'resolutions'>
}

/** Key prefix under which `resolutions` remembers the component id a unit was given. */
export const COMPONENT_ID_KEY_PREFIX = 'component:'

const ID_PATTERN = /^imp_[a-z0-9_]+$/
const ID_SLUG_MAX = 120
const QUESTION_HASH_LENGTH = 16
/** Characters of a unit key and of a name or question kept in a problem line, so the line keeps its ending. */
const PROBLEM_KEY_MAX = 100
const PROBLEM_TEXT_MAX = 60

/** `value` as `display` shows it, cut to its last `max` UTF-16 units (as `display` counts) after a leading '…', never inside a surrogate pair, so paths that share a parent keep the part that differs. */
function displayTail(value: string, max: number): string {
    const shown = display(value, Number.POSITIVE_INFINITY)
    if (shown.length <= max) return shown
    let start = shown.length - max
    const unit = shown.charCodeAt(start)
    if (unit >= 0xdc00 && unit <= 0xdfff) start += 1
    return `…${shown.slice(start)}`
}

/** JSON with object keys sorted, so equal values serialise to equal text. */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeys)
    if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value).sort()) {
            const entry = (value as Record<string, unknown>)[key]
            if (entry !== undefined) out[key] = sortKeys(entry)
        }
        return out
    }
    return value
}

function slug(name: string): string {
    const text = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, ID_SLUG_MAX)
    return text === '' ? 'component' : text
}

function sentEvidence(result: CitationResult): CodeEvidence {
    const out: CodeEvidence = {
        path: result.path.slice(0, PATH_MAX),
        status: result.status,
        start_line: result.start_line,
        end_line: result.end_line,
    }
    if (result.reason !== undefined) out.reason = result.reason.slice(0, REASON_MAX)
    return out
}

/**
 * The first `MAX_IMPORT_EVIDENCE` citations as sent, each checked with `checkCitation` against
 * each of `names` in turn: `verified` when one check passes, otherwise `failed` with the first
 * check's reason.
 */
async function evidenceOf(root: string, refs: LineRef[], names: string[]): Promise<CodeEvidence[]> {
    const out: CodeEvidence[] = []
    for (const ref of refs.slice(0, MAX_IMPORT_EVIDENCE)) {
        let first: CitationResult | null = null
        let passed: CitationResult | null = null
        for (const name of names.length > 0 ? names : ['']) {
            const result = await checkCitation(root, ref, name)
            first ??= result
            if (result.status === 'verified') {
                passed = result
                break
            }
            if (ref.match !== undefined) break
        }
        out.push(sentEvidence(passed ?? (first as CitationResult)))
    }
    return out
}

/** A connection that rests on the agent's citations. */
function citedConnection(
    head: Omit<Connection, 'evidence' | 'protocol' | 'label' | 'is_async'>,
    anchor: AnchorResult,
    spec: Pick<AddedConnection, 'protocol' | 'label' | 'is_async'>,
): Connection {
    const out: Connection = { ...head, evidence: anchor.evidence.slice(0, MAX_IMPORT_EVIDENCE).map(sentEvidence) }
    const protocol = clip(spec.protocol, PROTOCOL_MAX)
    if (protocol !== undefined) out.protocol = protocol
    const label = clip(spec.label, NAME_MAX)
    if (label !== undefined) out.label = label
    if (spec.is_async !== undefined) out.is_async = spec.is_async
    return out
}

/** Says how many of `count` citations are past the limit. */
function unsentCitations(count: number): string {
    return `${count - MAX_IMPORT_EVIDENCE} of its ${count} citations were not sent (the limit is ${MAX_IMPORT_EVIDENCE}). Cite fewer lines.`
}

/** Says which end's name no cited line holds; null when both names hold. */
function missingNameLine(source: ScanUnit, target: ScanUnit, anchor: AnchorResult): string | null {
    const names = [source, target].map((unit) => display(unit.name, PROBLEM_TEXT_MAX))
    const missing = names.filter((_, index) => !(index === 0 ? anchor.sourceHolds : anchor.targetHolds)).map((name) => `"${name}"`)
    if (missing.length === 0) return null
    return `${names.join(' -> ')}: no cited line holds ${missing.join(' or ')}, so a person decides it.`
}

/** Says how many of a connection's citations are past the limit; null when all are sent. */
function unsentAnchorLine(source: ScanUnit, target: ScanUnit, anchor: AnchorResult): string | null {
    if (anchor.evidence.length <= MAX_IMPORT_EVIDENCE) return null
    const names = [source, target].map((unit) => display(unit.name, PROBLEM_TEXT_MAX))
    return `${names.join(' -> ')}: ${unsentCitations(anchor.evidence.length)}`
}

function clip(text: string | undefined, max: number): string | undefined {
    if (text === undefined) return undefined
    const trimmed = text.trim()
    return trimmed === '' ? undefined : trimmed.slice(0, max)
}

/** Takes each list's first entry, then each list's second, and so on, until `max` are picked; `left` counts the rest. */
function interleave(lists: CodeEvidence[][], max: number): { picked: CodeEvidence[]; left: number } {
    const picked: CodeEvidence[] = []
    const longest = Math.max(0, ...lists.map((list) => list.length))
    for (let index = 0; index < longest && picked.length < max; index += 1) {
        for (const list of lists) {
            const item = list[index]
            if (item !== undefined && picked.length < max) picked.push(item)
        }
    }
    return { picked, left: lists.reduce((sum, list) => sum + list.length, 0) - picked.length }
}

/** A component for a set of units: one unit keeps that unit's state; a group is the agent's proposal. */
function component(
    id: string,
    input: { name: string; type: UnitKind; description?: string | undefined; technology?: string | undefined },
    units: ScanUnit[],
    evidenceFor: (unit: ScanUnit) => CodeEvidence[],
): { component: Component; left: number } {
    const first = units[0] as ScanUnit
    const { picked, left } = interleave(units.map(evidenceFor), MAX_IMPORT_EVIDENCE)
    const out: Component = {
        id,
        name: input.name.trim().slice(0, NAME_MAX) || first.name,
        type: input.type,
        scan_confidence: units.length === 1 ? first.state : 'proposed',
        unit_keys: units.map((unit) => unit.key),
        evidence: picked,
    }
    const technology = clip(input.technology, NAME_MAX) ?? first.technology ?? undefined
    if (technology !== undefined) out.technology = technology
    const description = clip(input.description, DESCRIPTION_MAX)
    if (description !== undefined) out.description = description
    if (input.type === 'external') out.third_party = true
    return { component: out, left }
}

/** `name (folder)`, or `name` when that would be longer than `NAME_MAX`. */
function withFolder(name: string, folder: string): string {
    const named = `${name} (${folder})`
    return named.length > NAME_MAX ? name : named
}

/**
 * Adds a folder to the names of components that would otherwise read alike; only components that hold compose
 * units of one folder are renamed. A component in `ownNamed` whose first unit is a compose service another folder
 * also defines gets that unit's folder. Then, among components whose names match after trimming and lower-casing,
 * when the folders all differ, each outside the repo root gets its folder. Ids, unit keys and evidence are not changed.
 */
function nameFolders(components: Component[], ownNamed: Set<string>, byKey: Map<string, ScanUnit>, units: ScanUnit[]): void {
    const folderOf = (item: Component): string | null => {
        const folders = new Set(
            (item.unit_keys ?? []).map((key) => {
                const unit = byKey.get(key)
                return unit === undefined ? null : composeFolder(unit)
            }),
        )
        const [only] = folders
        return folders.size === 1 && only !== undefined ? only : null
    }
    for (const item of components) {
        if (!ownNamed.has(item.id)) continue
        const first = byKey.get(item.unit_keys?.[0] ?? '')
        const folder = first === undefined ? null : folderLabel(first, units)
        if (folder !== null && folderOf(item) === folder) item.name = withFolder(item.name, folder)
    }
    const alike = new Map<string, Component[]>()
    for (const item of components) {
        const name = item.name.trim().toLowerCase()
        alike.set(name, [...(alike.get(name) ?? []), item])
    }
    for (const same of alike.values()) {
        if (same.length < 2) continue
        const folders = same.map(folderOf)
        if (folders.some((folder) => folder === null) || new Set(folders).size !== folders.length) continue
        same.forEach((item, index) => {
            const folder = folders[index] as string
            if (folder !== '.') item.name = withFolder(item.name, folder)
        })
    }
}

function signalQuestion(signal: ScanSignal, owner: string, evidence: CodeEvidence[], text?: string): Question {
    const hint = signal.hint === null ? '' : ` (${signal.hint})`
    const own = `${owner} may depend on ${signal.name}${hint}; what does it point at?`
    return {
        key: `question:${signal.key}`,
        text: (clip(text, QUESTION_MAX) ?? own).slice(0, QUESTION_MAX),
        signal_key: signal.key,
        evidence,
    }
}

/** Every cap the request is checked against, with the count that passed it. Empty when none did. */
export function capProblems(request: ImportProposalRequest): string[] {
    const out: string[] = []
    const check = (label: string, count: number, limit: number): void => {
        if (count > limit) out.push(`${label}: ${count} (the limit is ${limit})`)
    }
    check('components', request.components.length, MAX_IMPORT_COMPONENTS)
    check('connections', request.connections?.length ?? 0, MAX_IMPORT_CONNECTIONS)
    check('questions', request.open_questions?.length ?? 0, MAX_IMPORT_QUESTIONS)
    check('units', request.units?.length ?? 0, MAX_IMPORT_UNITS)
    check('unit connections', request.unit_connections?.length ?? 0, MAX_IMPORT_UNIT_CONNECTIONS)
    check('env names', request.env_names?.length ?? 0, MAX_IMPORT_ENV_NAMES)
    for (const item of request.components) {
        check(`unit keys in component ${item.id}`, item.unit_keys?.length ?? 0, MAX_IMPORT_UNIT_KEYS_PER_COMPONENT)
    }
    return out
}

/** Lock entries for the citations of `anchor` that verified. */
function hashedAnchor(root: string, anchor: AnchorResult): Promise<LockEntry[]> {
    return hashed(
        root,
        anchor.evidence.filter((item) => item.status === 'verified').map((item) => ({ path: item.path, start_line: item.start_line, end_line: item.end_line })),
    )
}

async function hashed(root: string, refs: LineRef[]): Promise<LockEntry[]> {
    const out: LockEntry[] = []
    for (const ref of refs.slice(0, MAX_IMPORT_EVIDENCE)) {
        const lines = await readLines(root, ref)
        if (lines !== null) out.push({ path: ref.path, start_line: ref.start_line, end_line: ref.end_line, sha256: hashLines(lines) })
    }
    return out
}

export async function buildProposal(root: string, sheet: FactSheet, input: ProposalInput): Promise<BuiltProposal> {
    const problems: string[] = []
    const { lock: saved, problem: lockProblem } = await readLockfile(root)
    if (lockProblem !== null) problems.push(lockProblem)

    const byKey = new Map(sheet.units.map((unit) => [unit.key, unit]))
    const used = new Set<string>()
    const unitComponent = new Map<string, string>()
    const components: Component[] = []

    const idFor = (units: ScanUnit[]): string => {
        const primary = units[0] as ScanUnit
        const remembered = saved?.resolutions[`${COMPONENT_ID_KEY_PREFIX}${primary.key}`]?.['component_id']
        if (typeof remembered === 'string' && ID_PATTERN.test(remembered) && !used.has(remembered)) {
            used.add(remembered)
            return remembered
        }
        const base = `imp_${slug(primary.name)}`
        let id = base
        for (let n = 2; used.has(id); n += 1) id = `${base}_${n}`
        used.add(id)
        return id
    }

    // Each unit's citations as sent, checked against its name or the token its reader matched.
    const unitEvidence = new Map<string, CodeEvidence[]>()
    for (const unit of sheet.units) unitEvidence.set(unit.key, await evidenceOf(root, unit.evidence, [unit.name]))
    const evidenceFor = (unit: ScanUnit): CodeEvidence[] => unitEvidence.get(unit.key) ?? []
    const ownerName = (signal: ScanSignal): string => {
        const owner = byKey.get(signal.from)
        const bare = signal.from.replace(/^[a-z0-9-]+:/, '')
        if (owner === undefined) return bare === '.' ? sheet.repo.name : bare
        return signal.from.endsWith(':.') && owner.name === 'root' ? sheet.repo.name : owner.name
    }
    // A signal's citations are checked against the name it carries (a variable or a package).
    const signalEvidence = new Map<string, CodeEvidence[]>()
    for (const signal of sheet.signals) signalEvidence.set(signal.key, await evidenceOf(root, signal.evidence, [signal.name]))
    const questionFor = (signal: ScanSignal, text?: string): Question =>
        signalQuestion(signal, ownerName(signal), signalEvidence.get(signal.key) ?? [], text)

    // Components whose name the connector took from their first unit rather than from the agent.
    const ownNamed = new Set<string>()
    const add = (id: string, spec: Parameters<typeof component>[1], units: ScanUnit[], own = false): void => {
        const built = component(id, spec, units, evidenceFor)
        if (own || spec.name.trim() === '') ownNamed.add(id)
        components.push(built.component)
        if (built.left > 0) {
            const total = units.reduce((sum, unit) => sum + evidenceFor(unit).length, 0)
            problems.push(
                `Component "${display(built.component.name, PROBLEM_TEXT_MAX)}": ${built.left} of its ${total} citations were not sent (the limit is ${MAX_IMPORT_EVIDENCE}); each unit keeps its own.`,
            )
        }
        for (const unit of units) unitComponent.set(unit.key, id)
    }

    if (input.grouping === 'agent') {
        for (const group of input.components ?? []) {
            const units: ScanUnit[] = []
            for (const unitKey of group.unit_keys) {
                const unit = byKey.get(unitKey)
                if (unit === undefined) problems.push(`Component "${group.name}": no unit has the key ${unitKey}; it was left out.`)
                else if (unitComponent.has(unitKey)) problems.push(`Unit ${unitKey} is in two components; only the first keeps it.`)
                else if (!units.includes(unit)) units.push(unit)
            }
            if (units.length === 0) {
                problems.push(`Component "${group.name}" holds no known unit, so it was left out.`)
                continue
            }
            add(idFor(units), group, units)
        }
        const left = sheet.units.filter((unit) => !unitComponent.has(unit.key))
        for (const unit of left) add(idFor([unit]), { name: unit.name, type: unit.kind, technology: unit.technology ?? undefined }, [unit], true)
        if (left.length > 0 && (input.components?.length ?? 0) > 0) {
            problems.push(`${left.length} unit(s) were not in any component; each became its own component.`)
        }
    } else {
        const unused = Object.entries({
            components: input.components,
            resolutions: input.resolutions,
            connections: input.added_connections,
            questions: input.added_questions,
        }).flatMap(([name, list]) => ((list?.length ?? 0) > 0 ? [name] : []))
        if (unused.length > 0) {
            const named = [unused.slice(0, -1).join(', '), ...unused.slice(-1)].filter((part) => part !== '').join(' and ')
            problems.push(`grouping is scan_only, so the ${named} you passed were not used. Pass grouping: agent to use them.`)
        }
        for (const unit of sheet.units) add(idFor([unit]), { name: unit.name, type: unit.kind, technology: unit.technology ?? undefined }, [unit], true)
    }
    nameFolders(components, ownNamed, byKey, sheet.units)

    // Signals: each ends as a connection, a dismissal or a question.
    const signals = new Map(sheet.signals.map((signal) => [signal.key, signal]))
    const connections: Connection[] = []
    const questions: Question[] = []
    const resolutions: Record<string, Resolution> = {}
    const entries: Record<string, LockEntry[]> = {}
    let closed = 0
    let dismissed = 0
    const settled = new Set<string>()

    // A scanned connection whose key is over the cap is left out of the request, with a note.
    const scannedConnections = sheet.connections.filter((connection) => {
        if (proposedConnection.shape.key.safeParse(connection.key).success) return true
        const ends = [connection.source, connection.target].map((unitKey) => {
            const unit = byKey.get(unitKey)
            return unit ? display(unit.name, PROBLEM_TEXT_MAX) : display(unitKey, PROBLEM_KEY_MAX)
        })
        const sourceUnit = byKey.get(connection.source)
        const folder = sourceUnit ? composeFolder(sourceUnit) : null
        const where = folder !== null && folder !== '.' ? ` in ${displayTail(folder, PROBLEM_KEY_MAX)}` : ''
        problems.push(`Connection ${ends.join(' -> ')}${where}: its key is over ${proposedConnection.shape.key.maxLength} characters, so it was left out. Raise it in questions instead.`)
        return false
    })

    // A declared connection's citations are checked against the names of both its ends.
    const connectionEvidence = new Map<string, CodeEvidence[]>()
    for (const connection of scannedConnections) {
        const ends = [byKey.get(connection.source)?.name, byKey.get(connection.target)?.name].filter((name): name is string => name !== undefined)
        connectionEvidence.set(connection.key, await evidenceOf(root, connection.evidence, ends))
    }

    const cutCitations = [sheet.units, sheet.signals, scannedConnections]
        .flat()
        .reduce((sum, item) => sum + Math.max(0, item.evidence.length - MAX_IMPORT_EVIDENCE), 0)
    if (cutCitations > 0) {
        problems.push(`${cutCitations} scan citations were not sent (the limit is ${MAX_IMPORT_EVIDENCE} per unit, signal and connection).`)
    }

    // Declared connections come from the sheet; one is sent per pair of components.
    const declaredPairs = new Map<string, string>()
    // The first resolution to add a connection for a pair; later signals resolved into that pair point at it.
    const resolvedPairs = new Map<string, { key: string; signal: string }>()
    let declaredOverCap = 0
    for (const connection of scannedConnections) {
        const sourceId = unitComponent.get(connection.source)
        const targetId = unitComponent.get(connection.target)
        if (sourceId === undefined || targetId === undefined || sourceId === targetId) continue
        const pair = `${sourceId}>${targetId}`
        if (declaredPairs.has(pair)) continue
        if (connections.length >= MAX_IMPORT_CONNECTIONS) {
            declaredOverCap += 1
            continue
        }
        declaredPairs.set(pair, connection.key)
        const out: Connection = {
            key: connection.key,
            source: sourceId,
            target: targetId,
            scan_confidence: 'declared',
            evidence: connectionEvidence.get(connection.key) ?? [],
        }
        const protocol = clip(connection.protocol ?? undefined, PROTOCOL_MAX)
        if (protocol !== undefined) out.protocol = protocol
        connections.push(out)
    }
    if (declaredOverCap > 0) {
        problems.push(`${declaredOverCap} declared connections were not sent as connections (the limit is ${MAX_IMPORT_CONNECTIONS}); they stay in the scan.`)
    }

    const overCapSignals = new Set<string>()
    if (input.grouping === 'agent') {
        const ordered = [...(input.resolutions ?? [])].sort((a, b) => (a.signal_key < b.signal_key ? -1 : a.signal_key > b.signal_key ? 1 : 0))
        for (const resolution of ordered) {
            const signal = signals.get(resolution.signal_key)
            if (signal === undefined) {
                problems.push(`Resolution for ${resolution.signal_key}: no such signal in the scan; it was ignored.`)
                continue
            }
            if (settled.has(signal.key) || overCapSignals.has(signal.key)) {
                problems.push(`Signal ${signal.key} was resolved twice; only the first counts.`)
                continue
            }

            if (resolution.kind === 'dismissed') {
                const reason = clip(resolution.reason, REASON_MAX)
                if (reason === undefined) {
                    problems.push(`Signal ${signal.key} was dismissed without a reason, so it stays an open question.`)
                    continue
                }
                settled.add(signal.key)
                dismissed += 1
                resolutions[signal.key] = { kind: 'dismissed', reason }
                continue
            }

            if (resolution.kind === 'open_question') {
                settled.add(signal.key)
                questions.push(questionFor(signal, resolution.reason))
                resolutions[signal.key] = { kind: 'open_question' }
                continue
            }

            const sourceKey = resolution.source_unit_key ?? signal.from
            const targetKey = resolution.target_unit_key
            const source = byKey.get(sourceKey)
            const target = targetKey === undefined ? undefined : byKey.get(targetKey)
            const sourceId = unitComponent.get(sourceKey)
            const targetId = targetKey === undefined ? undefined : unitComponent.get(targetKey)
            if (source === undefined || target === undefined || sourceId === undefined || targetId === undefined || targetKey === undefined) {
                problems.push(`Signal ${signal.key}: a connection needs source and target units that are in the scan, so it stays an open question.`)
                continue
            }
            const declaredKey = declaredPairs.get(`${sourceId}>${targetId}`)
            const pair = `${sourceId}>${targetId}`
            const shared = declaredKey === undefined ? resolvedPairs.get(pair) : undefined
            if (shared !== undefined) {
                settled.add(signal.key)
                closed += 1
                resolutions[signal.key] = { kind: 'connection', connection_key: shared.key }
                const ends = [source.name, target.name].map((name) => display(name, PROBLEM_TEXT_MAX))
                problems.push(
                    `${ends.join(' -> ')}: signals ${display(shared.signal, PROBLEM_KEY_MAX)} and ${display(signal.key, PROBLEM_KEY_MAX)} were resolved into the same connection, so one is sent.`,
                )
                continue
            }
            if (declaredKey === undefined && connections.length >= MAX_IMPORT_CONNECTIONS) {
                overCapSignals.add(signal.key)
                continue
            }
            const sourceRefs = resolution.source_refs ?? signal.evidence
            const targetRefs = resolution.target_refs ?? []
            const anchor = await checkAnchor(root, { sourceRefs, sourceName: source.name, targetRefs, targetName: target.name })
            settled.add(signal.key)
            closed += 1
            if (declaredKey !== undefined) {
                resolutions[signal.key] = { kind: 'connection', connection_key: declaredKey }
                continue
            }
            const connectionKey = `connection:${signal.key}`
            const head = { key: connectionKey, source: sourceId, target: targetId, scan_confidence: anchor.state, signal_key: signal.key }
            connections.push(citedConnection(head, anchor, resolution))
            resolvedPairs.set(pair, { key: connectionKey, signal: signal.key })
            resolutions[signal.key] = { kind: 'connection', connection_key: connectionKey }
            const missing = missingNameLine(source, target, anchor)
            if (missing !== null) problems.push(missing)
            const unsent = unsentAnchorLine(source, target, anchor)
            if (unsent !== null) problems.push(unsent)
            const cited = await hashedAnchor(root, anchor)
            if (cited.length > 0) entries[connectionKey] = cited
        }
    }

    // Connections the agent adds are proposed whatever their lines hold; one is sent per pair of components.
    if (input.grouping === 'agent') {
        const taken = new Map(
            connections.map((sent) => [
                `${sent.source}>${sent.target}`,
                sent.scan_confidence === 'declared' ? 'a declared connection' : 'a connection from your resolutions',
            ]),
        )
        let addedOverCap = 0
        for (const added of input.added_connections ?? []) {
            const leftOut = (why: string, advice: string): void => {
                const ends = [added.source_unit_key, added.target_unit_key].map((unitKey) => display(unitKey, PROBLEM_KEY_MAX))
                problems.push(`Connection ${ends.join(' -> ')}: ${why}, so it was left out. ${advice}`)
            }
            const source = byKey.get(added.source_unit_key)
            const target = byKey.get(added.target_unit_key)
            const sourceId = unitComponent.get(added.source_unit_key)
            const targetId = unitComponent.get(added.target_unit_key)
            if (source === undefined || target === undefined || sourceId === undefined || targetId === undefined) {
                const sides = sourceId === undefined && targetId === undefined ? 'source and target are' : sourceId === undefined ? 'source is' : 'target is'
                leftOut(`the ${sides} not in the scan`, 'Use unit keys from scan_repo, or ask in questions.')
                continue
            }
            if (sourceId === targetId) {
                leftOut('both ends are in one component', 'Put them in two components to send it.')
                continue
            }
            const uncited = [added.source_refs.length === 0 ? 'source' : '', added.target_refs.length === 0 ? 'target' : ''].filter((side) => side !== '')
            if (uncited.length > 0) {
                leftOut(`no lines are cited for the ${uncited.join(' or the ')}`, `Pass ${uncited.map((side) => `${side}_refs`).join(' and ')}.`)
                continue
            }
            const connectionKey = `link:${added.source_unit_key}->${added.target_unit_key}`
            if (!proposedConnection.shape.key.safeParse(connectionKey).success) {
                leftOut(`its key is over ${proposedConnection.shape.key.maxLength} characters`, 'Raise it in questions instead.')
                continue
            }
            const pair = `${sourceId}>${targetId}`
            const already = taken.get(pair)
            if (already !== undefined) {
                leftOut(`${already} already joins these components`, 'Remove it from connections.')
                continue
            }
            taken.set(pair, 'an earlier entry in connections')
            if (connections.length >= MAX_IMPORT_CONNECTIONS) {
                addedOverCap += 1
                continue
            }
            const anchor = await checkAnchor(root, {
                sourceRefs: added.source_refs,
                sourceName: source.name,
                targetRefs: added.target_refs,
                targetName: target.name,
            })
            connections.push(citedConnection({ key: connectionKey, source: sourceId, target: targetId, scan_confidence: 'proposed' }, anchor, added))
            const missing = missingNameLine(source, target, anchor)
            if (missing !== null) problems.push(missing)
            const unsent = unsentAnchorLine(source, target, anchor)
            if (unsent !== null) problems.push(unsent)
            const cited = await hashedAnchor(root, anchor)
            if (cited.length > 0) entries[connectionKey] = cited
        }
        if (addedOverCap > 0) {
            problems.push(`${addedOverCap} added connections were not sent (the limit is ${MAX_IMPORT_CONNECTIONS}). Group more units into each component, or narrow the scan with scope_path.`)
        }
    }

    if (overCapSignals.size > 0) {
        problems.push(`${overCapSignals.size} resolved connections were not sent (the limit is ${MAX_IMPORT_CONNECTIONS}); their signals stay open questions.`)
    }

    const declaredLinks = new Map(scannedConnections.map((connection) => [`${connection.source}>${connection.target}`, connection.key]))
    const passed = new Set(input.grouping === 'agent' ? (input.resolutions ?? []).map((resolution) => resolution.signal_key) : [])
    for (const signal of sheet.signals) {
        if (settled.has(signal.key)) continue
        // A signal the agent resolved in this call but that was refused stays a question.
        if (!passed.has(signal.key)) {
            const remembered = saved?.resolutions[signal.key]
            if (remembered?.kind === 'dismissed') {
                dismissed += 1
                resolutions[signal.key] = remembered
                continue
            }
            // A signal whose hint names a unit that a declared connection from its owner already joins asks nothing.
            const covered = signal.hint !== null && byKey.has(signal.hint) ? declaredLinks.get(`${signal.from}>${signal.hint}`) : undefined
            if (covered !== undefined) {
                closed += 1
                resolutions[signal.key] = { kind: 'connection', connection_key: covered }
                continue
            }
        }
        questions.push(questionFor(signal))
        resolutions[signal.key] = { kind: 'open_question' }
    }

    if (input.grouping === 'agent') {
        const asked = new Set<string>()
        for (const [index, added] of (input.added_questions ?? []).entries()) {
            const full = added.text.trim()
            const text = clip(full, QUESTION_MAX)
            if (text === undefined) {
                problems.push(`Question ${index + 1}: its text is blank, so it was left out. Write what you want the person to answer.`)
                continue
            }
            const label = `Question "${display(text, PROBLEM_TEXT_MAX)}"`
            if (asked.has(full)) {
                problems.push(`${label} was passed more than once; only the first was sent.`)
                continue
            }
            asked.add(full)
            if (full.length > QUESTION_MAX) problems.push(`${label} was cut to ${QUESTION_MAX} characters. Shorten it to send all of it.`)
            const refs = added.refs ?? []
            if (refs.length > MAX_IMPORT_EVIDENCE) problems.push(`${label}: ${unsentCitations(refs.length)}`)
            const evidence = await Promise.all(refs.slice(0, MAX_IMPORT_EVIDENCE).map((ref) => checkReadable(root, ref)))
            const hash = createHash('sha256').update(full).digest('hex').slice(0, QUESTION_HASH_LENGTH)
            questions.push({ key: `question:added:${hash}`, text, evidence: evidence.map(sentEvidence) })
        }
    }

    for (const unit of sheet.units) {
        const cited = await hashed(root, unit.evidence)
        if (cited.length > 0) entries[unit.key] = cited
        const id = unitComponent.get(unit.key)
        if (id !== undefined) resolutions[`${COMPONENT_ID_KEY_PREFIX}${unit.key}`] = { kind: 'open_question', component_id: id }
    }

    const request: ImportProposalRequest = {
        schema_version: IMPORT_SCHEMA_VERSION,
        repo: { ...sheet.repo },
        grouping: input.grouping,
        components,
        connections,
        open_questions: questions,
        units: sheet.units.map((unit) => ({
            key: unit.key,
            canonical_key: unit.canonical_key,
            identity: unit.identity,
            kind: unit.kind,
            name: unit.name,
            technology: unit.technology,
            state: unit.state,
            source: unit.source,
            evidence: evidenceFor(unit),
        })),
        unit_connections: scannedConnections.map((connection) => ({
            key: connection.key,
            source: connection.source,
            target: connection.target,
            protocol: connection.protocol,
            evidence: connectionEvidence.get(connection.key) ?? [],
        })),
        env_names: [...sheet.env_names],
        coverage: { signals_total: sheet.signals.length, signals_closed: closed, dismissed },
        skipped_counts: { ...sheet.skipped_counts },
        truncated: sheet.truncated,
    }
    if (input.target !== undefined) request.target = input.target

    const digest = createHash('sha256').update(canonicalJson(request)).digest('hex')
    return { request, digest, problems, lock: { entries, resolutions } }
}
