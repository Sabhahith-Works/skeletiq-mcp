/**
 * Reads Serverless Framework configs and AWS SAM or CloudFormation templates. Each function is a
 * service; queues, topics, tables, buckets and the other resources a template declares are units.
 * A function triggered by a resource the template names gets a declared connection from the
 * function to that resource. A trigger the template does not tie to one of its resources is a
 * signal only. In a SAM or CloudFormation template a function is also connected to each resource its
 * environment variables or its access policies refer to, and to the topic or bucket whose
 * subscription or notification names it, as for a trigger. A topic is connected to the queue it
 * delivers to, a queue to its dead-letter queue and a bucket to the topic or queue it notifies.
 * Turned-on tracing connects a function to AWS X-Ray, and a policy action of a hosted API
 * (`comprehend:...`) to that API. CDK, Pulumi and Terraform-defined functions are not read here.
 */

import path from 'node:path'

import { ParseError, parseYamlDocuments } from '../parsers.js'
import type { ParsedYaml } from '../parsers.js'
import { thirdPartyUnit } from '../rules/third-party.js'
import type { LineRef, ScanConnection, ScanSignal, ScanUnit, UnitKind } from '../types.js'
import { emptyResult, errorCode, isRecord, keyedLines, wholeToken } from './reader.js'
import type { Reader, ReaderResult } from './reader.js'

const SOURCE = 'serverless'

export const isServerlessFile = (rel: string) => /(^|\/)(serverless\.ya?ml|template\.ya?ml|samconfig\.toml)$/.test(rel)

interface TypeRule {
    kind: UnitKind
    technology: string
    /** The property that holds the resource's own name, when it has one. */
    nameProperty?: string
}

const RESOURCE_TYPES: Record<string, TypeRule> = {
    'AWS::Serverless::Function': { kind: 'service', technology: 'AWS Lambda', nameProperty: 'FunctionName' },
    'AWS::Lambda::Function': { kind: 'service', technology: 'AWS Lambda', nameProperty: 'FunctionName' },
    'AWS::SQS::Queue': { kind: 'queue', technology: 'Amazon SQS', nameProperty: 'QueueName' },
    'AWS::SNS::Topic': { kind: 'queue', technology: 'Amazon SNS', nameProperty: 'TopicName' },
    'AWS::DynamoDB::Table': { kind: 'database', technology: 'Amazon DynamoDB', nameProperty: 'TableName' },
    'AWS::Serverless::SimpleTable': { kind: 'database', technology: 'Amazon DynamoDB', nameProperty: 'TableName' },
    'AWS::RDS::DBInstance': { kind: 'database', technology: 'Amazon RDS', nameProperty: 'DBInstanceIdentifier' },
    'AWS::RDS::DBCluster': { kind: 'database', technology: 'Amazon Aurora', nameProperty: 'DBClusterIdentifier' },
    'AWS::S3::Bucket': { kind: 'storage', technology: 'Amazon S3', nameProperty: 'BucketName' },
    'AWS::Serverless::Api': { kind: 'gateway', technology: 'API Gateway' },
    'AWS::ApiGateway::RestApi': { kind: 'gateway', technology: 'API Gateway', nameProperty: 'Name' },
}

const ELASTICACHE: TypeRule = { kind: 'cache', technology: 'Amazon ElastiCache' }

/** SAM event type to the property that names the event's source resource. */
const SAM_EVENT_SOURCE: Record<string, string> = { SQS: 'Queue', SNS: 'Topic', S3: 'Bucket', DynamoDB: 'Stream' }

/** The prefix of an IAM action that belongs to one hosted API, to the service it names. */
const ACTION_PROVIDERS: Record<string, string> = { xray: 'AWS X-Ray', comprehend: 'Amazon Comprehend' }

const FUNCTION_TYPES = ['AWS::Serverless::Function', 'AWS::Lambda::Function']

const SERVERLESS_EVENTS = ['sqs', 'sns', 's3', 'stream']

function ruleFor(type: unknown): TypeRule | null {
    if (typeof type !== 'string') return null
    const rule = RESOURCE_TYPES[type]
    if (rule) return rule
    return type.startsWith('AWS::ElastiCache::') ? ELASTICACHE : null
}

