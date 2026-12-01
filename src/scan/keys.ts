/**
 * Which name identifies a unit across scans, and how strongly.
 *
 * A name chosen by the repo (a topic, a queue, a bucket, a database host and name) identifies a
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

/** Names a unit declares for the resource it is, when a reader found them. */
export interface UnitResource {
    topic?: string
    queue?: string
    bucket?: string
    dbHost?: string
    dbName?: string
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

    const host = resource.dbHost === undefined ? '' : normalizeName(resource.dbHost)
    const database = resource.dbName === undefined ? '' : normalizeName(resource.dbName)
    if (host !== '' && database !== '') return { canonical_key: `database:${host}/${database}`, identity: 'strong' }

    const normalized = normalizeName(unit.name)
    if (unit.key.startsWith('third-party:')) {
        return { canonical_key: normalized === '' ? unit.key : `third-party:${normalized}`, identity: 'strong' }
    }
    if (normalized === '') return { canonical_key: unit.key, identity: 'weak' }
    return {
        canonical_key: `service:${normalized}`,
        identity: GENERIC_NAMES.includes(normalized) ? 'weak' : 'strong',
    }
}
