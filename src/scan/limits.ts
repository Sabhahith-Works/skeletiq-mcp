import { SKIPPED_PATHS_SHOWN } from './preview.js'
import type { FactSheet } from './types.js'

export const MAX_SCAN_FILES = 20_000
export const MAX_SCAN_FILE_BYTES = 1_000_000
/** The bound for one git metadata file; a `packed-refs` file can be far over the scan file limit. */
export const GIT_FILE_MAX_BYTES = 64 * 1024 * 1024
export const MAX_SCAN_DEPTH = 12
export const SCAN_DEADLINE_MS = 60_000
/** Dry runs whose built request this process keeps, newest first, so `show` with a digest can read them. */
export const DRY_RUNS_HELD = 10

export const ALWAYS_SKIPPED_DIRS: readonly string[] = [
    '.git',
    'node_modules',
    'dist',
    'target',
    'vendor',
    '.venv',
    'venv',
    '__pycache__',
    '.next',
    '.terraform',
]

/** Folders of sample files for tests; a walk does not enter one unless `.skeletiq/import-ignore` has a `!` line for it. */
export const TEST_FIXTURE_DIRS: readonly string[] = ['fixtures', '__fixtures__', 'testdata', 'test-fixtures', '__snapshots__']

export const SECRET_FILE_PATTERNS: readonly string[] = [
    '.env',
    '.env.*',
    '*.pem',
    '*.key',
    '*.p12',
    '*.pfx',
    'id_rsa*',
    'id_ed25519*',
    '*.keystore',
    'credentials*.json',
    'client_secret*.json',
    '.npmrc',
    '.netrc',
    '*.tfvars',
    '*.tfvars.json',
    '*.tfstate*',
]

export const ENV_TEMPLATE_SUFFIXES: readonly string[] = ['.example', '.sample', '.template']

/** The words that may follow a template suffix: `.env.example.complete`. */
export const ENV_TEMPLATE_TAILS: readonly string[] = ['complete', 'full', 'all', 'minimal']

export const SKIP_REASONS = [
    'secret_file',
    'symlink',
    'too_large',
    'large_unread',
    'unreadable',
    'file_cap',
    'too_deep',
    'deadline',
    'unparseable',
    'reader_failed',
    'unrendered',
    'test_fixture',
] as const

export type SkipReason = (typeof SKIP_REASONS)[number]

export const READ_ERROR_REASONS: readonly SkipReason[] = [
    'unreadable',
    'too_large',
    'unparseable',
    'reader_failed',
    'unrendered',
]

/** How many distinct files the scan could not read, and those paths as " (a, b, and k more)" (empty when none are listed). */
export function unreadFiles(sheet: FactSheet): { count: number; named: string } {
    const paths = [...new Set(sheet.skipped.filter((entry) => READ_ERROR_REASONS.includes(entry.reason as SkipReason)).map((entry) => entry.path))]
    const count = paths.length > 0 ? paths.length : READ_ERROR_REASONS.reduce((sum, reason) => sum + (sheet.skipped_counts[reason] ?? 0), 0)
    const more = count - Math.min(paths.length, SKIPPED_PATHS_SHOWN)
    const named = paths.length === 0 ? '' : ` (${paths.slice(0, SKIPPED_PATHS_SHOWN).join(', ')}${more > 0 ? `, and ${more} more` : ''})`
    return { count, named }
}
