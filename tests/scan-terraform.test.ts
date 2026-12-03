import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { READ_ERROR_REASONS } from '../src/scan/limits.js'
import { readTerraform } from '../src/scan/readers/terraform.js'
import { scanRepo } from '../src/scan/scan.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-terraform')

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-tf-'))
    await cp(FIXTURE, root, { recursive: true })
})
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

async function run() {
    const walked = await walkRepo(root)
    return readTerraform(walked.files, (rel) => readRepoFile(root, rel))
}

describe('readTerraform', () => {
    it('gives a literal name a strong canonical key', async () => {
        const result = await run()
        expect(result.units.find((u) => u.key === 'terraform:aws_s3_bucket.assets')).toMatchObject({
            canonical_key: 'bucket:acmeassets',
            identity: 'strong',
            kind: 'storage',
            name: 'acme-assets',
            evidence: [{ path: 'main.tf', start_line: 1, end_line: 2 }],
        })
        expect(result.units.find((u) => u.key === 'terraform:aws_sqs_queue.jobs')).toMatchObject({
            canonical_key: 'queue:acmejobs',
            identity: 'strong',
        })
    })

    it('an interpolated name is weak and adds nothing to skipped', async () => {
        const result = await run()
        const topic = result.units.find((u) => u.key === 'terraform:aws_sns_topic.events')
        expect(topic).toMatchObject({ identity: 'weak', canonical_key: 'terraform:aws_sns_topic.events', name: 'events' })
        expect(result.units.find((u) => u.key === 'terraform:aws_dynamodb_table.sessions')?.identity).toBe('weak')
        expect(result.skipped.filter((s) => (READ_ERROR_REASONS as readonly string[]).includes(s.reason))).toEqual([])
        expect(result.skipped).toEqual([])
    })

    it('a heredoc containing braces does not break block tracking', async () => {
        const result = await run()
        expect(result.units.find((u) => u.key === 'terraform:aws_lambda_function.worker')).toMatchObject({
            name: 'acme-worker',
            evidence: [{ path: 'heredoc.tf', start_line: 1, end_line: 3 }],
        })
        expect(result.units.find((u) => u.key === 'terraform:aws_db_instance.main')).toMatchObject({
            kind: 'database',
            evidence: [{ path: 'heredoc.tf', start_line: 11, end_line: 12 }],
        })
    })

    it('a Firestore database named (default) is weak', async () => {
        await writeFile(path.join(root, 'firestore-default.tf'), 'resource "google_firestore_database" "main" {\n  name = "(default)"\n}\n')
        const result = await run()
        const unit = result.units.find((u) => u.key === 'terraform:google_firestore_database.main')
        expect(unit).toMatchObject({
            identity: 'weak',
            name: 'main',
            canonical_key: 'terraform:google_firestore_database.main',
        })
    })

    it('a module block yields no unit', async () => {
        const result = await run()
        expect(result.units.map((u) => u.key).filter((k) => k.includes('network'))).toEqual([])
        expect(result.units).toHaveLength(12)
    })

    it('never walks the Terraform cache folder', async () => {
        await mkdir(path.join(root, '.terraform', 'modules'), { recursive: true })
        await writeFile(path.join(root, '.terraform', 'modules', 'x.tf'), 'resource "aws_sqs_queue" "hidden" {\n  name = "hidden"\n}\n')
        const result = await run()
        expect(result.units.map((u) => u.name)).not.toContain('hidden')
        expect(result.units).toHaveLength(12)
    })

    it('skips a file with unbalanced braces as unparseable', async () => {
        await writeFile(path.join(root, 'bad.tf'), 'resource "aws_sqs_queue" "q" {\n  name = "q"\n')
        const result = await run()
        expect(result.skipped).toEqual([{ path: 'bad.tf', reason: 'unparseable', line: 3 }])
    })

    it('marks a file whose resource header is interpolated and yields nothing as unrendered', async () => {
        await rm(path.join(root, 'main.tf'))
        await rm(path.join(root, 'interpolated.tf'))
        await rm(path.join(root, 'heredoc.tf'))
        await rm(path.join(root, 'oci.tf'))
        await rm(path.join(root, 'cloudflare.tf'))
        await writeFile(path.join(root, 'odd.tf'), 'resource "aws_sqs_queue" "${var.x}" {\n  name = "q"\n}\n')
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.skipped).toEqual([{ path: 'odd.tf', reason: 'unrendered' }])
    })

    it('a literal generic service name stays weak', async () => {
        await writeFile(path.join(root, 'svc.tf'), 'resource "aws_ecs_service" "svc" {\n  name = "api"\n}\n')
        const result = await run()
        expect(result.units.find((u) => u.key === 'terraform:aws_ecs_service.svc')).toMatchObject({
            canonical_key: 'service:api',
            identity: 'weak',
        })
    })

    it('reads the name of a single-line block', async () => {
        await writeFile(path.join(root, 'one.tf'), 'resource "aws_sqs_queue" "q" { name = "jobs" }\n')
        const result = await run()
        expect(result.units.find((u) => u.key === 'terraform:aws_sqs_queue.q')).toMatchObject({
            canonical_key: 'queue:jobs',
            identity: 'strong',
            evidence: [{ path: 'one.tf', start_line: 1, end_line: 1 }],
        })
    })

    it('cites only up to the name for a block longer than the citation limit', async () => {
        const body = Array.from({ length: 300 }, (_, i) => `    line${i}`).join('\n')
        await writeFile(path.join(root, 'big.tf'), `resource "aws_sqs_queue" "big" {\n  name = "big-q"\n  policy = <<EOT\n${body}\nEOT\n}\n`)
        const result = await run()
        expect(result.units.find((u) => u.key === 'terraform:aws_sqs_queue.big')?.evidence).toEqual([
            { path: 'big.tf', start_line: 1, end_line: 2 },
        ])
    })

    it('records unrendered when an interpolated block sits beside a good one', async () => {
        await rm(path.join(root, 'main.tf'))
        await rm(path.join(root, 'interpolated.tf'))
        await rm(path.join(root, 'heredoc.tf'))
        await rm(path.join(root, 'oci.tf'))
        await rm(path.join(root, 'cloudflare.tf'))
        await writeFile(
            path.join(root, 'mix.tf'),
            'resource "aws_sqs_queue" "ok" {\n  name = "ok-q"\n}\nresource "aws_sqs_queue" "${var.x}" {\n  name = "q"\n}\n',
        )
        const result = await run()
        expect(result.units).toHaveLength(1)
        expect(result.skipped).toEqual([{ path: 'mix.tf', reason: 'unrendered' }])
    })

    it('returns an empty result with no .tf file', async () => {
        await rm(root, { recursive: true, force: true })
        await mkdir(root)
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.skipped).toEqual([])
    })
})

