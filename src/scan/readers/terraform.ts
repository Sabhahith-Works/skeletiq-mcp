/**
 * Reads Terraform files: one unit per `resource` block of a known type. Only literal string
 * attributes are read; variables, locals and modules are not resolved, and no `terraform`
 * process, state file or `.tfvars` file is used. A `name` or `bucket` that is a plain literal
 * gives a strong canonical key; one that is interpolated or computed gives a weak identity.
 *
 * A connection is stated by a reference (`type.label.attribute`) to another unit of the same folder:
 * in the settings a service is given (`SETTINGS`), or in a resource that only ties two others
 * together (`LINKS`: an event source, a subscription, a notification, a gateway route). The part
 * that uses the other is the source, so a function connects to the queue, topic or bucket that
 * triggers it. `depends_on` orders a deployment and states none. A Cloudflare resource that is not a part of its own (a DNS record, a
 * zone) names Cloudflare as an outside service.
 */

import path from 'node:path'

import { canonicalKey } from '../keys.js'
import { thirdPartyUnit } from '../rules/third-party.js'
import type { LineRef, ScanConnection, ScanUnit, UnitKind } from '../types.js'
import { emptyResult, errorCode } from './reader.js'
import type { Reader } from './reader.js'

const SOURCE = 'terraform'

interface ResourceRule {
    kind: UnitKind
    technology: string
    /** The prefix of the canonical key a literal name gives. */
    label: 'topic' | 'queue' | 'bucket' | 'service'
}

