/**
 * Reads Kubernetes manifests: one unit per workload, keyed by kind, namespace and name. A Service
 * joins the workload its selector picks instead of adding a unit; an Ingress becomes a gateway.
 * Only environment variable names are kept, never their values; a value that names another Service
 * or workload in the scan makes a signal carrying the variable name and that name only.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ParsedYaml } from '../parsers.js'
import type { LineRef, ScanSignal, ScanUnit } from '../types.js'
import { classifyImage, commandText, isHelper } from '../rules/technologies.js'
import { emptyResult, errorCode, imageName, isRecord, usesTemplate } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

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
    /** Literal env values, held only to match them against service names; they are never stored in the result. */
    envValues: { name: string; value: string; lines: LineRef }[]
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
function templatedValues(docs: ParsedYaml[]): unknown[] {
    const values: unknown[] = []
    for (const doc of docs) {
        const value = doc.value
        if (!isRecord(value)) continue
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

/** The hosts a value names: URL authorities without credentials or ports, and bare `host:port` tokens. */
function hostsIn(value: string): string[] {
    const hosts: string[] = []
    const bare = value.replace(/:\/\/((?:(?!,[a-z][\w+.-]*:\/\/)[^/?#\s])*)/gi, (_match, authority: string) => {
        const afterCredentials = authority.slice(authority.lastIndexOf('@') + 1)
        for (const part of afterCredentials.split(',')) {
            const host = part.replace(/:\d*$/, '')
            if (host !== '') hosts.push(host.toLowerCase())
        }
        return ' '
    })
    const withoutCredentials = bare.replace(/(?<![\w.%+-])[\w.%+-]+:[^\s@/,]*@/g, ' ')
    for (const match of withoutCredentials.matchAll(/(?<![\w.@-])([A-Za-z0-9][\w.-]*):\d+/g)) {
        if (match[1]) hosts.push(match[1].toLowerCase())
    }
    return hosts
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
            if (usesTemplate(templatedValues(docs), text)) {
                result.skipped.push({ path: file.path, reason: 'unrendered' })
                continue
            }
            for (const doc of docs) {
                const value = doc.value
                if (!isRecord(value)) continue
                const kind = value.kind
                if (typeof value.apiVersion !== 'string' || typeof kind !== 'string' || !KINDS.has(kind)) continue
                const metadata = isRecord(value.metadata) ? value.metadata : {}
                if (typeof metadata.name !== 'string' || metadata.name === '') continue
                const namespace = typeof metadata.namespace === 'string' && metadata.namespace !== '' ? metadata.namespace : 'default'
                const span = doc.linesOf([])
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
                    envValues: [],
                }

                if (WORKLOADS.has(kind)) {
                    const template = dig(value, podSpecPath(kind))
                    const containers = containersOf(template)
                    const podPath = podSpecPath(kind)
                    containers.forEach((container, containerIndex) => {
                        const env = container.env
                        if (!Array.isArray(env)) return
                        env.forEach((item, envIndex) => {
                            if (!isRecord(item) || typeof item.name !== 'string') return
                            fileEnvNames.add(item.name)
                            if (typeof item.value !== 'string') return
                            const at = doc.linesOf([...podPath, 'spec', 'containers', containerIndex, 'env', envIndex])
                            if (!at) return
                            pending.envValues.push({
                                name: item.name,
                                value: item.value,
                                lines: { path: file.path, start_line: at.start_line, end_line: at.end_line },
                            })
                        })
                    })
                    const key = `k8s:${kind}/${namespace}/${metadata.name}`
                    const firstImage = containers[0]?.image
                    const first = containers[0]
                    const command = [commandText(first?.command), commandText(first?.args)].filter((part) => part !== null)
                    const image = typeof firstImage === 'string' ? classifyImage(firstImage) : null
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
    for (const service of services) {
        const selector = service.selector ?? {}
        const entries = Object.entries(selector)
        if (entries.length === 0) continue
        for (const workload of workloads) {
            if (workload.namespace !== service.namespace || !workload.unit) continue
            if (!entries.every(([k, v]) => workload.labels[k] === v)) continue
            workload.unit.evidence.push(service.lines)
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
    for (const workload of workloads) {
        if (!workload.unit) continue
        result.units.push(workload.unit)
        const seen = new Set<string>()
        for (const entry of workload.envValues) {
            const hosts = hostsIn(entry.value)
            if (hosts.length === 0) continue
            const candidates = new Set<number>()
            for (const host of hosts) {
                for (const index of byName.get(host) ?? []) candidates.add(index)
                for (const index of byName.get(host.split('.')[0] ?? '') ?? []) candidates.add(index)
            }
            for (const index of [...candidates].sort((x, y) => x - y)) {
                const targetEntry = targets[index]
                if (!targetEntry) continue
                const target = targetEntry.name
                if (target === workload.name && targetEntry.namespace === workload.namespace) continue
                if (targetEntry.namespace === workload.namespace && servedBy.get(workload)?.has(target)) continue
                const allowBare =
                    targetEntry.namespace === workload.namespace || !inNamespace.has(`${workload.namespace}/${target}`)
                if (!valueNames(hosts, target, targetEntry.namespace, allowBare)) continue
                const key = `signal:${workload.unit.key}:env_value:${entry.name}:${target}`
                if (seen.has(key)) continue
                seen.add(key)
                const signal: ScanSignal = {
                    key,
                    from: workload.unit.key,
                    kind: 'env_value',
                    name: entry.name,
                    hint: target,
                    evidence: [{ ...entry.lines, match: { token: entry.name, in: 'lines' } }],
                }
                result.signals.push(signal)
            }
        }
    }
    result.envNames = [...envNames]
    return result
}
