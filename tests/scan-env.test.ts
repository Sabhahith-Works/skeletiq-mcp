import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readEnvNames } from '../src/scan/readers/env.js'
import { readManifests } from '../src/scan/readers/manifests.js'
import { readOpenApi } from '../src/scan/readers/openapi.js'
import { matchDependency, matchEnvName, matchHost, THIRD_PARTY_SERVICES } from '../src/scan/rules/third-party.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan-env')

async function run(reader: typeof readEnvNames) {
    const walked = await walkRepo(ROOT)
    return reader(walked.files, (rel) => readRepoFile(ROOT, rel))
}

describe('third-party table', () => {
    it('lists 82 services', () => {
        expect(THIRD_PARTY_SERVICES).toHaveLength(82)
    })

    it('matches a prefix followed by an underscore or the end of the name, nothing fuzzier', () => {
        expect(matchEnvName('razorpay_key_id')?.name).toBe('Razorpay')
        expect(matchEnvName('SENTRY')?.name).toBe('Sentry')
        expect(matchEnvName('STRIPEISH_KEY')).toBeNull()
        expect(matchEnvName('MY_STRIPE_KEY')).toBeNull()
    })

    it('reads past the prefix a web bundler puts on a public variable', () => {
        expect(matchEnvName('VITE_GA_MEASUREMENT_ID')?.name).toBe('Google Analytics')
        expect(matchEnvName('NEXT_PUBLIC_SENTRY_DSN')?.name).toBe('Sentry')
        expect(matchEnvName('VITE_API_URL')).toBeNull()
        expect(matchEnvName('SPANNER_CONNECTION_STRING')?.name).toBe('Google Cloud Spanner')
    })

    it('takes the longer of two prefixes that both match', () => {
        expect(matchEnvName('AZURE_OPENAI_KEY')?.name).toBe('Azure OpenAI')
        expect(matchEnvName('OPENAI_API_KEY')?.name).toBe('OpenAI')
        expect(matchEnvName('CLOUDFLARE_R2_BUCKET')?.name).toBe('Cloudflare R2')
        expect(matchEnvName('CLOUDFLARE_API_TOKEN')?.name).toBe('Cloudflare')
    })

    it('matches a host and its subdomains, not a lookalike', () => {
        expect(matchHost('smtp.gmail.com')?.name).toBe('Gmail SMTP')
        expect(matchHost('fly.storage.tigris.dev')?.name).toBe('Tigris')
        expect(matchHost('notgithub.com')).toBeNull()
        expect(matchHost('github.com.example.org')).toBeNull()
    })

    it('matches a dependency by exact name', () => {
        expect(matchDependency('npm', 'stripe')?.name).toBe('Stripe')
        expect(matchDependency('npm', 'stripe-mock')).toBeNull()
        expect(matchDependency('pypi', 'Sentry_SDK')?.name).toBe('Sentry')
    })
})

