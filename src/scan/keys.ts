/**
 * Which name identifies a unit across scans, and how strongly.
 *
 * A name chosen by the repo (a topic, a queue, a bucket) identifies a
 * unit on its own. A compose or Kubernetes service name does too, unless it is one of the generic
 * names every repo uses (`db`, `api`, ...), which say what a unit is and not which one.
 */

import type { ScanUnit, UnitIdentity } from './types.js'

/** Compose and Kubernetes service names that many unrelated repos share. */
export const GENERIC_NAMES: readonly string[] = [
    'db',
    'database',
    'postgres',
    'redis',
    'cache',
    'queue',
    'api',
    'app',
    'web',
    'server',
    'worker',
]

/** NFKC, lower case, every character that is not a letter or digit removed. */
export function normalizeName(name: string): string {
    return name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/**
 * The key of a compose service: `compose:<service>` for a compose file in the repo root,
 * `compose:<folder>:<service>` for one in a folder. Files of one folder share their services' keys.
 */
export function composeKey(dir: string, service: string): string {
    return dir === '.' ? `compose:${service}` : `compose:${dir}:${service}`
}

/** The folder a compose unit's key names (`.` for the repo root), or null when the key is not `composeKey(…, name)`. */
export function composeFolder(unit: Pick<ScanUnit, 'key' | 'name'>): string | null {
    if (unit.key === `compose:${unit.name}`) return '.'
    const prefix = 'compose:'
    const suffix = `:${unit.name}`
    if (!unit.key.startsWith(prefix) || !unit.key.endsWith(suffix) || unit.key.length <= prefix.length + suffix.length) return null
    return unit.key.slice(prefix.length, unit.key.length - suffix.length)
}

/**
 * The folder to show beside a compose unit's name: the unit's folder when it is outside the repo root and a
 * compose unit of another folder in `units` has the same name; otherwise null.
 */
export function folderLabel(unit: Pick<ScanUnit, 'key' | 'name'>, units: readonly Pick<ScanUnit, 'key' | 'name'>[]): string | null {
    const folder = composeFolder(unit)
    if (folder === null || folder === '.') return null
    const shared = units.some((other) => {
        if (other.name !== unit.name) return false
        const otherFolder = composeFolder(other)
        return otherFolder !== null && otherFolder !== folder
    })
    return shared ? folder : null
}

/** Names a unit declares for the resource it is, when a reader found them. */
export interface UnitResource {
    topic?: string
    queue?: string
    bucket?: string
}

export type CanonicalInput = Pick<ScanUnit, 'key' | 'kind' | 'name'> & { resource?: UnitResource }

export function canonicalKey(unit: CanonicalInput): { canonical_key: string; identity: UnitIdentity } {
    const resource = unit.resource ?? {}
    const named: [string, string | undefined][] = [
        ['topic', resource.topic],
        ['queue', resource.queue],
        ['bucket', resource.bucket],
    ]
    for (const [label, value] of named) {
        const normalized = value === undefined ? '' : normalizeName(value)
        if (normalized !== '') return { canonical_key: `${label}:${normalized}`, identity: 'strong' }
    }

    const normalized = normalizeName(unit.name)
    if (unit.key.startsWith('third-party:')) {
        return { canonical_key: normalized === '' ? unit.key : `third-party:${normalized}`, identity: 'strong' }
    }
    if (normalized === '') return { canonical_key: unit.key, identity: 'weak' }
    // `service:` is the namespace of a name-based identity key, not the unit's kind. It must not change when a
    // kind rule changes, or stored designs would lose their match.
    return {
        canonical_key: `service:${normalized}`,
        identity: GENERIC_NAMES.includes(normalized) ? 'weak' : 'strong',
    }
}
