export const MAX_SCAN_FILES = 20_000
export const MAX_SCAN_FILE_BYTES = 1_000_000
export const MAX_SCAN_DEPTH = 12
export const SCAN_DEADLINE_MS = 60_000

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

export const SKIP_REASONS = [
    'secret_file',
    'symlink',
    'binary',
    'too_large',
    'not_utf8',
    'unreadable',
    'file_cap',
    'too_deep',
    'deadline',
    'unparseable',
    'reader_failed',
    'unrendered',
] as const

export type SkipReason = (typeof SKIP_REASONS)[number]

export const READ_ERROR_REASONS: readonly SkipReason[] = [
    'unreadable',
    'not_utf8',
    'too_large',
    'unparseable',
    'reader_failed',
    'unrendered',
]
