/**
 * Reads Kubernetes manifests: one unit per workload, keyed by kind, namespace and name. A Service
 * joins the workload its selector picks instead of adding a unit; an Ingress becomes a gateway.
 * A workload whose env values, command or arguments name a Service or another workload as a host is
 * connected to that workload, or to each workload the Service selects.
 * Only environment variable names are kept, never their values; a value that names another Service
 * or workload in the scan also makes a signal carrying the variable name and that name only. A
 * variable that names an outside service connects the workload to it.
 *
 * A workload's kind is its first container's image's, or, when the image is not a known one, that of
 * the store its container port is named after (`name: mongo`).
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ParsedYaml } from '../parsers.js'
import type { LineRef, ScanConnection, ScanSignal, ScanUnit, UnitKind } from '../types.js'
import { classifyImage, commandText, isHelper } from '../rules/technologies.js'
import type { Classification } from '../rules/technologies.js'
import { emptyResult, envHosts, envProviders, errorCode, hostsIn, imageName, isRecord, usesTemplate, valueHosts } from './reader.js'
import type { EnvEntry, Reader, ReaderResult } from './reader.js'

const WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job'])
const KINDS = new Set([...WORKLOADS, 'Service', 'Ingress'])
const SOURCE = 'kubernetes'

interface Pending {
    kind: string
    namespace: string
    name: string
    unit: ScanUnit | null
    selector: Record<string, string> | null
    labels: Record<string, string>
    file: string
    lines: LineRef
    /** Variables with their literal values, held only to match them against names; the values are never stored in the result. */
    env: EnvEntry[]
    /** Command and argument text, held only to match it against service names. */
    commands: { text: string; lines: LineRef }[]
}

/** One object of a manifest: a document, or an item of a `kind: List` document. */
interface KubernetesObject {
    value: Record<string, unknown>
    linesOf: ParsedYaml['linesOf']
}

function objectsOf(docs: ParsedYaml[]): KubernetesObject[] {
    return docs.flatMap((doc) => {
        const value = doc.value
        if (!isRecord(value)) return []
        if (value.kind !== 'List' || !Array.isArray(value.items)) return [{ value, linesOf: doc.linesOf }]
        return value.items.flatMap((item, index) => (isRecord(item) ? [{ value: item, linesOf: (at: (string | number)[]) => doc.linesOf(['items', index, ...at]) }] : []))
    })
}

function isManifestFile(rel: string): boolean {
    return /\.ya?ml$/i.test(rel)
}

function isComposeName(rel: string): boolean {
    return /^(docker-)?compose.*\.ya?ml$/i.test(path.posix.basename(rel))
}

function stringMap(value: unknown): Record<string, string> {
    const out: Record<string, string> = {}
    if (!isRecord(value)) return out
    for (const [k, v] of Object.entries(value)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v)
    }
    return out
}

function podSpecPath(kind: string): string[] {
    return kind === 'CronJob' ? ['spec', 'jobTemplate', 'spec', 'template'] : ['spec', 'template']
}

function dig(value: unknown, keys: string[]): unknown {
    let node = value
    for (const key of keys) {
        if (!isRecord(node)) return undefined
        node = node[key]
    }
    return node
}

function containersOf(podTemplate: unknown): Record<string, unknown>[] {
    const containers = dig(podTemplate, ['spec', 'containers'])
    return Array.isArray(containers) ? containers.filter(isRecord) : []
}

/** The values of a manifest the reader uses: kind, name, namespace, images, selector and labels. */
function templatedValues(objects: KubernetesObject[]): unknown[] {
    const values: unknown[] = []
    for (const { value } of objects) {
        const metadata = isRecord(value.metadata) ? value.metadata : {}
        values.push(value.kind, metadata.name, metadata.namespace)
        if (typeof value.kind !== 'string' || !KINDS.has(value.kind)) continue
        const template = dig(value, podSpecPath(value.kind))
        for (const container of containersOf(template)) values.push(container.image)
        values.push(...Object.values(stringMap(dig(template, ['metadata', 'labels']))))
        values.push(...Object.values(stringMap(dig(value, ['spec', 'selector']))))
    }
    return values
}

const STORE_KINDS: ReadonlySet<UnitKind> = new Set(['database', 'cache', 'queue', 'storage'])

/** The store one of a container's ports is named after, or null. */
function portStore(container: Record<string, unknown> | undefined): Classification | null {
    const ports = Array.isArray(container?.ports) ? container.ports : []
    for (const port of ports) {
        const found = isRecord(port) && typeof port.name === 'string' ? classifyImage(port.name) : null
        if (found && STORE_KINDS.has(found.kind)) return found
    }
    return null
}