describe('new providers by variable name', () => {
    const cases: [string, string][] = [
        ['WHATSAPP_ACCESS_TOKEN', 'WhatsApp'],
        ['WHATSAPP_API_VERSION', 'WhatsApp'],
        ['WHATSAPP_APP_SECRET', 'WhatsApp'],
        ['WHATSAPP_BUSINESS_ACCOUNT_ID', 'WhatsApp'],
        ['WHATSAPP_CLOUD_TOKEN', 'WhatsApp'],
        ['WHATSAPP_PHONE_NUMBER_ID', 'WhatsApp'],
        ['WHATSAPP_TOKEN', 'WhatsApp'],
        ['WHATSAPP_VERIFY_TOKEN', 'WhatsApp'],
        ['WHATSAPP_WEBHOOK_SECRET', 'WhatsApp'],
        ['META_CAPI_TOKEN', 'Meta'],
        ['META_PIXEL_ID', 'Meta'],
        ['META_WABA_ID', 'Meta'],
        ['META_DATASET_ID', 'Meta'],
        ['FB_PIXEL_ID', 'Meta'],
        ['UMAMI_WEBSITE_ID', 'Umami'],
        ['GOOGLE_DATA_MANAGER_KEY', 'Google Data Manager'],
        ['GOOGLE_ADS_DEVELOPER_TOKEN', 'Google Ads'],
        ['FACEBOOK_APP_ID', 'Facebook'],
        ['FACEBOOK_CLIENT_SECRET', 'Facebook'],
        ['TWITTER_APP_KEY', 'Twitter'],
        ['TWITTER_API_KEY', 'Twitter'],
        ['TWITTER_CLIENT_ID', 'Twitter'],
        ['TWITTER_CONSUMER_KEY', 'Twitter'],
        ['TWITTER_BEARER_TOKEN', 'Twitter'],
        ['DRAWIO_URL', 'diagrams.net'],
        ['GOOGLE_APP_ID', 'Google OAuth'],
        ['GOOGLE_APP_SECRET', 'Google OAuth'],
    ]
    it.each(cases)('%s names %s', (name, provider) => {
        expect(matchEnvName(name)?.name).toBe(provider)
    })

    it('matches the hosts of Umami and Google Data Manager', () => {
        expect(matchHost('cloud.umami.is')?.name).toBe('Umami')
        expect(matchHost('datamanager.googleapis.com')?.name).toBe('Google Data Manager')
    })

    it('public profile settings name no provider', () => {
        for (const name of ['NEXT_PUBLIC_WHATSAPP_NUMBER', 'TWITTER_HANDLE', 'FACEBOOK_URL', 'META_TITLE', 'GOOGLE_APPLICATION_CREDENTIALS']) {
            expect(matchEnvName(name), name).toBeNull()
        }
    })
})

describe('readEnvNames', () => {
    it('never holds a value from a template', async () => {
        const result = await run(readEnvNames)
        const text = JSON.stringify(result)
        expect(text).not.toContain('SUPERSECRETVALUE')
        expect(text).not.toContain('ABC123SECRETVALUE')
        expect(text).not.toContain('payments.internal')
        expect(result.envNames).toContain('STRIPE_SECRET_KEY')
    })

    it('never opens a .env beside the template', async () => {
        const opened: string[] = []
        await readEnvNames(
            [
                { path: '.env', size: 10 },
                { path: '.env.example', size: 10 },
            ],
            async (rel) => {
                opened.push(rel)
                return 'A_NAME=1\n'
            },
        )
        expect(opened).toEqual(['.env.example'])
    })

    it('makes an observed Razorpay unit from RAZORPAY_KEY_ID', async () => {
        const result = await run(readEnvNames)
        const unit = result.units.find((u) => u.key === 'third-party:Razorpay')
        expect(unit).toMatchObject({ kind: 'external', state: 'observed', name: 'Razorpay' })
        expect(unit?.evidence).toEqual([{ path: '.env.example', start_line: 2, end_line: 2, match: { token: 'RAZORPAY_KEY_ID', in: 'lines' } }])
    })

    it('makes a signal of PAYMENTS_URL and CACHE_HOST, not a unit', async () => {
        const result = await run(readEnvNames)
        expect(result.units.some((u) => u.name.startsWith('PAYMENTS'))).toBe(false)
        expect(result.signals.map((s) => [s.name, s.kind]).sort()).toEqual([
            ['CACHE_HOST', 'env_host'],
            ['PAYMENTS_URL', 'env_url'],
        ])
    })

    it('makes an observed unit from the known host in a value and keeps no value', async () => {
        const text = 'REGION=auto\nAWS_ENDPOINT_URL_S3="https://key:SUPERSECRETVALUE@fly.storage.tigris.dev/bucket"\n'
        const result = await readEnvNames([{ path: '.env.example', size: text.length }], () => Promise.resolve(text))
        expect(result.units).toMatchObject([
            { key: 'third-party:Tigris', state: 'observed', evidence: [{ path: '.env.example', start_line: 2, end_line: 2, match: { token: 'AWS_ENDPOINT_URL_S3', in: 'lines' } }] },
        ])
        expect(JSON.stringify(result)).not.toContain('SUPERSECRETVALUE')
        expect(JSON.stringify(result)).not.toContain('tigris.dev')
    })

    it('ignores a malformed line and says why', async () => {
        const result = await run(readEnvNames)
        expect(result.skipped).toEqual([{ path: '.env.example', reason: 'unparseable_line', line: 8 }])
    })

    it('returns nothing when there is no template', async () => {
        const result = await readEnvNames([{ path: 'package.json', size: 1 }], async () => 'x')
        expect(result).toMatchObject({ units: [], signals: [], envNames: [], skipped: [] })
    })

    it('gives a dependency and an env name for one service the same third-party key, one citation each', async () => {
        const env = await run(readEnvNames)
        const manifests = await run(readManifests)
        const stripe = [...env.units, ...manifests.units].filter((u) => u.key === 'third-party:Stripe')
        // Readers cannot merge each other's units; M5's scanRepo merges them into one.
        expect(stripe).toHaveLength(2)
        expect(stripe.every((u) => u.state === 'observed')).toBe(true)
        expect(stripe.flatMap((u) => u.evidence.map((e) => e.path)).sort()).toEqual(['.env.example', 'package.json'])
    })
})

