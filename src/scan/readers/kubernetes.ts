/**
 * Reads Kubernetes manifests: one unit per workload, keyed by kind, namespace and name. A Service
 * joins the workload its selector picks instead of adding a unit; an Ingress becomes a gateway.
 * Only environment variable names are kept, never their values.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ParsedYaml } from '../parsers.js'
import type { LineRef, ScanUnit } from '../types.js'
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
                }

                if (WORKLOADS.has(kind)) {
                    const template = dig(value, podSpecPath(kind))
                    const containers = containersOf(template)
                    for (const container of containers) {
                        const env = container.env
                        if (!Array.isArray(env)) continue
                        for (const item of env) {
                            if (isRecord(item) && typeof item.name === 'string') fileEnvNames.add(item.name)
                        }
                    }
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

    for (const service of services) {
        const selector = service.selector ?? {}
        const entries = Object.entries(selector)
        if (entries.length === 0) continue
        for (const workload of workloads) {
            if (workload.namespace !== service.namespace || !workload.unit) continue
            if (entries.every(([k, v]) => workload.labels[k] === v)) workload.unit.evidence.push(service.lines)
        }
    }
    for (const workload of workloads) {
        if (workload.unit) result.units.push(workload.unit)
    }
    result.envNames = [...envNames]
    return result
}
