import { describe, expect, it } from 'vitest'

import { CLASS_CHANGE_SHARE, MIN_RANDOM_RUN, describeHits, findSecrets, looksRandom } from '../src/scan/secrets.js'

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
    ['random-string', B64],
    ['random-string', HEX],
]

const PEM_LINE_1 = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj'
const PEM_LINE_2 = 'MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu'

/** The rule, the text around the secret, and the secret itself. */
const missedBefore: Array<[string, string, string]> = [
    ['yaml-credential', 'password: hunter2xyz', 'hunter2xyz'],
    ['yaml-credential', '{"user": "admin", "password": "hunter2xyz"}', 'hunter2xyz'],
    ['yaml-credential', '{user:admin,password:hunter2xyz}', 'hunter2xyz'],
    ['yaml-credential', 'POSTGRES_PASSWORD: hunter2xyz', 'hunter2xyz'],
    ['yaml-credential', 'SECRET_KEY: hunter2xyz', 'hunter2xyz'],
    ['yaml-credential', 'X-API-Key: hunter2xyz', 'hunter2xyz'],
    ['url-credential-no-user', 'redis://:s3cretpw@cache:6379', 's3cretpw'],
    ['pem-body', `${PEM_LINE_1}\n${PEM_LINE_2}`, PEM_LINE_2],
    ['jwt', 'k7Qm2Xv9Lp4Rt8Wz.b3Nf6Hj1Dc5Gs0Ya.u9Ee4Ti7Ko2Pa5Mx', 'b3Nf6Hj1Dc5Gs0Ya'],
    ['github-token', 'ghp_a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['github-token', 'gho_a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['gitlab-token', 'glpat-a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['slack-token', 'xoxp-a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['sk-key', 'sk-a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['sk-key', 'sk-proj-abcdefghijklmnop', 'abcdefghijklmnop'],
    ['stripe-live-key', 'rk_live_a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['stripe-live-key', 'pk_live_a1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['google-api-key', 'AIzaa1B2c3D4e5F6g7H8', 'a1B2c3D4e5F6g7H8'],
    ['random-string', 'T00000000/B00000000/aB3dE5gH7jK9mN1pQ3sT5vW7', 'aB3dE5gH7jK9mN1pQ3sT5vW7'],
]

const words = (text: string): string[] => text.trim().split(/\s+/)

/** Names from the package's fixtures, its rule tables and public repositories, and a few written to sit close to a rule. */
const ORDINARY_NAMES: Record<string, string[]> = {
    npm: words(`
        express next redis lodash pg @aws-sdk/client-s3 @adyen/api-library @amplitude/analytics-browser
        @amplitude/analytics-node @anthropic-ai/sdk @auth0/auth0-react @auth0/nextjs-auth0 @azure/storage-blob
        @clerk/clerk-react @clerk/clerk-sdk-node @elastic/elasticsearch @google-cloud/storage
        @google/generative-ai @huggingface/inference @launchdarkly/node-server-sdk @nestjs/core
        @mailchimp/mailchimp_marketing @mistralai/mistralai @okta/okta-auth-js @okta/okta-sdk-nodejs
        @paypal/checkout-server-sdk @paypal/paypal-js @pinecone-database/pinecone @react-oauth/google
        @segment/analytics-next @segment/analytics-node @sentry/nextjs @slack/web-api @stripe/stripe-js
        @supabase/supabase-js @vonage/server-sdk launchdarkly-node-server-sdk google-auth-library
    `),
    pypi: words(`
        fastapi Django psycopg2_binary psycopg2-binary asyncpg aiokafka mysql-connector-python python-memcached
        confluent-kafka google-api-client google-auth-oauthlib google-cloud-storage google-generativeai
        huggingface-hub launchdarkly-server-sdk mailchimp-marketing segment-analytics-python azure-storage-blob
    `),
    maven: words(`
        spring-boot-starter-oauth2-client spring-boot-starter-web spring-boot-starter-webflux spring-boot-starter-amqp
        spring-boot-starter-data-redis spring-boot-starter-oauth2-authorization-server spring-boot-maven-plugin
        spring-cloud-config-server spring-cloud-starter-eureka-server spring-cloud-starter-netflix-eureka-server
        spring-cloud-starter-netflix-zuul spring-cloud-starter-oauth2 spring-cloud-starter-eureka
        spring-security-oauth2-authorization-server micronaut-http-server-netty mysql-connector-java
        launchdarkly-java-server-sdk sentry-spring-boot-starter paypal-checkout-serversdk adyen-java-api-library
        org.apache.commons:commons-lang3:3.14.0 org.springframework.boot com.google.guava org.postgresql
    `),
    go: words(`
        github.com/gin-gonic/gin github.com/jackc/pgx/v5 github.com/segmentio/kafka-go github.com/go-chi/chi/v5
        github.com/adyen/adyen-go-api-library github.com/algolia/algoliasearch-client-go/v4
        github.com/anthropics/anthropic-sdk-go github.com/aws/aws-sdk-go-v2/service/s3 github.com/auth0/go-auth0
        github.com/azure/azure-sdk-for-go/sdk/storage/azblob github.com/bradfitz/gomemcache/memcache
        github.com/braintree-go/braintree-go github.com/bugsnag/bugsnag-go/v2 github.com/clerk/clerk-sdk-go/v2
        github.com/elastic/go-elasticsearch/v8 github.com/go-sql-driver/mysql github.com/google/go-github/v60
        github.com/launchdarkly/go-server-sdk/v7 github.com/okta/okta-sdk-golang/v2 github.com/rabbitmq/amqp091-go
        github.com/sashabaranov/go-openai github.com/supabase-community/supabase-go go.mongodb.org/mongo-driver
        gopkg.in/datadog/dd-trace-go.v1 cloud.google.com/go/storage firebase.google.com/go/v4
    `),
    image: words(`
        postgres:16 postgres:16-alpine node:20-alpine node:20-slim ghcr.io/acme/api:1.2 ghcr.io/acme/web:3
        docker.io/library/Redis:7 registry.local:5000/bitnami/postgresql:16 amazon/dynamodb-local
        clickhouse/clickhouse-server confluentinc/cp-zookeeper envoyproxy/envoy localstack/localstack
        mongodb/mongodb-community-server nginxinc/nginx-unprivileged opensearchproject/opensearch
        docker.elastic.co/elasticsearch/elasticsearch redis/redis-stack-server timescale/timescaledb
        acme/auth-token:1.2.3-alpine
    `),
    kubernetes: words(`
        k8s:DaemonSet/kube-system/fluentd k8s:DaemonSet/monitoring/node-directory-size-metrics
        k8s:Deployment/default/config-server k8s:Deployment/default/opentelemetrycollector
        k8s:Deployment/default/productcatalogservice k8s:Deployment/default/shoppingassistantservice
        k8s:Ingress/default/frontend-ingress kube-state-metrics grafana-import-dashboards monitoring-influxdb
        prometheus-deployment jaeger-deployment recommendation-service spring-petclinic-discovery-server
        cicd-terraform-state turbine-stream-service immich-machine-learning microservice-demo-eureka-server
    `),
    identifier: words(`
        extraConnectionPaths importProposalRequest movieCatalogService AbstractSingletonProxyFactoryBeanImplementation
        ApplyS3NotificationLambdaFunction MovieCatalogServiceApplication SpringBootAdminApplication
        ConversionTargetBucket SentimentFunction CommentsApplication A1ServiceApplication
        check_preempted_worker destination_bucket compliance_pci_data_protection score_if_root_fact_cleared
        test_anchor_needs_name_in_cited_lines test_cut_scan_is_sent_as_cut test_walk_stops_at_cap_and_says_so
        test_same_commit_twice_is_identical test_old_server_without_import_routes_says_so
        imp_node_directory_size_metrics imp_spring_petclinic_discovery_server
    `),
    variable: words(`
        STRIPE_SECRET_KEY RAZORPAY_KEY_ID OPENAI_API_KEY AWS_SECRET_ACCESS_KEY MYSQL_RANDOM_ROOT_PASSWORD
        RABBITMQ_DEFAULT_PASS GITHUB_CLIENT_SECRET INTERNAL_COMMAND_TOKEN ASPNETCORE_HTTPS_PORTS
        IMMICH_IGNORE_MOUNT_CHECK_ERRORS IMMICH_MACHINE_LEARNING_ENABLED IMMICH_THIRD_PARTY_BUG_FEATURE_URL
        PICTRS__MEDIA__GIF__MAX_AREA PICTRS__MEDIA__GIF__MAX_FRAME_COUNT
    `),
    key: words(`
        compose:api->compose:db dockerfile:billing/src/main/docker manifest:services/api
        signal:manifest:services/token:dependency:@aws-sdk/client-s3 signal:compose:token:S3_BUCKET_URL
        signal:manifest:services/auth:dependency:spring-boot-starter-oauth2-client
        question:signal:manifest:services/secret:dependency:psycopg2-binary terraform:aws_s3_bucket.assets
    `),
    uuid: words(`
        123e4567-e89b-12d3-a456-426614174000 68718973-25f7-4d93-81a2-86bc96469b41
        9B2F0A3C-71D4-4E0B-8A55-0C6D1E2F3A4B projects/123e4567-e89b-12d3-a456-426614174000
        tenant-123e4567-e89b-12d3-a456-426614174000
    `),
    path: words(`
        .github/workflows/ci.yml build/docker/docker-compose.yml chart/templates/deploy.yaml
        billing/src/main/docker/Dockerfile auth/src/main/resources/application.yml
        packages/api/app/services/billing/subscription_service.py
        services/payment-gateway/internal/handlers/webhook_v3_razorpay_HMAC
        .devcontainer/mobile/container-compose-overrides.yml FoodTrayService/src/main/resources/bootstrap.yml
        admin-server/src/main/java/de/codecentric/boot/admin/SpringBootAdminApplication.java
        comments-webservice/src/main/java/com/anilallewar/microservices/comments/CommentsApplication.java
        config-server/src/main/resources/offline-repository/api-gateway.properties
        deploy/docker-compose/grafana/import.sh deploy/kubernetes/manifests-jaeger/catalogue-dep.yaml
        deploy/kubernetes/manifests-monitoring/13-kube-state-dep.yaml
        deploy/kubernetes/manifests/05-catalogue-dep.yaml deploy/kubernetes/manifests/17-queue-master-dep.yaml
        functions/check_preempted_worker/requirements.txt kustomize/base/checkoutservice.yaml
        microservice-demo/microservice-demo-eureka-server/src/main/java/com/ewolff/microservice/eurekaserver/EurekaApplication.java
        movie-catalog-service/src/main/java/io/javabrains/moviecatalogservice/MovieCatalogServiceApplication.java
        service-a/src/main/java/net/devh/A1ServiceApplication.java
        src/Services/Catalog/Catalog.API/Catalog.API.csproj src/shoppingassistantservice/Dockerfile
        task-webservice/src/main/java/com/rohitghatol/microservices/task/config/TaskConfiguration.java
        zuul/src/main/java/net/devh/ZuulApplication.java packages/e2e-auth-server/package.json
        readme_i18n/README_ja_JP.md readme_i18n/README_zh_CN.md
    `),
    name: words(`
        commentswebservice customers-service department-service epic-stack-template hystrix-dashboard
        movie-info-service node-exporter notification-mongodb ratings-data-service recommendation-client
        statistics-mongodb acme-assets acme-jobs sk-telecom-billing-service
        catalog.api.internal.example.com myservice.production-eu.internal-cluster
    `),
}

/** A repeatable source of numbers in [0, 1). */
function seeded(seed: number): () => number {
    let state = seed
    return () => {
        state = (state + 0x6d2b79f5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

const DIGITS = '0123456789'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const ALPHABETS: Record<string, string> = {
    base64url: `${LOWER.toUpperCase()}${LOWER}${DIGITS}-_`,
    'base-62': `${LOWER.toUpperCase()}${LOWER}${DIGITS}`,
    hex: `${DIGITS}abcdef`,
    'base-36': `${DIGITS}${LOWER}`,
}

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
        ['a uuid', '123e4567-e89b-12d3-a456-426614174000'],
        ['a file path', 'packages/api/app/services/billing/subscription_service.py'],
        ['a long plain path', 'services/payment-gateway/internal/handlers/webhook_v3_razorpay_HMAC'],
        ['a test stripe key', 'sk_test_abcdefghijklmnop1234'],
        ['a short hex id', 'deadbeef'],
        ['a long identifier', 'AbstractSingletonProxyFactoryBeanImplementation'],
    ])('does not flag %s', (_label, text) => {
        expect(findSecrets(comp(text))).toEqual([])
    })

    it.each(missedBefore)('flags %s in %s without repeating it', (rule, text, secret) => {
        const hits = findSecrets(comp(`uses ${text} here`))
        expect(hits.map((h) => h.rule)).toContain(rule)
        expect(describeHits(hits)).not.toContain(secret)
    })

    it.each(['password: stored hashed', 'token: required', 'secret: see the vault'])(
        'prose that mentions a password does not hit: %s',
        (text) => {
            expect(findSecrets(comp(text))).toEqual([])
        },
    )

    it('two long paths in one description are not a private key body', () => {
        const folder = 'src/main/java/com/rohitghatol/microservices/task/config/service'
        expect(findSecrets(comp(`${folder}/TaskConfiguration.java and ${folder}/UserConfiguration.java`))).toEqual([])
    })

    it('a 64-hex commit id in repo.commit is not a secret', () => {
        expect(findSecrets({ repo: { name: 'shop', commit: HEX } })).toEqual([])
        expect(findSecrets({ repo: { name: 'shop', commit: HEX.slice(0, 40) } })).toEqual([])
    })

    it('a 64-hex value in a name still hits', () => {
        expect(findSecrets({ repo: { name: HEX, commit: HEX } })).toEqual([{ field: 'repo.name', rule: 'random-string', path: null }])
        expect(findSecrets({ components: [{ name: HEX }] })).toHaveLength(1)
    })

    it('the random-string rule misses under 2% of generated tokens', () => {
        const next = seeded(20261203)
        const rates: string[] = []
        for (const [name, alphabet] of Object.entries(ALPHABETS)) {
            for (const length of [24, 32, 40]) {
                if (length === 24 && (name === 'hex' || name === 'base-36')) continue
                let missed = 0
                for (let i = 0; i < 2000; i++) {
                    let token = ''
                    while (token.length < length) token += alphabet[Math.floor(next() * alphabet.length)]
                    if (findSecrets({ name: token }).length === 0) missed += 1
                }
                if (missed >= 40) rates.push(`${name} at ${length}: ${missed} of 2000`)
            }
        }
        expect(rates).toEqual([])
    })

    it('ordinary names do not hit', () => {
        const names = Object.values(ORDINARY_NAMES).flat()
        expect(new Set(names).size).toBeGreaterThanOrEqual(200)
        expect(names.filter((name) => findSecrets({ name }).length > 0)).toEqual([])
        expect(names.filter((name) => findSecrets(comp(`uses ${name} here`)).length > 0)).toEqual([])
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

    it('the random-string rule measures runs of MIN_RANDOM_RUN characters', () => {
        const rules = (run: string) => findSecrets(comp(`uses ${run} here`)).map((h) => h.rule)
        expect(rules(B64.slice(0, MIN_RANDOM_RUN - 1))).not.toContain('random-string')
        expect(rules(B64.slice(0, MIN_RANDOM_RUN))).toContain('random-string')
    })

    it('looksRandom counts class changes inside words, not at capitals and separators', () => {
        expect(looksRandom('Ab'.repeat(12))).toBe(true)
        expect(looksRandom('my-app-us-east-db-api-web-eu')).toBe(false)
        expect(looksRandom('GetUserPermissionsFromTeamPage')).toBe(false)
        const changes = Math.ceil(CLASS_CHANGE_SHARE * 23)
        const run = (count: number) => 'a1'.repeat(12).slice(0, count + 1).padEnd(24, count % 2 === 0 ? 'a' : '1')
        expect(looksRandom(run(changes))).toBe(true)
        expect(looksRandom(run(changes - 1))).toBe(false)
    })

    it('lists 20 hits and says how many more', () => {
        const hits = findSecrets({ names: Array.from({ length: 25 }, () => AWS) })
        expect(hits).toHaveLength(25)
        const text = describeHits(hits)
        expect(text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(20)
        expect(text).toContain('5 more')
    })
})