describe('matchDependency', () => {
    it('matches a versioned Go module path exactly', () => {
        expect(matchDependency('go', 'github.com/stripe/stripe-go/v82')?.name).toBe('Stripe')
        expect(matchDependency('go', 'github.com/stripe/stripe-go/v99')).toBeNull()
    })
})

describe('readOpenApi', () => {
    it('records an unreadable spec as skipped', async () => {
        const result = await readOpenApi([{ path: 'api.json', size: 1 }], async () => null)
        expect(result.skipped).toEqual([{ path: 'api.json', reason: 'unreadable' }])
    })


    it('yields one ApiSpec with no unit', async () => {
        const result = await run(readOpenApi)
        expect(result.units).toEqual([])
        expect(result.connections).toEqual([])
        expect(result.signals).toEqual([])
        expect(result.apiSpecs).toEqual([
            {
                path: 'openapi.yaml',
                title: 'Shop API',
                version: '1.4.0',
                server_hosts: ['api.shop.example.com', 'staging.shop.example.com'],
                path_count: 3,
                unit_key: null,
            },
        ])
    })

    it('skips a file that is not valid YAML as unparseable', async () => {
        const result = await readOpenApi([{ path: 'bad.yaml', size: 1 }], async () => 'openapi: 3.0.0\ninfo: [unclosed\n')
        expect(result.apiSpecs).toBeUndefined()
        expect(result.skipped).toMatchObject([{ path: 'bad.yaml', reason: 'unparseable' }])
    })

    it('reads a Swagger 2 host', async () => {
        const result = await readOpenApi([{ path: 's.json', size: 1 }], async () =>
            JSON.stringify({ swagger: '2.0', info: { title: 'S', version: '1' }, host: 'api.example.org:8080', paths: {} }),
        )
        expect(result.apiSpecs?.[0]).toMatchObject({ server_hosts: ['api.example.org'], path_count: 0 })
    })

    it('ignores a yaml file that is not a spec', async () => {
        const result = await readOpenApi([{ path: 'c.yaml', size: 1 }], async () => 'services:\n  a: {}\n')
        expect(result.apiSpecs).toBeUndefined()
        expect(result.skipped).toEqual([])
    })

    it('reads a minified JSON spec whose first key is not openapi', async () => {
        const result = await readOpenApi([{ path: 'm.json', size: 1 }], async () =>
            '{"info":{"title":"M","version":"2"},"paths":{"/a":{}},"openapi":"3.0.0"}',
        )
        expect(result.apiSpecs?.[0]).toMatchObject({ title: 'M', version: '2', path_count: 1 })
    })

    it('keeps a YAML version 1.0 as 1.0 and drops a non-scalar version', async () => {
        const one = await readOpenApi([{ path: 'a.yaml', size: 1 }], async () => 'openapi: 3.0.0\ninfo:\n  title: A\n  version: 1.0 # note\n')
        expect(one.apiSpecs?.[0]?.version).toBe('1.0')
        const list = await readOpenApi([{ path: 'b.yaml', size: 1 }], async () => 'openapi: 3.0.0\ninfo:\n  version: [a, b]\n')
        expect(list.apiSpecs?.[0]?.version).toBeNull()
    })
})
