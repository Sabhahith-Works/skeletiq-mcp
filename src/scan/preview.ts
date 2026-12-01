/**
 * The fact sheet as text a person or an agent can read.
 *
 * Each table shows at most `TABLE_ROWS` rows and says how many more there are.
 */

import type { FactSheet, LineRef, UnitKind } from './types.js'
import { UNIT_KINDS } from './types.js'

export const TABLE_ROWS = 50
/** How many paths each skipped-reason line lists before it ends in an ellipsis. */
export const SKIPPED_PATHS_SHOWN = 5

const LOOKED_FOR =
    'compose files, Kubernetes manifests, Dockerfiles, package manifests (package.json, pyproject.toml, requirements.txt, go.mod, pom.xml, build.gradle), env templates (.env.example) and OpenAPI files'

function cite(ref: LineRef | undefined): string {
    if (!ref) return '-'
    return ref.start_line === ref.end_line ? `${ref.path}:${ref.start_line}` : `${ref.path}:${ref.start_line}-${ref.end_line}`
}

function section(title: string, rows: string[]): string[] {
    const lines = [`## ${title} (${rows.length})`]
    if (rows.length === 0) return [...lines, 'none']
    lines.push(...rows.slice(0, TABLE_ROWS))
    if (rows.length > TABLE_ROWS) lines.push(`... and ${rows.length - TABLE_ROWS} more`)
    return lines
}

export function renderPreview(sheet: FactSheet): string {
    const out: string[] = []
    const { repo } = sheet
    out.push(`# Scan of ${repo.name}`)
    out.push(
        repo.commit === null
            ? 'Commit: not a git checkout'
            : `Commit: ${repo.commit}${repo.branch === null ? '' : ` (${repo.branch})`}`,
    )
    if (repo.scope_path !== null) out.push(`Scope: ${repo.scope_path}`)
    out.push(
        sheet.truncated
            ? 'The scan was cut short: a limit on files or time stopped it, so this list may be missing parts.'
            : 'The scan was not cut short.',
    )

    const empty = sheet.units.length === 0 && sheet.connections.length === 0 && sheet.signals.length === 0
    if (empty) {
        out.push('', `Nothing found. The scan looked for ${LOOKED_FOR}.`)
    }

    out.push(
        '',
        `Counts: ${sheet.units.length} units, ${sheet.connections.length} declared connections, ` +
            `${sheet.signals.length} open signals, ${sheet.api_specs.length} API specs, ${sheet.env_names.length} env names.`,
    )

    const kinds = new Map<UnitKind, number>()
    for (const unit of sheet.units) kinds.set(unit.kind, (kinds.get(unit.kind) ?? 0) + 1)
    out.push(`By kind: ${UNIT_KINDS.map((kind) => `${kind} ${kinds.get(kind) ?? 0}`).join(', ')}`)

    const unitRows: string[] = []
    for (const kind of UNIT_KINDS) {
        for (const unit of sheet.units.filter((u) => u.kind === kind)) {
            unitRows.push(
                `${kind} | ${unit.name} | ${unit.technology ?? '-'} | ${unit.state} | ${unit.identity} | ${cite(unit.evidence[0])} | ${unit.key}`,
            )
        }
    }
    out.push('', ...section('Units (kind | name | technology | state | identity | first citation | key)', unitRows))

    out.push(
        '',
        ...section(
            'Declared connections (source -> target | citation)',
            sheet.connections.map((c) => `${c.source} -> ${c.target}${c.protocol ? ` [${c.protocol}]` : ''} | ${cite(c.evidence[0])}`),
        ),
    )

    out.push(
        '',
        ...section(
            'API specs (path | title | version | paths | unit)',
            sheet.api_specs.map(
                (spec) =>
                    `${spec.path} | ${spec.title ?? '-'} | ${spec.version ?? '-'} | ${spec.path_count} | ${spec.unit_key ?? 'no unit'}`,
            ),
        ),
    )

    out.push(
        '',
        ...section(
            'Worklist: signals still to resolve (key | from | kind | hint | citation)',
            sheet.signals.map((s) => `${s.key} | ${s.from} | ${s.kind} | ${s.hint ?? '-'} | ${cite(s.evidence[0])}`),
        ),
    )

    const reasons = Object.entries(sheet.skipped_counts)
    out.push('', `## Skipped (${sheet.skipped.length} files)`)
    if (reasons.length === 0) out.push('none')
    for (const [reason, count] of reasons) {
        const paths = sheet.skipped.filter((s) => s.reason === reason).map((s) => s.path)
        const shown = paths.slice(0, SKIPPED_PATHS_SHOWN).join(', ')
        out.push(`${reason}: ${count}${paths.length > 0 ? ` (${shown}${paths.length > SKIPPED_PATHS_SHOWN ? ', ...' : ''})` : ''}`)
    }

    return out.join('\n')
}