const RESOURCES: Record<string, ResourceRule> = {
    aws_db_instance: { kind: 'database', technology: 'Amazon RDS', label: 'service' },
    aws_rds_cluster: { kind: 'database', technology: 'Amazon Aurora', label: 'service' },
    aws_dynamodb_table: { kind: 'database', technology: 'Amazon DynamoDB', label: 'service' },
    aws_sqs_queue: { kind: 'queue', technology: 'Amazon SQS', label: 'queue' },
    aws_sns_topic: { kind: 'queue', technology: 'Amazon SNS', label: 'topic' },
    aws_s3_bucket: { kind: 'storage', technology: 'Amazon S3', label: 'bucket' },
    aws_elasticache_cluster: { kind: 'cache', technology: 'Amazon ElastiCache', label: 'service' },
    aws_lambda_function: { kind: 'service', technology: 'AWS Lambda', label: 'service' },
    aws_ecs_service: { kind: 'service', technology: 'Amazon ECS', label: 'service' },
    google_sql_database_instance: { kind: 'database', technology: 'Cloud SQL', label: 'service' },
    google_pubsub_topic: { kind: 'queue', technology: 'Google Pub/Sub', label: 'topic' },
    google_storage_bucket: { kind: 'storage', technology: 'Google Cloud Storage', label: 'bucket' },
    google_cloud_run_service: { kind: 'service', technology: 'Google Cloud Run', label: 'service' },
    azurerm_postgresql_flexible_server: { kind: 'database', technology: 'PostgreSQL', label: 'service' },
    azurerm_storage_account: { kind: 'storage', technology: 'Azure Storage', label: 'bucket' },
    azurerm_servicebus_queue: { kind: 'queue', technology: 'Azure Service Bus', label: 'queue' },
    aws_instance: { kind: 'service', technology: 'Amazon EC2', label: 'service' },
    google_compute_instance: { kind: 'service', technology: 'Google Compute Engine', label: 'service' },
    azurerm_linux_virtual_machine: { kind: 'service', technology: 'Azure Virtual Machines', label: 'service' },
    azurerm_windows_virtual_machine: { kind: 'service', technology: 'Azure Virtual Machines', label: 'service' },
    oci_core_instance: { kind: 'service', technology: 'Oracle Cloud Compute', label: 'service' },
    oci_containerengine_cluster: { kind: 'service', technology: 'Oracle Kubernetes Engine', label: 'service' },
    oci_database_autonomous_database: { kind: 'database', technology: 'Oracle Autonomous Database', label: 'service' },
    oci_mysql_mysql_db_system: { kind: 'database', technology: 'Oracle MySQL HeatWave', label: 'service' },
    oci_objectstorage_bucket: { kind: 'storage', technology: 'Oracle Object Storage', label: 'bucket' },
    oci_streaming_stream: { kind: 'queue', technology: 'Oracle Streaming', label: 'topic' },
    oci_load_balancer_load_balancer: { kind: 'gateway', technology: 'Oracle Load Balancer', label: 'service' },
    oci_apigateway_gateway: { kind: 'gateway', technology: 'Oracle API Gateway', label: 'service' },
    oci_functions_function: { kind: 'service', technology: 'Oracle Functions', label: 'service' },
    oci_nosql_table: { kind: 'database', technology: 'Oracle NoSQL Database', label: 'service' },
    oci_ons_notification_topic: { kind: 'queue', technology: 'Oracle Notifications', label: 'topic' },
    cloudflare_worker_script: { kind: 'service', technology: 'Cloudflare Workers', label: 'service' },
    cloudflare_workers_script: { kind: 'service', technology: 'Cloudflare Workers', label: 'service' },
    cloudflare_r2_bucket: { kind: 'storage', technology: 'Cloudflare R2', label: 'bucket' },
    cloudflare_d1_database: { kind: 'database', technology: 'Cloudflare D1', label: 'service' },
    cloudflare_workers_kv_namespace: { kind: 'cache', technology: 'Cloudflare Workers KV', label: 'service' },
    cloudflare_queue: { kind: 'queue', technology: 'Cloudflare Queues', label: 'queue' },
    cloudflare_pages_project: { kind: 'service', technology: 'Cloudflare Pages', label: 'service' },
    cloudflare_load_balancer: { kind: 'gateway', technology: 'Cloudflare Load Balancing', label: 'service' },
    aws_eks_cluster: { kind: 'service', technology: 'Amazon EKS', label: 'service' },
    aws_msk_cluster: { kind: 'queue', technology: 'Amazon MSK', label: 'service' },
    aws_opensearch_domain: { kind: 'database', technology: 'Amazon OpenSearch Service', label: 'service' },
    aws_api_gateway_rest_api: { kind: 'gateway', technology: 'Amazon API Gateway', label: 'service' },
    aws_apigatewayv2_api: { kind: 'gateway', technology: 'Amazon API Gateway', label: 'service' },
    aws_cloudfront_distribution: { kind: 'cdn', technology: 'Amazon CloudFront', label: 'service' },
    google_cloud_run_v2_service: { kind: 'service', technology: 'Google Cloud Run', label: 'service' },
    google_cloudfunctions2_function: { kind: 'service', technology: 'Google Cloud Functions', label: 'service' },
    google_bigquery_dataset: { kind: 'database', technology: 'Google BigQuery', label: 'service' },
    google_firestore_database: { kind: 'database', technology: 'Google Firestore', label: 'service' },
    google_redis_instance: { kind: 'cache', technology: 'Google Memorystore', label: 'service' },
    azurerm_linux_web_app: { kind: 'service', technology: 'Azure App Service', label: 'service' },
    azurerm_container_app: { kind: 'service', technology: 'Azure Container Apps', label: 'service' },
    azurerm_function_app: { kind: 'service', technology: 'Azure Functions', label: 'service' },
    azurerm_cosmosdb_account: { kind: 'database', technology: 'Azure Cosmos DB', label: 'service' },
    azurerm_servicebus_namespace: { kind: 'queue', technology: 'Azure Service Bus', label: 'service' },
    azurerm_redis_cache: { kind: 'cache', technology: 'Azure Cache for Redis', label: 'service' },
}

