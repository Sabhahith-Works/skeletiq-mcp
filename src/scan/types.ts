/**
 * What a scan of a repository records, and what an import proposal sends.
 *
 * Two shapes live here and they are kept apart on purpose:
 *
 * - The **fact sheet** (`FactSheet` and the interfaces it holds) is what the scan builds on this
 *   machine. Its citations are `LineRef`s, and its signals and skipped paths stay local.
 * - The **request** (`importProposalRequest` and the other zod objects in `REQUEST_SCHEMAS`) is the
 *   body `propose_import` sends. It mirrors the API's request models field for field, with the same
 *   caps, and its objects are strict: a field this schema does not name is rejected. Its citations
 *   are `CodeEvidence` (a path, an outcome and line numbers), and it has no `signals` or `skipped`
 *   key, only `coverage` and `skipped_counts`.
 *
 * `tests/import-request-contract.test.ts` compares the request schemas and the constants below with
 * `tests/contract/import-request-contract.json`, which the API generates from its own models.
 */

import * as z from 'zod/v4'

// ─── Constants, under the API's names ────────────────────────────────

export const IMPORT_SCHEMA_VERSION = 1 as const
export const MAX_IMPORT_COMPONENTS = 200
export const MAX_IMPORT_CONNECTIONS = 500
export const MAX_IMPORT_UNITS = 400
export const MAX_IMPORT_UNIT_CONNECTIONS = 1000
export const MAX_IMPORT_QUESTIONS = 100
export const MAX_IMPORT_EVIDENCE = 5
export const MAX_IMPORT_ENV_NAMES = 500
export const MAX_IMPORT_UNIT_KEYS_PER_COMPONENT = 50
export const MAX_IMPORT_SKIP_REASONS = 100
export const MAX_IMPORT_PAYLOAD_BYTES = 900_000

/** Field caps the API declares without naming a constant for them. */
const KEY_MAX = 512
export const PATH_MAX = 512
export const NAME_MAX = 255
const COMPONENT_ID_MAX = 200
export const PROTOCOL_MAX = 64
const SOURCE_MAX = 64
const COMMIT_MAX = 64
export const REASON_MAX = 200
export const DESCRIPTION_MAX = 600
export const QUESTION_MAX = 500

// ─── Vocabularies ────────────────────────────────────────────────────

export const UNIT_KINDS = ['service', 'database', 'cache', 'queue', 'cdn', 'gateway', 'storage', 'external'] as const
export type UnitKind = (typeof UNIT_KINDS)[number]

/** `declared`: a file states it. `observed`: the scan inferred it from what a file contains. */
export type FactState = 'declared' | 'observed'

export type UnitIdentity = 'strong' | 'weak'

export type RepoKeySource = 'remote' | 'folder'

// ─── The fact sheet (local) ──────────────────────────────────────────

/**
 * The token a reader matched to find a part, and where that token sits: in the cited lines (an
 * environment variable name, a package name, a start marker) or as a folder name in the cited
 * file's path (the directory a build names). Local: never sent.
 */
export interface CitationMatch {
    token: string
    in: 'lines' | 'path'
}

/**
 * A span of lines in one file, relative to the repo root. `match`, when set, is the token the
 * citation is checked against; without it the citation is checked against the part's name.
 */
export interface LineRef {
    path: string
    start_line: number
    end_line: number
    match?: CitationMatch
}

export interface RepoRef {
    key: string
    key_source: RepoKeySource
    name: string
    commit: string | null
    branch: string | null
    scope_path: string | null
}

export interface ScanUnit {
    key: string
    canonical_key: string
    identity: UnitIdentity
    kind: UnitKind
    name: string
    technology: string | null
    state: FactState
    /** Which reader found the unit. */
    source: string
    evidence: LineRef[]
}

export interface ScanConnection {
    key: string
    source: string
    target: string
    protocol: string | null
    evidence: LineRef[]
}

/** A hint that a unit talks to something, not yet resolved to a connection. */
export interface ScanSignal {
    key: string
    /** The key of the unit the signal was found in. */
    from: string
    kind: 'env_url' | 'env_host' | 'env_value' | 'dependency' | 'host'
    name: string
    hint: string | null
    evidence: LineRef[]
}

export interface SkippedPath {
    path: string
    reason: string
}

/** What an OpenAPI or Swagger file declares about itself. Local: it is never sent. */
export interface ApiSpec {
    path: string
    title: string | null
    version: string | null
    server_hosts: string[]
    path_count: number
    /** The key of the unit the spec belongs to; null until a unit is attached. */
    unit_key: string | null
}

export interface FactSheet {
    schema_version: typeof IMPORT_SCHEMA_VERSION
    repo: RepoRef
    units: ScanUnit[]
    connections: ScanConnection[]
    signals: ScanSignal[]
    env_names: string[]
    api_specs: ApiSpec[]
    skipped: SkippedPath[]
    skipped_counts: Record<string, number>
    truncated: boolean
    /** Plain statements about what the scan did not read. Shown in the preview, never sent in a proposal. */
    notes?: string[]
}

// ─── The request (sent) ──────────────────────────────────────────────

