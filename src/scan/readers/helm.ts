/**
 * Reads Helm charts: each `Chart.yaml` is one service unit named by the chart, and each of its
 * `dependencies` that names a known image (postgresql, redis, rabbitmq, ...) is a unit of that kind
 * with a connection from the chart. Templates are not rendered and `values.yaml` is not read; the
 * chart's folder is returned as `renderedBy` so its templates are not counted as unrendered.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { LineRef, ScanConnection, ScanUnit } from '../types.js'
import { classifyImage } from '../rules/technologies.js'
import { emptyResult, errorCode, isRecord, usesTemplate } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'helm'

export const isHelmFile = (rel: string) => /(^|\/)Chart\.ya?ml$/.test(rel)

export const readHelm: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    const renderedBy: string[] = []

    for (const file of files) {
        if (!isHelmFile(file.path)) continue
        const units: ScanUnit[] = []
        const connections: ScanConnection[] = []
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            let doc
            try {
                doc = parseYamlDocuments(text)[0]
            } catch (error) {
                if (error instanceof ParseError) {
                    result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                    continue
                }
                throw error
            }
            const chart = doc?.value
            if (!doc || !isRecord(chart)) continue
            if (text.includes('{{') && typeof chart.name !== 'string' && usesTemplate([chart.name], text)) {
                result.skipped.push({ path: file.path, reason: 'unrendered' })
                continue
            }
            if (typeof chart.name !== 'string' || chart.name === '') continue
            const deps = Array.isArray(chart.dependencies) ? chart.dependencies : []
            const used: unknown[] = [chart.name]
            for (const dependency of deps) if (isRecord(dependency)) used.push(dependency.name, dependency.alias)
            if (usesTemplate(used, text)) {
                result.skipped.push({ path: file.path, reason: 'unrendered' })
                continue
            }
            const dir = path.posix.dirname(file.path)
            const span = doc.linesOf([])
            const chartLines: LineRef = span
                ? { path: file.path, start_line: span.start_line, end_line: span.end_line }
                : { path: file.path, start_line: 1, end_line: 1 }
            const chartKey = `helm:${dir}`
            units.push({
                key: chartKey,
                canonical_key: chartKey,
                identity: 'strong',
                kind: 'service',
                name: chart.name,
                technology: 'Helm',
                state: 'declared',
                source: SOURCE,
                evidence: [chartLines],
            })
            const dependencies = Array.isArray(chart.dependencies) ? chart.dependencies : []
            dependencies.forEach((dependency, index) => {
                if (!isRecord(dependency) || typeof dependency.name !== 'string') return
                const found = classifyImage(dependency.name)
                if (!found) return
                const depSpan = doc.linesOf(['dependencies', index])
                if (!depSpan) return
                const lines: LineRef = { path: file.path, start_line: depSpan.start_line, end_line: depSpan.end_line }
                const label = typeof dependency.alias === 'string' && dependency.alias !== '' ? dependency.alias : dependency.name
                const key = `helm:${dir}/${label}`
                units.push({
                    key,
                    canonical_key: key,
                    identity: 'weak',
                    kind: found.kind,
                    name: label,
                    technology: found.technology,
                    state: 'declared',
                    source: SOURCE,
                    evidence: [lines],
                })
                connections.push({ key: `${chartKey}->${key}`, source: chartKey, target: key, protocol: null, evidence: [lines] })
            })
            renderedBy.push(dir)
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            continue
        }
        result.units.push(...units)
        result.connections.push(...connections)
    }
    result.renderedBy = renderedBy
    return result
}
