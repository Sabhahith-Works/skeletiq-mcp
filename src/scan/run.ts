/**
 * The two operations behind `scan_repo` and `propose_import`.
 *
 * `runScanRepo` reads the repository and shows what it found; it sends nothing and writes nothing.
 * `runProposeImport` builds the request and, by default, only describes it (a dry run). It sends
 * only when `confirm_digest` equals the digest of a fresh build and was printed by this process within
 * DIGEST_TTL_MS, and it writes the lockfile only
 * after the server answered 2xx. With `show` and `digest` it reads a section of a dry run this process
 * still holds, without scanning or building again.
 */

import * as z from 'zod/v4'

import { SkeletiqApiError, SkeletiqNetworkError, describeApiError } from '../http/errors.js'
import type { SkeletiqClient } from '../http/client.js'
import { resolveRepoRoot } from '../lib/evidence.js'
import type { DesignResolver } from '../lib/resolve.js'
import { failure, guard, okWithReport, type ToolResult } from '../lib/result.js'
import { ImportProposalFiledSchema, ImportProposalStatusSchema } from '../wire/schemas.js'
import { citedPaths, readLockfile, writeLockfile, type LockEntry, type Lockfile } from './lockfile.js'
import { DATA_NOTICE, display, renderPreview, renderSection, type SectionName } from './preview.js'
import {
    buildProposal,
    capProblems,
    type AddedConnection,
    type AddedQuestion,
    type BuiltProposal,
    type ComponentInput,
    type ResolutionInput,
} from './proposal.js'
import { DRY_RUNS_HELD, unreadFiles } from './limits.js'
import { scanRepo, scopeKey } from './scan.js'
import { describeHits, findSecrets } from './secrets.js'
import {
    MAX_IMPORT_PAYLOAD_BYTES,
    importProposalRequest,
    type FactSheet,
    type ImportProposalRequest,
} from './types.js'

export const SECTION_PAGE_SIZE = 50
/** Schema issues listed before the rest are summarised as a count. */
const ISSUES_SHOWN = 5
/** Characters of one note kept: the connector's own wording plus two repository values. */
const NOTE_MAX = 360
/** Characters of a 422 answer relayed to the caller. */
const FIELD_ERRORS_MAX_CHARS = 1500
export const SECTIONS = ['components', 'connections', 'questions', 'units', 'unit_connections', 'env_names', 'repo', 'skipped'] as const
export type Section = (typeof SECTIONS)[number]

/** How long a printed digest stays valid for sending. */
export const DIGEST_TTL_MS = 30 * 60_000
const DIGESTS_KEPT = 50

/** One printed dry run. `request` is `null` once DRY_RUNS_HELD newer dry runs were printed. */
interface PrintedDryRun {
    at: number
    root: string
    scope: string | null
    grouping: 'agent' | 'scan_only'
    request: ImportProposalRequest | null
}

/** Dry runs this process has printed, by digest, oldest first. */
const printedDigests = new Map<string, PrintedDryRun>()

function dropExpiredDigests(now: number): void {
    for (const [kept, run] of printedDigests) {
        if (now - run.at > DIGEST_TTL_MS) printedDigests.delete(kept)
    }
}

function rememberDigest(digest: string, run: PrintedDryRun): void {
    dropExpiredDigests(run.at)
    printedDigests.delete(digest)
    printedDigests.set(digest, run)
    while (printedDigests.size > DIGESTS_KEPT) {
        const oldest = printedDigests.keys().next().value
        if (oldest === undefined) break
        printedDigests.delete(oldest)
    }
    const runs = [...printedDigests.values()]
    for (const older of runs.slice(0, Math.max(0, runs.length - DRY_RUNS_HELD))) older.request = null
}

function liveDryRun(digest: string): PrintedDryRun | undefined {
    dropExpiredDigests(Date.now())
    return printedDigests.get(digest)
}