const RESOURCE_KINDS: [string, string][] = [
    ['oci_core_instance', 'service'],
    ['oci_containerengine_cluster', 'service'],
    ['oci_database_autonomous_database', 'database'],
    ['oci_mysql_mysql_db_system', 'database'],
    ['oci_objectstorage_bucket', 'storage'],
    ['oci_streaming_stream', 'queue'],
    ['oci_load_balancer_load_balancer', 'gateway'],
    ['oci_apigateway_gateway', 'gateway'],
    ['oci_functions_function', 'service'],
    ['cloudflare_worker_script', 'service'],
    ['cloudflare_workers_script', 'service'],
    ['cloudflare_r2_bucket', 'storage'],
    ['cloudflare_d1_database', 'database'],
    ['cloudflare_workers_kv_namespace', 'cache'],
    ['cloudflare_queue', 'queue'],
    ['cloudflare_pages_project', 'service'],
    ['cloudflare_load_balancer', 'gateway'],
    ['aws_lambda_function', 'service'],
    ['aws_ecs_service', 'service'],
    ['aws_eks_cluster', 'service'],
    ['aws_dynamodb_table', 'database'],
    ['aws_sqs_queue', 'queue'],
    ['aws_sns_topic', 'queue'],
    ['aws_msk_cluster', 'queue'],
    ['aws_opensearch_domain', 'database'],
    ['aws_api_gateway_rest_api', 'gateway'],
    ['aws_apigatewayv2_api', 'gateway'],
    ['aws_cloudfront_distribution', 'cdn'],
    ['google_cloud_run_service', 'service'],
    ['google_cloud_run_v2_service', 'service'],
    ['google_cloudfunctions2_function', 'service'],
    ['google_pubsub_topic', 'queue'],
    ['google_bigquery_dataset', 'database'],
    ['google_firestore_database', 'database'],
    ['google_redis_instance', 'cache'],
    ['azurerm_linux_web_app', 'service'],
    ['azurerm_container_app', 'service'],
    ['azurerm_function_app', 'service'],
    ['azurerm_cosmosdb_account', 'database'],
    ['azurerm_servicebus_namespace', 'queue'],
    ['azurerm_redis_cache', 'cache'],
    ['azurerm_storage_account', 'storage'],
]

describe('more clouds', () => {
    it.each(RESOURCE_KINDS)('reads %s as a %s', async (type, kind) => {
        await rm(path.join(root, 'main.tf'))
        await writeFile(path.join(root, 'x.tf'), `resource "${type}" "thing" {\n  name = "acme-thing"\n}\n`)
        const result = await run()
        expect(result.units.find((u) => u.key === `terraform:${type}.thing`)?.kind).toBe(kind)
        expect(result.skipped).toEqual([])
    })

    it('reads the Oracle and Cloudflare fixtures', async () => {
        const result = await run()
        expect(result.units.find((u) => u.key === 'terraform:oci_objectstorage_bucket.backups')).toMatchObject({
            kind: 'storage',
            canonical_key: 'bucket:acmebackups',
        })
        expect(result.units.find((u) => u.key === 'terraform:cloudflare_d1_database.main')?.kind).toBe('database')
    })

    it('ignores an unknown resource type', async () => {
        await writeFile(path.join(root, 'x.tf'), 'resource "oci_unknown_thing" "t" {\n  name = "t"\n}\n')
        const result = await run()
        expect(result.units.find((u) => u.key.includes('oci_unknown_thing'))).toBeUndefined()
    })
})

describe('infrastructure written as a program', () => {
    it('a cdk.json adds the note', async () => {
        await writeFile(path.join(root, 'cdk.json'), '{"app": "npx ts-node bin/app.ts"}\n')
        const sheet = await scanRepo(root)
        expect(sheet.notes).toHaveLength(1)
        expect(sheet.notes?.[0]).toContain('(cdk.json)')
        expect(sheet.notes?.[0]).toContain('which the scan does not read')
    })

    it('a Pulumi.yaml adds the note', async () => {
        await writeFile(path.join(root, 'Pulumi.yaml'), 'name: infra\nruntime: nodejs\n')
        const sheet = await scanRepo(root)
        expect(sheet.notes?.[0]).toContain('(Pulumi.yaml)')
    })

    it('a repo with neither adds no note', async () => {
        const sheet = await scanRepo(root)
        expect(sheet.notes).toBeUndefined()
    })
})