function isCloudFormation(value: Record<string, unknown>): boolean {
    if (value.AWSTemplateFormatVersion !== undefined) return true
    const transform = value.Transform
    const names = Array.isArray(transform) ? transform : [transform]
    return names.some((name) => typeof name === 'string' && name.startsWith('AWS::Serverless-'))
}

/** The logical id a `Ref` or `Fn::GetAtt` value points at, or null for anything else. */
function referencedId(value: unknown): string | null {
    if (!isRecord(value)) return null
    if (typeof value.Ref === 'string') return value.Ref
    const getAtt = value['Fn::GetAtt']
    if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') return getAtt[0]
    return null
}

/** Every logical id a value refers to, at any depth: `Ref`, `Fn::GetAtt` and the `${Id}` of `Fn::Sub`. */
function referencedIds(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(referencedIds)
    if (!isRecord(value)) return []
    const id = referencedId(value)
    if (id !== null) return [id]
    const ids: string[] = []
    for (const [key, item] of Object.entries(value)) {
        const text = key !== 'Fn::Sub' ? null : Array.isArray(item) ? item[0] : item
        if (typeof text === 'string') for (const match of text.matchAll(/\$\{([A-Za-z0-9]+)(?:\.[^}]*)?\}/g)) ids.push(match[1] ?? '')
        ids.push(...referencedIds(item))
    }
    return ids
}

/** The actions an IAM policy value lists, at any depth. */
function actionsOf(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(actionsOf)
    if (!isRecord(value)) return []
    const own = [value.Action].flat().filter((action): action is string => typeof action === 'string')
    return [...own, ...Object.values(value).flatMap(actionsOf)]
}

/** The value as a name, or null when it is empty, not a string, or holds a `${...}` expression. */
function literal(value: unknown): string | null {
    return typeof value === 'string' && value !== '' && !value.includes('${') ? value : null
}

class Collector {
    readonly result: ReaderResult = emptyResult()
    private readonly seen = new Set<string>()

    constructor(
        private readonly file: string,
        private readonly doc: ParsedYaml,
        private readonly textLines: string[],
    ) {}

    /** The span of the block at `keyPath`, widened upward to its key line when it has one. */
    keyed(keyPath: string[]): LineRef {
        return keyedLines(this.file, this.doc, keyPath, this.textLines) ?? this.lines(keyPath)
    }

    lines(keyPath: (string | number)[]): LineRef {
        const span = this.doc.linesOf(keyPath) ?? this.doc.linesOf([]) ?? { start_line: 1, end_line: 1 }
        return { path: this.file, ...span }
    }

    unit(key: string, rule: TypeRule, name: string, evidence: LineRef): ScanUnit {
        const unit: ScanUnit = {
            key,
            canonical_key: key,
            identity: 'weak',
            kind: rule.kind,
            name,
            technology: rule.technology,
            state: 'declared',
            source: SOURCE,
            evidence: [evidence],
        }
        this.result.units.push(unit)
        return unit
    }

    connect(from: string, to: string, evidence: LineRef, token: string): void {
        const key = `${from}->${to}`
        if (this.seen.has(key)) return
        this.seen.add(key)
        const connection: ScanConnection = { key, source: from, target: to, protocol: null, evidence: [{ ...evidence, match: { token, in: 'lines' } }] }
        this.result.connections.push(connection)
    }

    /** An outside service and the connection to it. */
    provider(from: string, name: string, evidence: LineRef, token: string): void {
        const unit = thirdPartyUnit(name, SOURCE, { ...evidence, match: { token, in: 'lines' } })
        this.result.units.push(unit)
        this.connect(from, unit.key, evidence, token)
    }

    signal(from: string, name: string, evidence: LineRef): void {
        const key = `signal:${from}:${name}`
        if (this.seen.has(key)) return
        this.seen.add(key)
        const signal: ScanSignal = { key, from, kind: 'dependency', name, hint: null, evidence: [evidence] }
        this.result.signals.push(signal)
    }
}

/** Units for the typed resources under `resources`, and the logical id to unit key map. */
function readResources(collector: Collector, file: string, resources: Record<string, unknown>, base: string[]) {
    const keyOf = new Map<string, string>()
    for (const [id, body] of Object.entries(resources)) {
        if (!isRecord(body)) continue
        const rule = ruleFor(body.Type)
        if (!rule) continue
        const properties = isRecord(body.Properties) ? body.Properties : {}
        const named = rule.nameProperty ? literal(properties[rule.nameProperty]) : null
        const key = `${SOURCE}:${file}:Resources.${id}`
        collector.unit(key, rule, named ?? id, collector.keyed([...base, id]))
        keyOf.set(id, key)
    }
    return keyOf
}