function digestIsLive(digest: string): boolean {
    return liveDryRun(digest) !== undefined
}

/** The digest of the newest live dry run grouped by the agent for this repo and scope, if any. */
function newestGroupedDigest(root: string, scope: string | null): string | null {
    dropExpiredDigests(Date.now())
    let newest: string | null = null
    for (const [digest, run] of printedDigests) {
        if (run.grouping === 'agent' && run.root === root && run.scope === scope) newest = digest
    }
    return newest
}

export const CUT_SHORT_LINE =
    'The scan was cut short: a limit on files or time stopped it, so this list may be missing parts.'

export interface ScanInput {
    repo_root?: string | undefined
    scope_path?: string | undefined
}

export interface ProposeInput extends ScanInput {
    /** Defaults to `agent` when `components`, `resolutions`, `connections` or `questions` holds an entry, otherwise `scan_only`. */
    grouping?: 'agent' | 'scan_only' | undefined
    components?: ComponentInput[] | undefined
    resolutions?: ResolutionInput[] | undefined
    /** Connections the agent found that no signal asks about. */
    connections?: AddedConnection[] | undefined
    /** The agent's own questions for the person. */
    questions?: AddedQuestion[] | undefined
    /** A project id, sent as given. */
    project_id?: string | undefined
    /** The title of an existing project to add to, or of the new project when `new_project` is true. */
    title?: string | undefined
    new_project?: boolean | undefined
    show?: Section | undefined
    page?: number | undefined
    /** The digest of a dry run this process holds; with `show`, that dry run's section is read instead of a new build. */
    digest?: string | undefined
    confirm_digest?: string | undefined
}

type Target = NonNullable<ImportProposalRequest['target']>

async function repoRootOf(input: ScanInput): Promise<string | ToolResult> {
    const requested = input.repo_root ?? process.cwd()
    const root = await resolveRepoRoot(requested)
    return root === null ? failure(`repo_root ${requested} cannot be read; pass the repository folder.`) : root
}

async function openRepo(input: ScanInput): Promise<{ root: string; sheet: FactSheet; lock: Lockfile | null } | ToolResult> {
    const root = await repoRootOf(input)
    if (isResult(root)) return root
    return scanAt(root, input)
}

async function scanAt(root: string, input: ScanInput): Promise<{ root: string; sheet: FactSheet; lock: Lockfile | null }> {
    const { lock } = await readLockfile(root)
    const sheet = await scanRepo(root, {
        ...(input.scope_path === undefined ? {} : { scopePath: input.scope_path }),
        citedPaths: citedPaths(lock),
    })
    return { root, sheet, lock }
}

function isResult(value: unknown): value is ToolResult {
    return typeof value === 'object' && value !== null && 'content' in value
}

export async function runScanRepo(input: ScanInput & { section?: SectionName | undefined; page?: number | undefined }): Promise<ToolResult> {
    return guard(async () => {
        const opened = await openRepo(input)
        if (isResult(opened)) return opened
        const { sheet } = opened
        return okWithReport(
            {
                units: sheet.units.length,
                connections: sheet.connections.length,
                signals: sheet.signals.length,
                truncated: sheet.truncated,
                skipped_counts: sheet.skipped_counts,
            },
            input.section === undefined ? renderPreview(sheet) : renderSection(sheet, input.section, input.page ?? 1),
        )
    })
}

function countBy<T>(items: T[], pick: (item: T) => string): string {
    const counts = new Map<string, number>()
    for (const item of items) counts.set(pick(item), (counts.get(pick(item)) ?? 0) + 1)
    return counts.size === 0 ? 'none' : [...counts].map(([name, count]) => `${count} ${name}`).join(', ')
}

function cleanPaths<T extends { path: string | null }>(hits: T[]): T[] {
    return hits.map((hit) => ({ ...hit, path: hit.path === null ? null : display(hit.path) }))
}