/** Whether `hosts` name `service` as a whole host: the bare name when `allowBare`, `<name>.<namespace>` or `<name>.<namespace>.svc...`. */
function valueNames(hosts: string[], service: string, namespace: string, allowBare: boolean): boolean {
    const name = service.toLowerCase()
    const qualified = `${name}.${namespace.toLowerCase()}`
    return hosts.some((host) => (allowBare && host === name) || host === qualified || host.startsWith(`${qualified}.svc`))
}

export const readKubernetes: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const envNames = new Set<string>()
    const workloads: Pending[] = []
    const services: Pending[] = []

    for (const file of files) {
        if (!isManifestFile(file.path) || isComposeName(file.path)) continue
        const fileWorkloads: Pending[] = []
        const fileServices: Pending[] = []
        const fileUnits: ScanUnit[] = []
        const fileEnvNames = new Set<string>()
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            if (!/^\s*apiVersion\s*:/m.test(text) || !/^\s*kind\s*:/m.test(text)) continue
            let docs: ParsedYaml[]
            try {
                docs = parseYamlDocuments(text)
            } catch (error) {
                if (error instanceof ParseError) {
                    if (text.includes('{{')) result.skipped.push({ path: file.path, reason: 'unrendered' })
                    else result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                    continue
                }
                throw error
            }
            const objects = objectsOf(docs)
            if (usesTemplate(templatedValues(objects), text)) {
                result.skipped.push({ path: file.path, reason: 'unrendered' })
                continue
            }
            for (const object of objects) {
                const value = object.value
                const kind = value.kind
                if (typeof value.apiVersion !== 'string' || typeof kind !== 'string' || !KINDS.has(kind)) continue
                const metadata = isRecord(value.metadata) ? value.metadata : {}
                if (typeof metadata.name !== 'string' || metadata.name === '') continue
                const namespace = typeof metadata.namespace === 'string' && metadata.namespace !== '' ? metadata.namespace : 'default'
                const span = object.linesOf([])
                if (!span) continue
                const lines: LineRef = { path: file.path, start_line: span.start_line, end_line: span.end_line }
                const pending: Pending = {
                    kind,
                    namespace,
                    name: metadata.name,
                    unit: null,
                    selector: null,
                    labels: {},
                    file: file.path,
                    lines,
                    env: [],
                    commands: [],
                }

                if (WORKLOADS.has(kind)) {
                    const template = dig(value, podSpecPath(kind))
                    const containers = containersOf(template)
                    const podPath = podSpecPath(kind)
                    containers.forEach((container, containerIndex) => {
                        const containerPath = [...podPath, 'spec', 'containers', containerIndex]
                        for (const field of ['command', 'args']) {
                            const commandLine = commandText(container[field])
                            const at = object.linesOf([...containerPath, field])
                            if (commandLine !== null && at) pending.commands.push({ text: commandLine, lines: { path: file.path, ...at } })
                        }
                        const env = container.env
                        if (!Array.isArray(env)) return
                        env.forEach((item, envIndex) => {
                            if (!isRecord(item) || typeof item.name !== 'string') return
                            fileEnvNames.add(item.name)
                            const at = object.linesOf([...containerPath, 'env', envIndex])
                            if (!at) return
                            pending.env.push({ name: item.name, value: typeof item.value === 'string' ? item.value : null, lines: { path: file.path, ...at } })
                        })
                    })
                    const key = `k8s:${kind}/${namespace}/${metadata.name}`
                    const firstImage = containers[0]?.image
                    const first = containers[0]
                    const command = [commandText(first?.command), commandText(first?.args)].filter((part) => part !== null)
                    const image = (typeof firstImage === 'string' ? classifyImage(firstImage) : null) ?? portStore(first)
                    const helper =
                        typeof firstImage === 'string' && isHelper(firstImage, command.length > 0 ? command.join(' ') : null)
                    pending.unit = {
                        key,
                        canonical_key: key,
                        identity: 'weak',
                        kind: helper ? 'service' : (image?.kind ?? 'service'),
                        name: metadata.name,
                        technology: image?.technology ?? imageName(firstImage),
                        state: 'declared',
                        source: SOURCE,
                        evidence: [lines],
                    }
                    pending.labels = stringMap(dig(template, ['metadata', 'labels']))
                    fileWorkloads.push(pending)
                } else if (kind === 'Service') {
                    pending.selector = stringMap(dig(value, ['spec', 'selector']))
                    fileServices.push(pending)
                } else {
                    const className = dig(value, ['spec', 'ingressClassName'])
                    const key = `k8s:${kind}/${namespace}/${metadata.name}`
                    fileUnits.push({
                        key,
                        canonical_key: key,
                        identity: 'weak',
                        kind: 'gateway',
                        name: metadata.name,
                        technology: typeof className === 'string' && className !== '' ? className : null,
                        state: 'declared',
                        source: SOURCE,
                        evidence: [lines],
                    })
                }
            }
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            continue
        }
        workloads.push(...fileWorkloads)
        services.push(...fileServices)
        result.units.push(...fileUnits)
        for (const name of fileEnvNames) envNames.add(name)
    }

    const servedBy = new Map<Pending, Set<string>>()
    const selectedBy = new Map<Pending, Pending[]>()
    for (const service of services) {
        const selector = service.selector ?? {}
        const entries = Object.entries(selector)
        if (entries.length === 0) continue
        for (const workload of workloads) {
            if (workload.namespace !== service.namespace || !workload.unit) continue
            if (!entries.every(([k, v]) => workload.labels[k] === v)) continue
            workload.unit.evidence.push(service.lines)
            selectedBy.set(service, [...(selectedBy.get(service) ?? []), workload])
            const names = servedBy.get(workload) ?? new Set<string>()
            names.add(service.name)
            servedBy.set(workload, names)
        }
    }
    const targets = [...services, ...workloads]
    const byName = new Map<string, number[]>()
    const inNamespace = new Set<string>()
    targets.forEach((target, index) => {
        const lower = target.name.toLowerCase()
        const list = byName.get(lower) ?? []
        list.push(index)
        byName.set(lower, list)
        inNamespace.add(`${target.namespace}/${target.name}`)
    })
    /** The Services and workloads other than `workload` that `hosts` name. */
    const namedBy = (workload: Pending, hosts: string[]): Pending[] => {
        const candidates = new Set<number>()
        for (const host of hosts) {
            for (const index of byName.get(host) ?? []) candidates.add(index)
            for (const index of byName.get(host.split('.')[0] ?? '') ?? []) candidates.add(index)
        }
        return [...candidates]
            .sort((x, y) => x - y)
            .flatMap((index) => {
                const target = targets[index]
                if (!target) return []
                const sameNamespace = target.namespace === workload.namespace
                if (sameNamespace && (target.name === workload.name || servedBy.get(workload)?.has(target.name))) return []
                const allowBare = sameNamespace || !inNamespace.has(`${workload.namespace}/${target.name}`)
                return valueNames(hosts, target.name, target.namespace, allowBare) ? [target] : []
            })
    }
    for (const workload of workloads) {
        const unit = workload.unit
        if (!unit) continue
        result.units.push(unit)
        const seen = new Set<string>()
        const connections = new Map<string, ScanConnection>()
        const connect = (target: Pending, evidence: LineRef) => {
            for (const part of target.unit ? [target] : (selectedBy.get(target) ?? [])) {
                if (!part.unit || part.unit.key === unit.key) continue
                const key = `${unit.key}->${part.unit.key}`
                if (!connections.has(key)) connections.set(key, { key, source: unit.key, target: part.unit.key, protocol: null, evidence: [evidence] })
            }
        }
        for (const entry of workload.env) {
            const evidence: LineRef = { ...entry.lines, match: { token: entry.name, in: 'lines' } }
            for (const target of namedBy(workload, envHosts(entry))) connect(target, evidence)
            for (const target of namedBy(workload, valueHosts(entry))) {
                const key = `signal:${unit.key}:env_value:${entry.name}:${target.name}`
                if (seen.has(key)) continue
                seen.add(key)
                const signal: ScanSignal = { key, from: unit.key, kind: 'env_value', name: entry.name, hint: target.name, evidence: [evidence] }
                result.signals.push(signal)
            }
        }
        for (const command of workload.commands) {
            for (const target of namedBy(workload, hostsIn(command.text))) connect(target, { ...command.lines, match: { token: target.name, in: 'lines' } })
        }
        const providers = envProviders(SOURCE, unit.key, workload.env, (entry) => namedBy(workload, envHosts(entry)).length > 0)
        result.units.push(...providers.units)
        result.connections.push(...connections.values(), ...providers.connections)
    }
    result.envNames = [...envNames]
    return result
}