/** The technologies of the resource types that are plain servers. */
export const SERVER_TECHNOLOGIES: ReadonlySet<string> = new Set(
    ['aws_instance', 'google_compute_instance', 'azurerm_linux_virtual_machine', 'azurerm_windows_virtual_machine', 'oci_core_instance'].map((type) => RESOURCES[type]!.technology),
)

/** The top-level arguments and blocks of a service's resource that hold the settings it runs with. */
const SETTINGS = ['config', 'environment', 'app_settings', 'service_config', 'template']

/** The resource types that are functions. */
const FUNCTION_TYPES = ['aws_lambda_function', 'oci_functions_function']

/**
 * Arguments that refer from one unit to another: `[resource type, argument naming the source, argument
 * naming the target]`. An argument of `null` is the resource itself. A topic or bucket is the source
 * of a link to the queue or topic it delivers to; a link from one to a function is turned round, so
 * that the function it triggers is the source.
 */
const LINKS: [type: string, from: string | null, to: string][] = [
    ['aws_lambda_event_source_mapping', 'function_name', 'event_source_arn'],
    ['aws_s3_bucket_notification', 'bucket', 'lambda_function'],
    ['aws_s3_bucket_notification', 'bucket', 'queue'],
    ['aws_s3_bucket_notification', 'bucket', 'topic'],
    ['aws_sns_topic_subscription', 'topic_arn', 'endpoint'],
    ['aws_sqs_queue', null, 'redrive_policy'],
    ['aws_api_gateway_integration', 'rest_api_id', 'uri'],
    ['aws_apigatewayv2_integration', 'api_id', 'integration_uri'],
    ['oci_apigateway_deployment', 'gateway_id', 'specification'],
    ['oci_events_rule', 'condition', 'actions'],
]

const REFERENCE = /\b([a-z][a-z0-9_]*)\.([A-Za-z_][\w-]*)\./g

class UnbalancedError extends Error {
    line: number
    constructor(line: number) {
        super('unbalanced braces')
        this.line = line
    }
}

interface LineInfo {
    /** Brace depth at the start of the line; -1 inside a heredoc body or a heredoc's closing line. */
    depth: number
    text: string
}

interface Block {
    type: string
    label: string
    start: number
    end: number
    attrs: Map<string, { value: string; line: number }>
    headerInterpolated: boolean
    /** References to other resources, under the top-level argument or block they are in. */
    references: { argument: string; type: string; label: string; line: number }[]
}

/** Each line with the brace depth it starts at, tracking strings, interpolations, comments and heredocs. */
function scanLines(source: string): { lines: LineInfo[]; depth: number } {
    const rawLines = source.split(/\r?\n/)
    const lines: LineInfo[] = []
    // 'block' is a `{` of the language; 'interp' is a `${` or `%{` inside a string.
    const stack: ('block' | 'interp')[] = []
    let inString = false
    let inComment = false
    let heredoc: string | null = null

    for (let n = 0; n < rawLines.length; n++) {
        const line = rawLines[n] ?? ''
        if (heredoc !== null) {
            lines.push({ depth: -1, text: line })
            if (line.trim() === heredoc) heredoc = null
            continue
        }
        lines.push({ depth: inComment ? -1 : stack.length, text: line })
        inString = false
        let i = 0
        while (i < line.length) {
            const ch = line[i] ?? ''
            const next = line[i + 1] ?? ''
            if (inComment) {
                if (ch === '*' && next === '/') {
                    inComment = false
                    i += 2
                } else i++
                continue
            }
            if (inString) {
                if (ch === '\\') i += 2
                else if (ch === '"') {
                    inString = false
                    i++
                } else if ((ch === '$' || ch === '%') && next === ch && line[i + 2] === '{') {
                    i += 3
                } else if ((ch === '$' || ch === '%') && next === '{') {
                    stack.push('interp')
                    inString = false
                    i += 2
                } else i++
                continue
            }
            if (ch === '#' || (ch === '/' && next === '/')) break
            if (ch === '/' && next === '*') {
                inComment = true
                i += 2
            } else if (ch === '"') {
                inString = true
                i++
            } else if (ch === '{') {
                stack.push('block')
                i++
            } else if (ch === '}') {
                const top = stack.pop()
                if (top === undefined) throw new UnbalancedError(n + 1)
                if (top === 'interp') inString = true
                i++
            } else if (ch === '<' && next === '<') {
                const match = /^<<-?\s*([A-Za-z_][\w-]*)\s*$/.exec(line.slice(i))
                if (match) {
                    heredoc = match[1] ?? null
                    break
                }
                i += 2
            } else i++
        }
    }
    if (stack.length > 0 || inComment || heredoc !== null) throw new UnbalancedError(rawLines.length)
    return { lines, depth: stack.length }
}

