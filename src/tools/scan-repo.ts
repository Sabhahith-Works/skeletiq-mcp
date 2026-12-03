/**
 * Scanning this repository on this machine.
 *
 * The scan reads the files the repository declares its parts in, and returns a preview and a
 * worklist of connection signals. It makes no request and writes nothing.
 */

import * as z from 'zod/v4'

import type { McpServer } from '@modelcontextprotocol/server'

import { SECTION_NAMES } from '../scan/preview.js'
import { runScanRepo } from '../scan/run.js'

export const repoRootInput = z
    .string()
    .optional()
    .describe('The repository folder to scan. Defaults to the current directory.')

export const scopePathInput = z
    .string()
    .optional()
    .describe('A folder inside the repository to limit the scan to, relative to the repository root.')

const input = z.object({
    repo_root: repoRootInput,
    scope_path: scopePathInput,
    section: z
        .enum(SECTION_NAMES)
        .optional()
        .describe('Print the rows of one section instead of the preview: units, connections, signals, api_specs or skipped.'),
    page: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('With section: the page of 50 rows to print, from 1.'),
})

const output = z.object({
    report: z.string(),
    units: z.number(),
    connections: z.number(),
    signals: z.number(),
    truncated: z.boolean(),
    skipped_counts: z.record(z.string(), z.number()),
})

export function registerScanRepo(server: McpServer): void {
    server.registerTool(
        'scan_repo',
        {
            title: 'Scan this repo locally',
            description:
                'Scans the repo on this machine for the parts and connections its files declare: compose files, ' +
                'Kubernetes manifests, Dockerfiles, package manifests, API specs, Terraform, and variable names in ' +
                'environment templates (.env.example and the like, never .env). It sends nothing and writes nothing. ' +
                'It returns a preview and a worklist of connection signals for you to close by reading the code ' +
                'before you call propose_import.',
            inputSchema: input,
            outputSchema: output,
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ repo_root, scope_path, section, page }) => runScanRepo({ repo_root, scope_path, section, page }),
    )
}