function describeTarget(target: Target | undefined, note: string | null): string {
    if (target === undefined) return `no target: the server decides${note === null ? '' : ` (${note})`}`
    if (target.project_id) return `project ${target.project_id}`
    if (target.new_project) return `a new project titled "${display(target.title)}"`
    return 'no target: the server decides'
}

function withheldLine(count: number, sheet: FactSheet): string {
    const { count: unreadCount, named } = unreadFiles(sheet)
    const unread = unreadCount > 0
    const unreadText = `${unreadCount} ${unreadCount === 1 ? 'file' : 'files'}${named}`
    const cause = sheet.truncated
        ? unread
            ? `the scan was cut short and could not read ${unreadText}`
            : 'the scan was cut short'
        : unread
          ? `the scan could not read ${unreadText}`
          : 'the scan was cut short or could not read some files'
    const advice =
        sheet.truncated && unread
            ? ' To scan everything, list folders to leave out in .skeletiq/import-ignore. Add the files you do not want read there too, or fix them, then scan again.'
            : unread
              ? ' Add the files you do not want read to .skeletiq/import-ignore, or fix them, then scan again.'
              : sheet.truncated
                ? ' To scan everything, list folders to leave out in .skeletiq/import-ignore, then scan again.'
                : ' Scan again, and list folders or files to leave out in .skeletiq/import-ignore if it persists.'
    return `${count} part${count === 1 ? ' was' : 's were'} not marked as gone because ${cause}.${advice}`
}

function fieldErrors(error: SkeletiqApiError): string {
    const detail = error.detail
    if (detail === undefined) return error.message
    let text: string
    try {
        text = JSON.stringify(detail)
    } catch {
        return error.message
    }
    const cut = text.length > FIELD_ERRORS_MAX_CHARS ? ' ...(cut: the server listed more)' : ''
    return `${error.message} ${text.slice(0, FIELD_ERRORS_MAX_CHARS)}${cut}`
}

function refused(error: unknown, when: 'target' | 'send'): ToolResult {
    if (error instanceof SkeletiqNetworkError) {
        return failure(`${error.message} Nothing was recorded locally and nothing was filed that you can rely on; sending again is safe.`)
    }
    if (!(error instanceof SkeletiqApiError)) throw error
    const detail = error.detail !== undefined && !Array.isArray(error.detail) ? error.detail : undefined
    if (error.code === 'CODE_IMPORT_PAUSED') {
        return failure(
            when === 'send'
                ? 'Code import is paused on this server right now. Nothing was sent and nothing was saved. Try again later.'
                : 'Code import is paused on this server right now. Nothing was looked up or sent. Try again later.',
        )
    }
    if (error.status === 403) {
        const scope = detail?.['required_scope']
        if (scope === 'import') {
            return failure('This token cannot propose imports: create one with Propose imports under Settings, Agent access.')
        }
        if (scope === 'read') {
            return failure('Naming a project by title needs Read designs: pass its id as project_id, or add that scope to the token.')
        }
    }
    if (when === 'send') {
        if (error.status === 404 && error.code.startsWith('HTTP_')) {
            return failure('This server does not support imports yet. Nothing was filed; update the SkeletIQ server or use a deployment that has imports.')
        }
        if (error.status === 409) {
            const candidates = detail?.['candidates']
            const list = Array.isArray(candidates)
                ? candidates
                      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
                      .map((item) => `- ${String(item['title'] ?? '')} (${String(item['project_id'] ?? '')})`)
                : []
            return failure([error.message, ...list, ...(list.length > 0 ? ['Call again with project_id set to one of these.'] : [])].join('\n'))
        }
        if (error.status === 422) return failure(`The server rejected the proposal: ${fieldErrors(error)}`)
        if (error.status >= 500) {
            return failure(`${describeApiError(error)}\nNothing was recorded locally; sending again is safe.`)
        }
    }
    return failure(describeApiError(error))
}