function readSamEvents(collector: Collector, resources: Record<string, unknown>, keyOf: Map<string, string>): void {
    for (const [id, body] of Object.entries(resources)) {
        const from = keyOf.get(id)
        if (!from || !isRecord(body)) continue
        if (body.Type !== 'AWS::Serverless::Function') continue
        const properties = isRecord(body.Properties) ? body.Properties : {}
        const events = properties.Events
        if (!isRecord(events)) continue
        for (const [eventName, event] of Object.entries(events)) {
            if (!isRecord(event) || typeof event.Type !== 'string') continue
            const field = SAM_EVENT_SOURCE[event.Type]
            if (!field) continue
            const eventProperties = isRecord(event.Properties) ? event.Properties : {}
            const evidence = collector.lines(['Resources', id, 'Properties', 'Events', eventName])
            const target = referencedId(eventProperties[field])
            const targetKey = target === null ? undefined : keyOf.get(target)
            if (targetKey && target !== null) collector.connect(from, targetKey, evidence, target)
            else collector.signal(from, `${event.Type}:${eventName}`, evidence)
        }
    }
}

/** The line of the first of `lines` (inclusive span) that holds `token` as a whole word, or the span itself. */
function lineOfToken(textLines: string[], span: LineRef, token: string): LineRef {
    const pattern = wholeToken(token)
    for (let line = span.start_line; line <= span.end_line; line++) {
        if (pattern.test(textLines[line - 1] ?? '')) return { path: span.path, start_line: line, end_line: line }
    }
    return span
}

/** The connections a template states outside a function's events. A function that a topic or bucket names as its receiver is the source of that connection. */
function readReferences(collector: Collector, textLines: string[], resources: Record<string, unknown>, keyOf: Map<string, string>): void {
    const isFunction = (id: string): boolean => {
        const body = resources[id]
        return isRecord(body) && FUNCTION_TYPES.includes(String(body.Type))
    }
    for (const [id, body] of Object.entries(resources)) {
        if (!isRecord(body) || !isRecord(body.Properties)) continue
        const properties = body.Properties
        const connectAll = (from: string | undefined, keys: string[], delivers = false) => {
            if (!from) return
            let value: unknown = properties
            for (const key of keys) value = isRecord(value) ? value[key] : undefined
            for (const target of referencedIds(value)) {
                const to = keyOf.get(target)
                if (!to || to === from) continue
                const evidence = lineOfToken(textLines, collector.lines(['Resources', id, 'Properties', ...keys]), target)
                if (delivers && isFunction(target)) collector.connect(to, from, evidence, target)
                else collector.connect(from, to, evidence, target)
            }
        }
        const from = keyOf.get(id)
        if (from && isFunction(id)) {
            connectAll(from, ['Environment', 'Variables'])
            connectAll(from, ['Policies'])
            const provider = (name: string, keys: string[], token: string) =>
                collector.provider(from, name, lineOfToken(textLines, collector.lines(['Resources', id, 'Properties', ...keys]), token), token)
            if (properties.Tracing === 'Active') provider('AWS X-Ray', ['Tracing'], 'Active')
            for (const action of actionsOf(properties.Policies)) {
                const name = ACTION_PROVIDERS[action.split(':')[0]?.toLowerCase() ?? '']
                if (name !== undefined) provider(name, ['Policies'], action)
            }
        } else if (body.Type === 'AWS::SNS::Subscription') {
            const topic = referencedId(properties.TopicArn)
            if (topic !== null) connectAll(keyOf.get(topic), ['Endpoint'], true)
        } else if (body.Type === 'AWS::SNS::Topic') {
            connectAll(from, ['Subscription'], true)
        } else if (body.Type === 'AWS::SQS::Queue') {
            connectAll(from, ['RedrivePolicy'])
        } else if (body.Type === 'AWS::S3::Bucket') {
            connectAll(from, ['NotificationConfiguration'], true)
        }
    }
}

function nameOf(service: unknown): string | null {
    if (typeof service === 'string' && service !== '') return service
    if (isRecord(service) && typeof service.name === 'string' && service.name !== '') return service.name
    return null
}

