import { describe, expect, it } from 'vitest'

import { MIN_ENTROPY_RUN, describeHits, findSecrets } from '../src/scan/secrets.js'

const comp = (description: string, file = 'src/app.ts') => ({
    components: [{ name: 'api', description, evidence: [{ path: file, outcome: 'found', start_line: 1, end_line: 2 }] }],
})

const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE'
const GITHUB = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const GITLAB = 'glpat-' + 'abcdefghij1234567890'
const SLACK = 'xoxb-' + '123456789012-abcdefghij'
const STRIPE = 'sk_live_' + 'abcdefghijklmnop1234'
const RAZORPAY = 'rzp_live_' + 'AbCdEfGh123456'
const GOOGLE = 'AIza' + 'SyA1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q'
const PRIVATE = '-----BEGIN RSA PRIVATE KEY-----'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456xyz'
const URLCRED = 'postgres://admin:hunter22@db.internal:5432/app'
const ASSIGN = 'password=hunter22'
const B64 = 'q8Zr3Lx0Vb7TnYw2KcPd9Fh5JsMa1GeUiOoXt4RvBz6N'
const HEX = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'

const positives: Array<[string, string]> = [
    ['aws-access-key-id', AWS],
    ['github-token', GITHUB],
    ['gitlab-token', GITLAB],
    ['slack-token', SLACK],
    ['stripe-live-key', STRIPE],
    ['razorpay-live-key', RAZORPAY],
    ['google-api-key', GOOGLE],
    ['private-key-header', PRIVATE],
    ['jwt', JWT],
    ['url-credentials', URLCRED],
    ['password-assignment', ASSIGN],
    ['high-entropy-string', B64],
    ['high-entropy-string', HEX],
]

describe('findSecrets', () => {
    it.each(positives)('flags %s', (rule, text) => {
        const hits = findSecrets(comp(`uses ${text} here`))
        expect(hits.map((h) => h.rule)).toContain(rule)
    })

    it.each([
        ['an ordinary sentence', 'Handles checkout and sends receipts by email'],
        ['a stripe test key name', 'STRIPE_SECRET_KEY'],
        ['a bare secret word', 'reads the secret from the vault'],
        ['a url without credentials', 'postgres://db.internal:5432/app'],
        ['a placeholder assignment', 'password=${DB_PASSWORD}'],
        ['a commit sha', 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3'],
        ['a uuid', '123e4567-e89b-12d3-a456-426614174000'],
        ['a file path', 'packages/api/app/services/billing/subscription_service.py'],
        ['a long plain path', 'services/payment-gateway/internal/handlers/webhook_v3_razorpay_HMAC'],
        ['a test stripe key', 'sk_test_abcdefghijklmnop1234'],
        ['a short hex id', 'deadbeef'],
        ['a long identifier', 'AbstractSingletonProxyFactoryBeanImplementation'],
    ])('does not flag %s', (_label, text) => {
        expect(findSecrets(comp(text))).toEqual([])
    })

    it('test_secret_hit_names_field_not_value', () => {
        const hits = findSecrets(comp(`key ${STRIPE}`, 'src/billing.ts'))
        expect(hits).toEqual([{ field: 'components[0].description', rule: 'stripe-live-key', path: 'src/billing.ts' }])
        const text = describeHits(hits)
        expect(text).toContain('components[0].description')
        expect(text).toContain('src/billing.ts')
        expect(text).not.toContain(STRIPE)
        expect(text).not.toContain('abcdefghijklmnop')
    })

    it('scans cited paths and uses null when the item cites nothing', () => {
        const hits = findSecrets({ repo: { name: AWS }, components: [{ evidence: [{ path: `src/${GITLAB}.ts` }] }] })
        expect(hits).toEqual([
            { field: 'repo.name', rule: 'aws-access-key-id', path: null },
            { field: 'components[0].evidence[0].path', rule: 'gitlab-token', path: null },
        ])
        expect(describeHits(hits)).not.toContain(GITLAB)
    })

    it('never carries a secret held in a cited path', () => {
        const hits = findSecrets(comp(`uses ${AWS}`, `src/${GITLAB}.ts`))
        expect(hits.map((h) => h.rule).sort()).toEqual(['aws-access-key-id', 'gitlab-token'])
        const text = describeHits(hits)
        const dump = JSON.stringify(hits) + text
        expect(dump).not.toContain(GITLAB)
        expect(dump).not.toContain(AWS)
    })

    it('fails closed when the payload cannot be read', () => {
        const hits = findSecrets({
            get boom(): string {
                throw new Error('nope')
            },
        })
        expect(hits).toEqual([{ field: '', rule: 'scan-failed', path: null }])
        expect(describeHits(hits)).toContain('scan-failed')
    })

    it('flags a value nested past the depth limit', () => {
        let deep: unknown = 'plain text'
        for (let i = 0; i < 40; i++) deep = { next: deep }
        const hits = findSecrets(deep)
        expect(hits).toHaveLength(1)
        expect(hits[0]?.rule).toBe('too-deep')
        expect(hits[0]?.field.startsWith('next.next')).toBe(true)
    })

    it('returns nothing for a payload with no strings or odd input', () => {
        expect(findSecrets({ a: 1, b: [true, null, undefined], c: { d: 2 } })).toEqual([])
        expect(findSecrets(null)).toEqual([])
        expect(findSecrets(undefined)).toEqual([])
        expect(findSecrets(42)).toEqual([])
    })

    it('the entropy rule measures runs of MIN_ENTROPY_RUN characters', () => {
        const rules = (run: string) => findSecrets(comp(`uses ${run} here`)).map((h) => h.rule)
        expect(rules(B64.slice(0, MIN_ENTROPY_RUN - 1))).not.toContain('high-entropy-string')
        expect(rules(B64.slice(0, MIN_ENTROPY_RUN))).toContain('high-entropy-string')
    })

    it('lists 20 hits and says how many more', () => {
        const hits = findSecrets({ names: Array.from({ length: 25 }, () => AWS) })
        expect(hits).toHaveLength(25)
        const text = describeHits(hits)
        expect(text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(20)
        expect(text).toContain('5 more')
    })
})