/** The target to use and a note when a lookup failed; or a refusal. */
async function resolveTarget(
    client: SkeletiqClient,
    resolver: DesignResolver,
    input: ProposeInput,
    sheet: FactSheet,
    lock: Lockfile | null,
): Promise<{ target: Target | undefined; note: string | null } | ToolResult> {
    if (input.project_id !== undefined) {
        if (!z.uuid().safeParse(input.project_id).success) {
            return failure(`project_id ${input.project_id} is not a project id (a UUID). To name a project by its title, pass title instead.`)
        }
        return { target: { project_id: input.project_id }, note: null }
    }
    if (input.new_project === true) {
        return { target: { new_project: true, title: (input.title ?? sheet.repo.name).slice(0, 255) }, note: null }
    }
    if (input.title !== undefined) {
        try {
            const project = await resolver.resolveProject(input.title)
            return { target: { project_id: project.id }, note: null }
        } catch (error) {
            if (error instanceof Error && error.message.startsWith('No SkeletIQ project matches')) {
                return failure(`${error.message} Check the title, pass project_id, or set new_project to true to create a project with this title.`)
            }
            if (error instanceof SkeletiqApiError || error instanceof SkeletiqNetworkError) return refused(error, 'target')
            throw error
        }
    }
    if (lock?.project_id) return { target: { project_id: lock.project_id }, note: null }
    if (lock?.last_proposal_id) {
        try {
            const raw = await client.request<unknown>(`/import-proposals/${encodeURIComponent(lock.last_proposal_id)}/status`)
            const status = ImportProposalStatusSchema.parse(raw)
            if (status.status === 'accepted' && status.project_id) return { target: { project_id: status.project_id }, note: null }
            return { target: undefined, note: null }
        } catch (error) {
            const why = error instanceof SkeletiqApiError ? describeApiError(error) : error instanceof Error ? error.message : String(error)
            return { target: undefined, note: `the project this repo became could not be looked up (${why}), so the server decides` }
        }
    }
    return { target: undefined, note: null }
}

function sectionItems(request: ImportProposalRequest, section: Section): unknown[] {
    switch (section) {
        case 'components':
            return request.components
        case 'connections':
            return request.connections ?? []
        case 'questions':
            return request.open_questions ?? []
        case 'units':
            return request.units ?? []
        case 'unit_connections':
            return request.unit_connections ?? []
        case 'env_names':
            return request.env_names ?? []
        case 'repo':
            return [request.repo]
        case 'skipped':
            return [...Object.entries(request.skipped_counts ?? {}), ...(request.coverage !== undefined ? [request.coverage] : [])]
    }
}

interface ShownSection {
    /** A blank line, the paging line, then the items as JSON or `none`. */
    lines: string[]
    /** The index in `lines` of the items' JSON, or -1 when the page is empty. */
    itemsAt: number
    section: { name: Section; page: number; items: unknown[] }
}

function shownSection(request: ImportProposalRequest, show: Section, page: number | undefined): ShownSection {
    const items = sectionItems(request, show)
    const shownPage = Math.max(1, Math.floor(page ?? 1))
    const from = (shownPage - 1) * SECTION_PAGE_SIZE
    const slice = items.slice(from, from + SECTION_PAGE_SIZE)
    return {
        lines: [
            '',
            `## ${show}: items ${slice.length === 0 ? 0 : from + 1} to ${from + slice.length} of ${items.length} (page ${shownPage})`,
            slice.length === 0 ? 'none' : JSON.stringify(slice, null, 1),
        ],
        itemsAt: slice.length === 0 ? -1 : 2,
        section: { name: show, page: shownPage, items: slice },
    }
}

/** Arguments that change what a build holds; `show` with a digest reads a held build, so it uses none of them. */
const BUILD_ARGUMENTS = ['grouping', 'components', 'resolutions', 'connections', 'questions', 'project_id', 'title', 'new_project'] as const