function readServerlessConfig(collector: Collector, file: string, value: Record<string, unknown>, service: string): void {
    const resources = isRecord(value.resources) && isRecord(value.resources.Resources) ? value.resources.Resources : {}
    const keyOf = readResources(collector, file, resources, ['resources', 'Resources'])
    const functions = isRecord(value.functions) ? value.functions : {}
    const functionRule: TypeRule = { kind: 'service', technology: 'AWS Lambda' }
    let gateway: string | null = null

    for (const [name, body] of Object.entries(functions)) {
        const from = `${SOURCE}:${file}:functions.${name}`
        collector.unit(from, functionRule, name, collector.keyed(['functions', name]))
        const events = isRecord(body) && Array.isArray(body.events) ? body.events : []
        events.forEach((event, index) => {
            if (!isRecord(event)) return
            const evidence = collector.lines(['functions', name, 'events', index])
            if (event.http !== undefined || event.httpApi !== undefined) {
                if (gateway === null) {
                    gateway = `${SOURCE}:${file}:gateway`
                    const token = event.http !== undefined ? 'http' : 'httpApi'
                    const gatewayName = literal(service) === null ? 'API Gateway' : `${service} API`
                    collector.unit(gateway, { kind: 'gateway', technology: 'API Gateway' }, gatewayName, {
                        ...evidence,
                        match: { token, in: 'lines' },
                    })
                }
                return
            }
            for (const type of SERVERLESS_EVENTS) {
                if (event[type] === undefined) continue
                const spec = event[type]
                const record = isRecord(spec) && referencedId(spec) === null ? spec : null
                let named: unknown = spec
                if (record) {
                    if (type === 's3') named = record.bucket
                    else if (type === 'sns') named = record.arn !== undefined ? record.arn : record.topicName
                    else named = record.arn
                }
                const id = referencedId(named)
                const targetKey = id === null ? undefined : keyOf.get(id)
                const nameText = literal(named)
                if (targetKey && id !== null) {
                    collector.connect(from, targetKey, evidence, id)
                } else if (id === null && nameText !== null && !nameText.startsWith('arn:') && (type === 's3' || type === 'sns')) {
                    const kind = type === 's3' ? 'storage' : 'queue'
                    const targetName = `${SOURCE}:${file}:${type}.${nameText}`
                    if (!collector.result.units.some((unit) => unit.key === targetName)) {
                        collector.unit(
                            targetName,
                            { kind, technology: type === 's3' ? 'Amazon S3' : 'Amazon SNS' },
                            nameText,
                            evidence,
                        )
                    }
                    collector.connect(from, targetName, evidence, nameText)
                } else {
                    collector.signal(from, `${type}:${index}`, evidence)
                }
            }
        })
    }
}

export const readServerless: Reader = async (files, read) => {
    const result: ReaderResult = emptyResult()
    for (const file of files) {
        if (!isServerlessFile(file.path) || file.path.endsWith('.toml')) continue
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            const isServerlessName = /^serverless\.ya?ml$/.test(path.posix.basename(file.path))
            if (!isServerlessName && !/^AWSTemplateFormatVersion\s*:/m.test(text) && !text.includes('AWS::Serverless-')) continue
            const textLines = text.split(/\r?\n/)
            let docs: ParsedYaml[]
            try {
                docs = parseYamlDocuments(text, { cloudFormationTags: true })
            } catch (error) {
                if (error instanceof ParseError) {
                    result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
                    continue
                }
                throw error
            }
            for (const doc of docs) {
                const value = doc.value
                if (!isRecord(value)) continue
                const collector = new Collector(file.path, doc, textLines)
                if (isCloudFormation(value)) {
                    const resources = isRecord(value.Resources) ? value.Resources : null
                    if (!resources) continue
                    const keyOf = readResources(collector, file.path, resources, ['Resources'])
                    readSamEvents(collector, resources, keyOf)
                    readReferences(collector, textLines, resources, keyOf)
                } else if (isServerlessName) {
                    const service = nameOf(value.service)
                    if (service === null || (!isRecord(value.functions) && !isRecord(value.provider))) continue
                    readServerlessConfig(collector, file.path, value, service)
                } else {
                    continue
                }
                result.units.push(...collector.result.units)
                result.connections.push(...collector.result.connections)
                result.signals.push(...collector.result.signals)
            }
        } catch (error) {
            result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
        }
    }
    return result
}
