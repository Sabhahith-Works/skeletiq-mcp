/**
 * Proposing this repository as a design.
 *
 * By default a dry run: it describes the exact request and its digest, and sends nothing. It sends
 * only when `confirm_digest` equals the digest of a fresh build and was printed by this process within
 * the last 30 minutes. With `show` and `digest` it reads a section of a dry run this process holds.
 * A person accepts the proposal in
 * SkeletIQ; this tool has no way to change a design.
 */

import * as z from 'zod/v4'

import type { McpServer } from '@modelcontextprotocol/server'

import type { SkeletiqClient } from '../http/client.js'
import type { DesignResolver } from '../lib/resolve.js'
import { SECTIONS, SECTION_PAGE_SIZE, runProposeImport } from '../scan/run.js'
import { UNIT_KINDS } from '../scan/types.js'
import { repoRootInput, scopePathInput } from './scan-repo.js'

const lineRef = z.object({
    path: z.string().min(1).describe('The file, relative to the repository root.'),
    start_line: z.number().int().positive(),
    end_line: z.number().int().positive(),
})

const component = z.object({
    name: z.string().min(1).describe('The name the team uses for this part.'),
    type: z.enum(UNIT_KINDS),
    description: z.string().optional().describe('One sentence on what it does. Never source text.'),
    technology: z.string().optional(),
    unit_keys: z.array(z.string()).describe('The keys of the scanned units this component groups.'),
})

const resolution = z.object({
    signal_key: z.string().describe('The key of the worklist signal this closes.'),
    kind: z.enum(['connection', 'dismissed', 'open_question']),
    reason: z.string().optional().describe('Required when dismissing; the question text for an open question.'),
    source_unit_key: z.string().optional(),
    target_unit_key: z.string().optional(),
    source_refs: z.array(lineRef).optional().describe('Lines that hold the source\'s name.'),
    target_refs: z.array(lineRef).optional().describe('Lines that hold the target\'s name.'),
    protocol: z.string().optional(),
    label: z.string().optional(),
    is_async: z.boolean().optional(),
})

const addedConnection = z.object({
    source_unit_key: z.string().describe('The key of the scanned unit that makes the call.'),
    target_unit_key: z.string().describe('The key of the scanned unit it calls.'),
    source_refs: z.array(lineRef).describe('Lines that hold the source\'s scanned name.'),
    target_refs: z.array(lineRef).describe('Lines that hold the target\'s scanned name.'),
    protocol: z.string().optional(),
    label: z.string().optional(),
    is_async: z.boolean().optional(),
})

const addedQuestion = z.object({
    text: z.string().describe('What the person should answer. Never source text.'),
    refs: z.array(lineRef).optional().describe('Lines that made you ask.'),
})

const input = z.object({
    repo_root: repoRootInput,
    scope_path: scopePathInput,
    project_id: z.string().optional().describe('The id of the project to add this repo to.'),
    title: z
        .string()
        .optional()
        .describe('The title of an existing project to add to, or of the new project when new_project is true.'),
    new_project: z.boolean().optional().describe('Create a new project instead of adding to an existing one.'),
    grouping: z
        .enum(['agent', 'scan_only'])
        .optional()
        .describe('Defaults to agent when components, resolutions, connections or questions is given, otherwise scan_only.'),
    components: z.array(component).optional().describe('How the scanned units group into components.'),
    resolutions: z.array(resolution).optional().describe('How each worklist signal is closed.'),
    connections: z.array(addedConnection).optional().describe('Connections you found in the code that the worklist did not ask about.'),
    questions: z.array(addedQuestion).optional().describe('Your own questions for the person, for example about a service the scan missed.'),
    show: z.enum(SECTIONS).optional().describe('A section of the payload to read: components, connections, questions, units, unit_connections, env_names, repo or skipped.'),
    page: z.number().int().positive().optional().describe(`The page of that section, ${SECTION_PAGE_SIZE} items a page. Defaults to 1.`),
    digest: z
        .string()
        .optional()
        .describe('The digest of a dry run made in this session. With show, reads that dry run without sending the grouping again.'),
    confirm_digest: z
        .string()
        .optional()
        .describe('The digest from a dry run made in this session in the last 30 minutes. Set it only when the person has said to send.'),
})

const output = z.object({
    report: z.string(),
    digest: z.string().optional(),
    size_bytes: z.number().optional(),
    truncated: z.boolean().optional(),
    counts: z.record(z.string(), z.number()).optional(),
    section: z.object({ name: z.string(), page: z.number(), items: z.array(z.unknown()) }).optional(),
    id: z.string().optional(),
    kind: z.string().optional(),
    review_url: z.string().optional(),
    differences: z.number().nullable().optional(),
    gone_withheld: z.number().nullable().optional(),
    lockfile_written: z.boolean().optional(),
})

export function registerProposeImport(server: McpServer, client: SkeletiqClient, resolver: DesignResolver): void {
    server.registerTool(
        'propose_import',
        {
            title: 'Propose this repo as a design',
            description:
                'Builds a proposed design from a fresh scan of this repo and the grouping you pass. By default it is ' +
                'a dry run: it returns a summary and a digest, and sends nothing. Read the sections with show ' +
                `(components, connections, questions, units, unit_connections, env_names, repo, skipped; ${SECTION_PAGE_SIZE} items a page) and show the person what will be sent. ` +
                'To read a section of a dry run you already made, pass show and digest set to its digest; the grouping is not needed again. ' +
                'After a grouped dry run, a call that passes no components, resolutions, connections or questions is refused unless grouping is scan_only. ' +
                'Connections you add always need a person\'s decision, even when their lines hold both names. ' +
                'Send only when the person says so, by calling again with confirm_digest set to the digest. ' +
                'A confirmed send also writes .skeletiq/scan.lock.json in the repo. ' +
                'This never changes a design: a person accepts it in SkeletIQ.',
            inputSchema: input,
            outputSchema: output,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async (args) => runProposeImport(client, resolver, args),
    )
}