/** A section of the dry run held for `digest`, or the refusal when it can't be read for this repo and scope. */
function heldSection(input: ProposeInput, show: Section, digest: string, root: string, scope: string | null): ToolResult {
    const run = liveDryRun(digest)
    if (run === undefined || run.request === null) {
        return failure('That dry run is more than 30 minutes old, was made in another session, or is no longer held. Run the dry run again.')
    }
    if (run.root !== root || run.scope !== scope) {
        return failure('That digest is from a dry run of another repo or scope path. Nothing was shown. Pass the repo_root and scope_path of that dry run, or run the dry run again for this one.')
    }
    const shown = shownSection(run.request, show, input.page)
    const lines = [DATA_NOTICE, 'Read from the dry run held for that digest: nothing was scanned, built or sent.']
    const ignored = BUILD_ARGUMENTS.filter((name) => input[name] !== undefined)
    if (ignored.length > 0) lines.push(`Not used: ${ignored.join(', ')}. show with digest reads the dry run as it was built.`)
    const itemsAt = shown.itemsAt === -1 ? -1 : lines.length + shown.itemsAt
    lines.push(...shown.lines)
    // The structured half already holds the shown items, so its report leaves that JSON out.
    const report = lines.filter((_, index) => index !== itemsAt)
    return okWithReport({ digest, section: shown.section }, lines.join('\n'), report.join('\n'))
}

function refusalFor(request: ImportProposalRequest): string | null {
    if (request.components.length === 0) {
        return 'Nothing to propose: the scan found no units. Point repo_root or scope_path at a folder that holds compose files, Kubernetes manifests, Dockerfiles or package manifests.'
    }
    const caps = capProblems(request)
    if (caps.length > 0) {
        return `The proposal is past the limits:\n${caps.map((line) => `- ${line}`).join('\n')}\nNarrow it with scope_path, or add a .skeletiq/import-ignore file, then try again.`
    }
    const parsed = importProposalRequest.safeParse(request)
    if (!parsed.success) {
        const issues = parsed.error.issues
        const listed = issues
            .slice(0, ISSUES_SHOWN)
            .map((issue) => `- ${issue.path.join('.')}: ${issue.message}`)
        if (issues.length > ISSUES_SHOWN) listed.push(`...and ${issues.length - ISSUES_SHOWN} more`)
        return `The proposal does not fit what SkeletIQ accepts:\n${listed.join('\n')}\nFix these fields and try again.`
    }
    return null
}

