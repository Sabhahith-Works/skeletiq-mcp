/**
 * What a local scan adds to a drift report: the parts it found, the running parts it no longer
 * finds, and the declared units the design does not hold.
 */

import { READ_ERROR_REASONS } from './limits.js'
import { normalizeName } from './keys.js'
import type { FactSheet, ScanUnit } from './types.js'

/** The caps the API puts on a drift report's extras. */
export const MAX_DRIFT_EXTRA_COMPONENTS = 200
export const MAX_DRIFT_EXTRA_CONNECTIONS = 500
/** The API's limits on a reported extra's name, technology and protocol. */
const EXTRA_TEXT_MAX = 255
const EXTRA_PROTOCOL_MAX = 64
const clip = (value: string, max: number) => value.slice(0, max)

export interface DriftDesignComponent {
    id: string
    name: string
    lifecycle?: string | null | undefined
    scan_keys?: string[] | null | undefined
}

export interface DriftDesignConnection {
    source: string
    target: string
}

export interface DriftDesign {
    components: DriftDesignComponent[]
    connections: DriftDesignConnection[]
}

/**
 * The ids of the components whose scan keys name this repo, or null when the design has no part from
 * any scan, has parts from only this repo, or has no part from this repo.
 */
export function defaultCovers(design: DriftDesign, repoKey: string): string[] | null {
    const prefix = `${repoKey}#`
    const own: string[] = []
    let scanned = 0
    let foreign = false
    for (const component of design.components) {
        const keys = component.scan_keys ?? []
        if (keys.length === 0) continue
        scanned += 1
        if (keys.some((key) => key.startsWith(prefix))) own.push(component.id)
        if (keys.some((key) => !key.startsWith(prefix))) foreign = true
    }
    if (scanned === 0 || !foreign || own.length === 0) return null
    return own
}

export interface ScanExtraComponent {
    name: string
    type: string
    technology?: string
    found_by: 'scan'
}

export interface ScanExtraConnection {
    source: string
    target: string
    protocol?: string
    found_by: 'scan'
}

export type ScanWithheld = 'cut_short' | 'unread_files'

export interface ScanDriftResult {
    extra_components: ScanExtraComponent[]
    extra_connections: ScanExtraConnection[]
    /** The first cited file of each extra, in the same order. Local: never sent. */
    extra_component_paths: (string | null)[]
    extra_connection_paths: (string | null)[]
    scan_found: string[]
    /** Null when the scan could not judge which parts are gone: see `scan_withheld`. */
    scan_missing: string[] | null
    scan_commit: string | null
    scan_withheld: ScanWithheld | null
}

const isThirdParty = (unit: ScanUnit) => unit.key.startsWith('third-party:')
const isExisting = (component: DriftDesignComponent) => component.lifecycle === 'existing'
const isNew = (component: DriftDesignComponent) => component.lifecycle == null || component.lifecycle === 'new'

function withheldCause(sheet: FactSheet): ScanWithheld | null {
    if (sheet.truncated) return 'cut_short'
    const unread = READ_ERROR_REASONS.some((reason) => (sheet.skipped_counts[reason] ?? 0) > 0)
    return unread ? 'unread_files' : null
}