const key = () => z.string().min(1).max(KEY_MAX)
const optionalText = (max: number) => z.string().max(max).nullable().optional()
const evidenceList = () => z.array(codeEvidence).max(MAX_IMPORT_EVIDENCE).optional()

export const codeEvidence = z.strictObject({
    path: z.string().max(PATH_MAX),
    status: z.enum(['verified', 'failed']),
    reason: optionalText(REASON_MAX),
    start_line: z.int().min(1).nullable().optional(),
    end_line: z.int().min(1).nullable().optional(),
})

export const importCoverage = z.strictObject({
    signals_total: z.int().min(0).optional(),
    signals_closed: z.int().min(0).optional(),
    dismissed: z.int().min(0).optional(),
})

export const importTarget = z.strictObject({
    project_id: z.uuid().nullable().optional(),
    title: optionalText(NAME_MAX),
    new_project: z.boolean().optional(),
})

export const repoRef = z.strictObject({
    key: z.string().regex(/^[A-Za-z0-9._/-]{1,255}$/),
    key_source: z.enum(['remote', 'folder']),
    name: z.string().min(1).max(NAME_MAX),
    commit: optionalText(COMMIT_MAX),
    branch: optionalText(NAME_MAX),
    scope_path: optionalText(PATH_MAX),
})

export const proposedComponent = z.strictObject({
    id: z
        .string()
        .max(COMPONENT_ID_MAX)
        .regex(/^imp_[a-z0-9_]+$/),
    name: z.string().min(1).max(NAME_MAX),
    type: z.enum(UNIT_KINDS),
    technology: optionalText(NAME_MAX),
    description: optionalText(DESCRIPTION_MAX),
    scan_confidence: z.enum(['declared', 'observed', 'proposed']),
    third_party: z.boolean().optional(),
    unit_keys: z.array(key()).max(MAX_IMPORT_UNIT_KEYS_PER_COMPONENT).optional(),
    evidence: evidenceList(),
})

export const proposedConnection = z.strictObject({
    key: key(),
    source: z.string().min(1).max(COMPONENT_ID_MAX),
    target: z.string().min(1).max(COMPONENT_ID_MAX),
    protocol: optionalText(PROTOCOL_MAX),
    label: optionalText(NAME_MAX),
    is_async: z.boolean().optional(),
    scan_confidence: z.enum(['declared', 'anchored', 'proposed']),
    signal_key: optionalText(KEY_MAX),
    evidence: evidenceList(),
})

export const proposedQuestion = z.strictObject({
    key: key(),
    text: z.string().min(1).max(QUESTION_MAX),
    signal_key: optionalText(KEY_MAX),
    evidence: evidenceList(),
})

export const requestScanUnit = z.strictObject({
    key: key(),
    canonical_key: key(),
    identity: z.enum(['strong', 'weak']),
    kind: z.enum(UNIT_KINDS),
    name: z.string().min(1).max(NAME_MAX),
    technology: optionalText(NAME_MAX),
    state: z.enum(['declared', 'observed']),
    source: z.string().min(1).max(SOURCE_MAX),
    evidence: evidenceList(),
})

export const requestScanConnection = z.strictObject({
    key: key(),
    source: key(),
    target: key(),
    protocol: optionalText(PROTOCOL_MAX),
    evidence: evidenceList(),
})

export const importProposalRequest = z.strictObject({
    schema_version: z.literal(IMPORT_SCHEMA_VERSION),
    repo: repoRef,
    target: importTarget.optional(),
    grouping: z.enum(['agent', 'scan_only']),
    components: z.array(proposedComponent).min(1).max(MAX_IMPORT_COMPONENTS),
    connections: z.array(proposedConnection).max(MAX_IMPORT_CONNECTIONS).optional(),
    open_questions: z.array(proposedQuestion).max(MAX_IMPORT_QUESTIONS).optional(),
    units: z.array(requestScanUnit).max(MAX_IMPORT_UNITS).optional(),
    unit_connections: z.array(requestScanConnection).max(MAX_IMPORT_UNIT_CONNECTIONS).optional(),
    env_names: z.array(z.string().min(1).max(NAME_MAX)).max(MAX_IMPORT_ENV_NAMES).optional(),
    coverage: importCoverage.optional(),
    skipped_counts: z
        .record(z.string(), z.int().min(0))
        .refine((counts) => Object.keys(counts).length <= MAX_IMPORT_SKIP_REASONS, {
            message: `skipped_counts holds at most ${MAX_IMPORT_SKIP_REASONS} reasons`,
        })
        .optional(),
    truncated: z.boolean().optional(),
})

export type CodeEvidence = z.infer<typeof codeEvidence>
export type ImportProposalRequest = z.infer<typeof importProposalRequest>

/** Each request object, keyed by the name of the API model it mirrors. */
export const REQUEST_SCHEMAS: Record<string, z.ZodObject> = {
    CodeEvidence: codeEvidence,
    ImportCoverage: importCoverage,
    ImportProposalRequest: importProposalRequest,
    ImportTarget: importTarget,
    ProposedComponent: proposedComponent,
    ProposedConnection: proposedConnection,
    ProposedQuestion: proposedQuestion,
    RepoRef: repoRef,
    ScanConnection: requestScanConnection,
    ScanUnit: requestScanUnit,
}