export async function runProposeImport(
    client: SkeletiqClient,
    resolver: DesignResolver,
    input: ProposeInput,
): Promise<ToolResult> {
    return guard(async () => {
        const root = await repoRootOf(input)
        if (isResult(root)) return root
        const scope = scopeKey(root, input.scope_path)
        if (input.digest !== undefined && input.confirm_digest !== undefined) {
            return failure('Pass digest to read a dry run or confirm_digest to send it, not both. Nothing was built or sent.')
        }
        if (input.digest !== undefined && input.show === undefined) {
            return failure('Nothing was shown or sent: digest reads a dry run only with show. To read it, add show; to send, pass confirm_digest instead.')
        }
        if (input.digest !== undefined && input.show !== undefined) return heldSection(input, input.show, input.digest, root, scope)

        const fromAgent = [input.components, input.resolutions, input.connections, input.questions].some(
            (list) => list !== undefined && list.length > 0,
        )
        if (input.grouping === undefined && !fromAgent) {
            const grouped = newestGroupedDigest(root, scope)
            if (grouped !== null) {
                return failure(
                    `Nothing was built or sent: this call passes no grouping, and this process holds a grouped dry run of this repo (digest ${grouped}). ` +
                        `To read it, call again with show and digest "${grouped}". ` +
                        'To send it, repeat its components, resolutions, connections and questions with confirm_digest. ' +
                        'To dry-run the scan alone on purpose, pass grouping: "scan_only".',
                )
            }
        }
        const grouping = input.grouping ?? (fromAgent ? 'agent' : 'scan_only')

        const { sheet, lock } = await scanAt(root, input)
        const sending = input.confirm_digest !== undefined
        const base = {
            grouping,
            components: input.components,
            resolutions: input.resolutions,
            added_connections: input.connections,
            added_questions: input.questions,
        } as const

        // Local checks come first: a refusal or a secret hit must not cost a request, and a secret must
        // not appear in a dry run.
        const first = await buildProposal(root, sheet, base)
        const early = refusalFor(first.request)
        if (early !== null) return failure(early)
        const hits = findSecrets(first.request)
        if (hits.length > 0) {
            return failure(`${describeHits(cleanPaths(hits))}\nRemove or rename what is listed, then dry-run again. Nothing was shown or sent.`)
        }
        if (input.new_project === true && input.project_id === undefined) {
            const titleHits = findSecrets({ title: input.title ?? sheet.repo.name })
            if (titleHits.length > 0) {
                return failure(`${describeHits(cleanPaths(titleHits))}\nChange the project title, then dry-run again. Nothing was shown or sent.`)
            }
        }

        const resolved = await resolveTarget(client, resolver, input, sheet, lock)
        if (isResult(resolved)) return resolved
        const { target, note } = resolved

        const built: BuiltProposal = await buildProposal(root, sheet, { ...base, target })
        const request = built.request
        const bytes = Buffer.byteLength(JSON.stringify(request), 'utf8')
        if (bytes > MAX_IMPORT_PAYLOAD_BYTES) {
            return failure(
                `The proposal is ${bytes} bytes and the limit is ${MAX_IMPORT_PAYLOAD_BYTES}. Narrow it with scope_path, or add a .skeletiq/import-ignore file, then try again.`,
            )
        }

        if (!sending) {
            const skippedFiles = Object.values(request.skipped_counts ?? {}).reduce((sum, n) => sum + n, 0)
            const lines = [
                DATA_NOTICE,
                `Dry run: nothing was sent and nothing was written. Digest: ${built.digest}`,
                `Repo: ${display(request.repo.name)}${request.repo.commit ? ` at ${display(request.repo.commit)}` : ''}`,
                `Grouping: ${grouping}`,
                `Target: ${describeTarget(target, note)}`,
                `Size: ${bytes} bytes`,
                `Components: ${request.components.length} (${countBy(request.components, (c) => c.scan_confidence)})`,
                `Connections: ${(request.connections ?? []).length} (${countBy(request.connections ?? [], (c) => c.scan_confidence)})`,
                `Open questions: ${(request.open_questions ?? []).length}`,
                `Units: ${(request.units ?? []).length}`,
                `Unit connections: ${(request.unit_connections ?? []).length}`,
                `Env variable names: ${(request.env_names ?? []).length}`,
                `Repo key: ${display(request.repo.key)} (${request.repo.key_source})`,
                `Branch: ${request.repo.branch ? display(request.repo.branch) : 'none'}`,
                `Scope: ${request.repo.scope_path ? display(request.repo.scope_path) : 'whole repo'}`,
                `Skipped: ${skippedFiles} files in ${Object.keys(request.skipped_counts ?? {}).length} reasons`,
                `Show any part with show: one of ${SECTIONS.join(', ')}.`,
            ]
            if (sheet.truncated) lines.push(CUT_SHORT_LINE)
            for (const text of built.problems) lines.push(`Note: ${display(text, NOTE_MAX)}`)

            const structured: Record<string, unknown> = {
                digest: built.digest,
                size_bytes: bytes,
                truncated: sheet.truncated,
                counts: {
                    components: request.components.length,
                    connections: (request.connections ?? []).length,
                    questions: (request.open_questions ?? []).length,
                    units: (request.units ?? []).length,
                },
            }
            let shownItemsAt = -1
            if (input.show !== undefined) {
                const shown = shownSection(request, input.show, input.page)
                if (shown.itemsAt !== -1) shownItemsAt = lines.length + shown.itemsAt
                lines.push(...shown.lines)
                structured['section'] = shown.section
            }
            rememberDigest(built.digest, { at: Date.now(), root, scope, grouping, request })
            lines.push('', `To send exactly this, call again with confirm_digest "${built.digest}".`)
            // The structured half already holds a shown section's items, so its report leaves that JSON out.
            const report = lines.filter((_, index) => index !== shownItemsAt)
            return okWithReport(structured, lines.join('\n'), report.join('\n'))
        }

        if (!digestIsLive(input.confirm_digest ?? '')) {
            return failure(
                'Nothing was sent: that dry run is more than 30 minutes old or was made in another session. Run the dry run again and confirm the new digest.',
            )
        }
        if (input.confirm_digest !== built.digest) {
            return failure('Nothing was sent: the payload changed since the dry run. Run the dry run again and confirm the new digest.')
        }

        let raw: unknown
        try {
            raw = await client.request<unknown>('/import-proposals', { method: 'POST', body: request })
        } catch (error) {
            return refused(error, 'send')
        }
        const parsedFiled = ImportProposalFiledSchema.safeParse(raw)
        if (!parsedFiled.success) {
            return failure(
                'The server accepted the request but its answer could not be read. The proposal may be filed, and the lockfile was not written; sending again replaces it.',
            )
        }
        const filed = parsedFiled.data

        const unreadPaths = new Set(sheet.skipped.filter((entry) => entry.reason === 'too_large').map((entry) => entry.path))
        const entries: Record<string, LockEntry[]> = {}
        for (const [key, list] of Object.entries(built.lock.entries)) entries[key] = [...list]
        if (lock !== null && lock !== undefined) {
            for (const [key, list] of Object.entries(lock.entries)) {
                const kept = list.filter((entry) => unreadPaths.has(entry.path))
                if (kept.length > 0) entries[key] = [...(entries[key] ?? []), ...kept]
            }
        }

        const next: Lockfile = {
            version: 1,
            commit: sheet.repo.commit,
            last_proposal_id: filed.id,
            project_id: target?.project_id ?? lock?.project_id ?? null,
            entries,
            resolutions: built.lock.resolutions,
        }
        let lockNote: string | null = null
        try {
            await writeLockfile(root, next)
        } catch (error) {
            lockNote = `The proposal was filed, but the lockfile could not be written: ${error instanceof Error ? error.message : String(error)}`
        }

        const lines = [
            `Filed${filed.replaced ? ' (replacing your earlier waiting proposal for this repo)' : ''}: review it at ${filed.review_url}`,
            'Nothing changes until a person accepts it.',
        ]
        if (filed.kind === 'observation') {
            lines.push(`This was a re-scan: ${filed.differences ?? 0} difference(s) found.`)
            if ((filed.gone_withheld ?? 0) > 0) lines.push(withheldLine(filed.gone_withheld as number, sheet))
            const open = request.open_questions?.length ?? 0
            if (open > 0) lines.push(`This was a re-scan, so its ${open} open question(s) were not stored. Ask the person about them.`)
        }
        if (note !== null) lines.push(`Note: ${note}.`)
        if (lockNote !== null) lines.push(lockNote)
        else {
            lines.push(
                'Saved your grouping to .skeletiq/scan.lock.json. Commit it to share the grouping with your team, or add .skeletiq/ to .gitignore to keep it on this machine.',
            )
        }
        return okWithReport(
            {
                id: filed.id,
                kind: filed.kind,
                review_url: filed.review_url,
                differences: filed.differences ?? null,
                gone_withheld: filed.gone_withheld ?? null,
                lockfile_written: lockNote === null,
            },
            lines.join('\n'),
        )
    })
}