const HEADER = /^\s*resource\s+"([^"]*)"\s+"([^"]*)"\s*\{/

/** The `resource` blocks of a file with their line range and their `name` and `bucket` attribute text. */
function resourceBlocks(source: string): Block[] {
    const { lines } = scanLines(source)
    const blocks: Block[] = []
    let current: Block | null = null
    let argument = ''
    for (let n = 0; n < lines.length; n++) {
        const info = lines[n]
        if (info === undefined) continue
        if (current === null) {
            if (info.depth !== 0) continue
            const match = HEADER.exec(info.text)
            if (match) {
                const type = match[1] ?? ''
                const label = match[2] ?? ''
                current = {
                    type,
                    label,
                    start: n + 1,
                    end: n + 1,
                    attrs: new Map(),
                    headerInterpolated: /[$%]\{/.test(type + label),
                    references: [],
                }
                // A single-line block: the attribute sits between the header's `{` and the closing `}`.
                const rest = info.text.slice(match[0].length)
                const inline = /^\s*(name|bucket)\s*=\s*(.*?)\s*\}\s*$/.exec(rest)
                if (inline) current.attrs.set(inline[1] ?? '', { value: inline[2] ?? '', line: n + 1 })
            }
        } else if (info.depth === 1) {
            const attr = /^\s*(name|bucket)\s*=\s*(.*?)\s*$/.exec(info.text)
            if (attr && !current.attrs.has(attr[1] ?? '')) current.attrs.set(attr[1] ?? '', { value: attr[2] ?? '', line: n + 1 })
        }
        if (current !== null && n + 1 > current.start) {
            if (info.depth === 1) argument = /^\s*([A-Za-z_][\w-]*)/.exec(info.text)?.[1] ?? argument
            if (!/^\s*(#|\/\/)/.test(info.text)) {
                for (const match of info.text.matchAll(REFERENCE)) current.references.push({ argument, type: match[1] ?? '', label: match[2] ?? '', line: n + 1 })
            }
        }
        if (current !== null) {
            const nextDepth = lines[n + 1]?.depth
            const closes = nextDepth === undefined ? true : nextDepth === 0
            if (closes) {
                current.end = n + 1
                blocks.push(current)
                current = null
            }
        }
    }
    return blocks
}

/** The value of a plain double-quoted literal with no template expression or escape; null otherwise. */
function literal(value: string | undefined): string | null {
    if (value === undefined) return null
    const withoutComment = value.replace(/\s+(#|\/\/).*$/, '')
    const match = /^"([^"\\$%]*)"$/.exec(withoutComment)
    const text = match?.[1]?.trim() ?? ''
    return text === '' ? null : text
}

/** A resource block and where it is. */
interface Located {
    block: Block
    path: string
    dir: string
}

const unitKeyOf = (dir: string, type: string, label: string): string => `terraform:${dir === '.' ? '' : `${dir}/`}${type}.${label}`

/** The connections the references of `blocks` state between the units in `kinds`. */
function connectionsOf(blocks: Located[], kinds: ReadonlyMap<string, UnitKind>): ScanConnection[] {
    const found = new Map<string, ScanConnection>()
    for (const { block, path: file, dir } of blocks) {
        const self = unitKeyOf(dir, block.type, block.label)
        const within = (argument: string) =>
            block.references
                .filter((reference) => reference.argument === argument)
                .map((reference) => ({ ...reference, key: unitKeyOf(dir, reference.type, reference.label) }))
                .filter((reference) => kinds.has(reference.key))
        const connect = (source: string, target: { key: string; label: string; line: number }) => {
            const key = `${source}->${target.key}`
            if (source === target.key || found.has(key)) return
            const evidence: LineRef = { path: file, start_line: target.line, end_line: target.line, match: { token: target.label, in: 'lines' } }
            found.set(key, { key, source, target: target.key, protocol: null, evidence: [evidence] })
        }
        if (kinds.get(self) === 'service') {
            for (const argument of SETTINGS) for (const target of within(argument)) connect(self, target)
        }
        for (const [type, from, to] of LINKS) {
            if (type !== block.type) continue
            if (from === null) {
                if (kinds.has(self)) for (const target of within(to)) connect(self, target)
                continue
            }
            for (const source of within(from)) {
                for (const target of within(to)) {
                    const triggers = ['queue', 'storage'].includes(kinds.get(source.key) ?? '') && FUNCTION_TYPES.includes(target.type)
                    if (triggers) connect(target.key, source)
                    else connect(source.key, target)
                }
            }
        }
    }
    return [...found.values()]
}

export const readTerraform: Reader = async (files, read) => {
    const result = emptyResult()
    const located: Located[] = []
    for (const file of files) {
        if (!/\.tf$/i.test(file.path)) continue
        try {
            const text = await read(file.path)
            if (text === null) {
                result.skipped.push({ path: file.path, reason: 'unreadable' })
                continue
            }
            const units: ScanUnit[] = []
            let uncomputable = false
            const dir = path.posix.dirname(file.path)
            const blocks = resourceBlocks(text)
            for (const block of blocks) {
                const rule = RESOURCES[block.type]
                if (rule === undefined) {
                    if (block.type.startsWith('cloudflare_')) {
                        units.push(thirdPartyUnit('Cloudflare', SOURCE, { path: file.path, start_line: block.start, end_line: block.start, match: { token: block.type, in: 'lines' } }))
                    }
                    continue
                }
                if (block.headerInterpolated) {
                    uncomputable = true
                    continue
                }
                const attr = block.attrs.get('name') ?? block.attrs.get('bucket')
                const literalValue = literal(attr?.value)
                // `(default)` is a project's fixed default database name, not a chosen name.
                const value = literalValue === '(default)' ? null : literalValue
                const key = unitKeyOf(dir, block.type, block.label)
                // The citation runs from the header to the attribute that holds the name.
                const end = value === null ? block.start : (attr?.line ?? block.start)
                const evidence = [{ path: file.path, start_line: block.start, end_line: end }]
                const base = { key, kind: rule.kind, technology: rule.technology, state: 'declared' as const, source: SOURCE, evidence }
                if (value === null) {
                    units.push({ ...base, canonical_key: key, identity: 'weak', name: block.label })
                } else {
                    const resource = rule.label === 'service' ? undefined : { [rule.label]: value }
                    units.push({ ...base, name: value, ...canonicalKey({ key, kind: rule.kind, name: value, resource }) })
                }
            }
            if (uncomputable) result.skipped.push({ path: file.path, reason: 'unrendered' })
            result.units.push(...units)
            located.push(...blocks.map((block) => ({ block, path: file.path, dir })))
        } catch (error) {
            if (error instanceof UnbalancedError) {
                result.skipped.push({ path: file.path, reason: 'unparseable', line: error.line })
            } else {
                result.skipped.push({ path: file.path, reason: 'reader_failed', code: errorCode(error) })
            }
        }
    }
    result.connections.push(...connectionsOf(located, new Map(result.units.map((unit) => [unit.key, unit.kind]))))
    return result
}