export function scanForDrift(sheet: FactSheet, design: DriftDesign): ScanDriftResult {
    const prefix = `${sheet.repo.key}#`
    const ownKey = (unit: ScanUnit) => `${prefix}${unit.key}`

    const byKey = new Map<string, ScanUnit>()
    const byName = new Map<string, ScanUnit>()
    for (const unit of sheet.units) {
        byKey.set(ownKey(unit), unit)
        const name = normalizeName(unit.name)
        if (name !== '' && !byName.has(name)) byName.set(name, unit)
    }

    const unitOf = new Map<string, ScanUnit>()
    for (const component of design.components) {
        const keys = component.scan_keys ?? []
        const byScanKey = keys.map((key) => byKey.get(key)).find((unit) => unit !== undefined)
        const name = normalizeName(component.name)
        const otherRepoOnly = keys.length > 0 && !keys.some((key) => key.startsWith(prefix))
        const unit = byScanKey ?? (name === '' || otherRepoOnly ? undefined : byName.get(name))
        if (unit !== undefined) unitOf.set(component.id, unit)
    }
    const matchedUnits = new Set<string>([...unitOf.values()].map((unit) => unit.key))

    const extraComponents: ScanExtraComponent[] = []
    const extraComponentPaths: (string | null)[] = []
    const extraUnitNames = new Map<string, string>()
    for (const unit of sheet.units) {
        if (unit.state !== 'declared' || isThirdParty(unit) || matchedUnits.has(unit.key)) continue
        extraComponents.push({
            name: clip(unit.name, EXTRA_TEXT_MAX),
            type: unit.kind,
            ...(unit.technology === null ? {} : { technology: clip(unit.technology, EXTRA_TEXT_MAX) }),
            found_by: 'scan',
        })
        extraComponentPaths.push(unit.evidence[0]?.path ?? null)
        extraUnitNames.set(unit.key, unit.name)
    }

    const componentById = new Map(design.components.map((component) => [component.id, component]))
    const endpointOf = (ref: string): string | undefined => componentById.get(ref)?.id
    const designEdges = new Set<string>()
    for (const edge of design.connections) {
        const source = endpointOf(edge.source)
        const target = endpointOf(edge.target)
        if (source !== undefined && target !== undefined) designEdges.add(`${source}\u0000${target}`)
    }
    const componentIdsOfUnit = new Map<string, string[]>()
    const addId = (unit: ScanUnit, id: string) => {
        const ids = componentIdsOfUnit.get(unit.key) ?? []
        ids.push(id)
        componentIdsOfUnit.set(unit.key, ids)
    }
    const matchedByKey = (component: DriftDesignComponent) =>
        (component.scan_keys ?? []).some((key) => byKey.has(key))
    for (const component of design.components) {
        const unit = unitOf.get(component.id)
        if (unit !== undefined && matchedByKey(component)) addId(unit, component.id)
    }
    for (const component of design.components) {
        const unit = unitOf.get(component.id)
        if (unit !== undefined && !matchedByKey(component)) addId(unit, component.id)
    }
    const unitsByKey = new Map(sheet.units.map((unit) => [unit.key, unit]))

    const extraConnections: ScanExtraConnection[] = []
    const extraConnectionPaths: (string | null)[] = []
    for (const connection of sheet.connections) {
        const from = unitsByKey.get(connection.source)
        const to = unitsByKey.get(connection.target)
        if (from === undefined || to === undefined) continue
        const fromIds = componentIdsOfUnit.get(from.key) ?? []
        const toIds = componentIdsOfUnit.get(to.key) ?? []
        if (fromIds.some((fromId) => toIds.some((toId) => designEdges.has(`${fromId}\u0000${toId}`)))) continue
        const fromId = fromIds[0]
        const toId = toIds[0]
        const named = (unit: ScanUnit, id: string | undefined): string | null => {
            if (id !== undefined) return clip(componentById.get(id)?.name ?? unit.name, EXTRA_TEXT_MAX)
            return extraUnitNames.has(unit.key) ? clip(unit.name, EXTRA_TEXT_MAX) : null
        }
        const source = named(from, fromId)
        const target = named(to, toId)
        if (source === null || target === null) continue
        extraConnections.push({
            source,
            target,
            ...(connection.protocol === null ? {} : { protocol: clip(connection.protocol, EXTRA_PROTOCOL_MAX) }),
            found_by: 'scan',
        })
        extraConnectionPaths.push(connection.evidence[0]?.path ?? null)
    }

    const scanFound = design.components.filter((c) => isNew(c) && unitOf.has(c.id)).map((c) => c.id)

    const withheld = withheldCause(sheet)
    let scanMissing: string[] | null = null
    if (withheld === null) {
        scanMissing = design.components
            .filter((component) => {
                if (!isExisting(component) || unitOf.has(component.id)) return false
                const keys = component.scan_keys ?? []
                const own = keys.some((key) => key.startsWith(prefix))
                const other = keys.some((key) => !key.startsWith(prefix))
                return own && !other
            })
            .map((component) => component.id)
    }

    return {
        extra_components: extraComponents,
        extra_connections: extraConnections,
        extra_component_paths: extraComponentPaths,
        extra_connection_paths: extraConnectionPaths,
        scan_found: scanFound,
        scan_missing: scanMissing,
        scan_commit: sheet.repo.commit,
        scan_withheld: withheld,
    }
}
