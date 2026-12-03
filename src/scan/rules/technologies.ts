/**
 * The technology rule table: which container images and client libraries name a known store,
 * queue, gateway or framework. It is data; the functions below only look names up.
 *
 * Both sides of a comparison are normalized the same way: lower-cased, with the registry host,
 * the tag and the digest removed from an image, and with PyPI names folded (`-`, `_` and `.`
 * are one character).
 */

import path from 'node:path'

import type { UnitKind } from '../types.js'

export type Ecosystem = 'npm' | 'pypi' | 'go' | 'maven' | 'cargo' | 'rubygems' | 'composer' | 'nuget'

export interface Classification {
    kind: UnitKind
    technology: string
}

interface ImageRule extends Classification {
    /** Normalized image names (no registry, no tag) that mean this technology. */
    images: string[]
}

export const IMAGE_RULES: ImageRule[] = [
    {
        kind: 'database',
        technology: 'PostgreSQL',
        images: ['postgres', 'postgresql', 'bitnami/postgresql', 'postgis/postgis', 'timescale/timescaledb', 'supabase/postgres', 'pgvector/pgvector', 'pgautoupgrade/pgautoupgrade'],
    },
    { kind: 'database', technology: 'MySQL', images: ['mysql', 'bitnami/mysql', 'mysql/mysql-server'] },
    { kind: 'database', technology: 'MariaDB', images: ['mariadb', 'bitnami/mariadb'] },
    { kind: 'database', technology: 'SQL Server', images: ['mssql/server', 'microsoft/mssql-server-linux', 'azure-sql-edge'] },
    { kind: 'database', technology: 'MongoDB', images: ['mongo', 'mongodb', 'bitnami/mongodb', 'mongodb/mongodb-community-server'] },
    { kind: 'cache', technology: 'Redis', images: ['redis', 'bitnami/redis', 'redis/redis-stack', 'redis/redis-stack-server', 'valkey/valkey'] },
    { kind: 'cache', technology: 'Memcached', images: ['memcached', 'bitnami/memcached'] },
    { kind: 'queue', technology: 'RabbitMQ', images: ['rabbitmq', 'bitnami/rabbitmq'] },
    {
        kind: 'queue',
        technology: 'Kafka',
        images: ['kafka', 'apache/kafka', 'bitnami/kafka', 'confluentinc/cp-kafka', 'redpandadata/redpanda'],
    },
    { kind: 'queue', technology: 'NATS', images: ['nats', 'bitnami/nats'] },
    {
        kind: 'database',
        technology: 'Elasticsearch',
        images: ['elasticsearch', 'elastic/elasticsearch', 'docker.elastic.co/elasticsearch/elasticsearch', 'bitnami/elasticsearch'],
    },
    { kind: 'database', technology: 'OpenSearch', images: ['opensearchproject/opensearch', 'opensearch', 'bitnami/opensearch'] },
    { kind: 'storage', technology: 'MinIO', images: ['minio/minio', 'minio', 'bitnami/minio', 'pgsty/silo'] },
    { kind: 'gateway', technology: 'NGINX', images: ['nginx', 'bitnami/nginx', 'nginxinc/nginx-unprivileged'] },
    { kind: 'gateway', technology: 'Traefik', images: ['traefik'] },
    { kind: 'gateway', technology: 'Envoy', images: ['envoyproxy/envoy', 'envoy'] },
    { kind: 'gateway', technology: 'Caddy', images: ['caddy', 'caddy/caddy'] },
    { kind: 'gateway', technology: 'HAProxy', images: ['haproxy', 'bitnami/haproxy'] },
    { kind: 'gateway', technology: 'Kong', images: ['kong', 'kong/kong', 'kong/kong-gateway'] },
    { kind: 'gateway', technology: 'Apache HTTP Server', images: ['httpd', 'bitnami/apache'] },
    { kind: 'database', technology: 'ClickHouse', images: ['clickhouse/clickhouse-server', 'clickhouse-server', 'yandex/clickhouse-server'] },
    { kind: 'database', technology: 'Cassandra', images: ['cassandra', 'bitnami/cassandra'] },
    { kind: 'database', technology: 'InfluxDB', images: ['influxdb', 'bitnami/influxdb', 'google_containers/heapster-influxdb-amd64'] },
    { kind: 'database', technology: 'DynamoDB Local', images: ['amazon/dynamodb-local'] },
    { kind: 'service', technology: 'LocalStack', images: ['localstack/localstack'] },
    { kind: 'service', technology: 'ZooKeeper', images: ['zookeeper', 'bitnami/zookeeper', 'confluentinc/cp-zookeeper'] },
    // Gateways a service is built on, found by a dependency and by no image. Listed here so a service
    // that is one keeps its kind when its manifest is joined with the container that runs it.
    { kind: 'gateway', technology: 'Spring Cloud Gateway', images: [] },
    { kind: 'gateway', technology: 'Spring Cloud Zuul', images: [] },
    { kind: 'gateway', technology: 'YARP', images: [] },
]

/** Image and command text that marks a backup, migration or scheduled job rather than the technology it runs against. */
export const HELPER_IMAGE_PATTERNS = /backup|pgbackrest|wal-g|restic|migrate|flyway|liquibase|cron/i

/** Server binaries whose command line carries settings for the server itself, not a helper job. */
export const SERVER_BINARIES: readonly string[] = ['postgres', 'mysqld', 'mariadbd', 'mongod', 'redis-server', 'nginx']

/** True when the command starts a database or proxy server, or is only flags passed to the image's own entrypoint. */
function startsServer(command: string): boolean {
    const words = command.trim().split(/\s+/)
    if (words[0] !== undefined && path.basename(words[0]) === 'docker-entrypoint.sh') words.shift()
    const first = words[0]
    if (first === undefined || first === '') return false
    return first.startsWith('-') || SERVER_BINARIES.includes(path.basename(first))
}

/** True when the image name (registry and tag removed) or the command reads as a backup, migration or cron helper. */
export function isHelper(image: string | null, command: string | null): boolean {
    if (image !== null && HELPER_IMAGE_PATTERNS.test(normalizeImage(image))) return true
    return command !== null && !startsServer(command) && HELPER_IMAGE_PATTERNS.test(command)
}

/** A command given as a string or a list of strings, joined into one string; null for anything else. */
export function commandText(value: unknown): string | null {
    if (typeof value === 'string') return value
    if (Array.isArray(value) && value.every((part) => typeof part === 'string')) return value.join(' ')
    return null
}

interface DependencyRule extends Classification {
    npm?: string[]
    pypi?: string[]
    go?: string[]
    maven?: string[]
    cargo?: string[]
    rubygems?: string[]
    composer?: string[]
    nuget?: string[]
}

/** Client libraries: a dependency on one is a signal that the unit talks to this technology. */
export const DEPENDENCY_RULES: DependencyRule[] = [
    {
        kind: 'database',
        technology: 'PostgreSQL',
        npm: ['pg', 'postgres', 'pg-promise'],
        pypi: ['psycopg', 'psycopg2', 'psycopg2-binary', 'asyncpg'],
        go: ['github.com/lib/pq', 'github.com/jackc/pgx/v5', 'github.com/jackc/pgx/v4'],
        maven: ['postgresql'],
    },
    {
        kind: 'database',
        technology: 'MySQL',
        npm: ['mysql', 'mysql2'],
        pypi: ['mysqlclient', 'pymysql', 'mysql-connector-python', 'aiomysql'],
        go: ['github.com/go-sql-driver/mysql'],
        maven: ['mysql-connector-java', 'mysql-connector-j'],
    },
    { kind: 'database', technology: 'MongoDB', npm: ['mongodb', 'mongoose'], pypi: ['pymongo', 'motor'], go: ['go.mongodb.org/mongo-driver'] },
    {
        kind: 'cache',
        technology: 'Redis',
        npm: ['redis', 'ioredis'],
        pypi: ['redis', 'aioredis'],
        go: ['github.com/redis/go-redis/v9', 'github.com/go-redis/redis/v8'],
        maven: ['jedis', 'lettuce-core', 'spring-boot-starter-data-redis'],
    },
    { kind: 'cache', technology: 'Memcached', npm: ['memcached'], pypi: ['pymemcache', 'python-memcached'], go: ['github.com/bradfitz/gomemcache/memcache'] },
    {
        kind: 'queue',
        technology: 'RabbitMQ',
        npm: ['amqplib'],
        pypi: ['pika', 'aio-pika'],
        go: ['github.com/rabbitmq/amqp091-go'],
        maven: ['amqp-client', 'spring-boot-starter-amqp'],
    },
    {
        kind: 'queue',
        technology: 'Kafka',
        npm: ['kafkajs', 'node-rdkafka'],
        pypi: ['kafka-python', 'aiokafka', 'confluent-kafka'],
        go: ['github.com/segmentio/kafka-go', 'github.com/ibm/sarama'],
        maven: ['kafka-clients', 'spring-kafka'],
    },
    { kind: 'queue', technology: 'NATS', npm: ['nats'], pypi: ['nats-py'], go: ['github.com/nats-io/nats.go'] },
    {
        kind: 'database',
        technology: 'Elasticsearch',
        npm: ['@elastic/elasticsearch'],
        pypi: ['elasticsearch'],
        go: ['github.com/elastic/go-elasticsearch/v8'],
    },
    { kind: 'storage', technology: 'MinIO', npm: ['minio'], pypi: ['minio'], go: ['github.com/minio/minio-go/v7'] },
    // Rust, Ruby, PHP and .NET client libraries. PHP extensions are listed under `require` as `ext-*`.
    {
        kind: 'database',
        technology: 'PostgreSQL',
        cargo: ['postgres', 'tokio-postgres', 'deadpool-postgres'],
        rubygems: ['pg'],
        composer: ['ext-pgsql', 'ext-pdo_pgsql'],
        nuget: ['Npgsql', 'Npgsql.EntityFrameworkCore.PostgreSQL'],
    },
    {
        kind: 'database',
        technology: 'MySQL',
        cargo: ['mysql', 'mysql_async'],
        rubygems: ['mysql2'],
        composer: ['ext-mysqli', 'ext-pdo_mysql'],
        nuget: ['MySql.Data', 'MySqlConnector', 'Pomelo.EntityFrameworkCore.MySql'],
    },
    { kind: 'database', technology: 'MongoDB', cargo: ['mongodb'], rubygems: ['mongo', 'mongoid'], composer: ['mongodb/mongodb', 'ext-mongodb'], nuget: ['MongoDB.Driver'] },
    {
        kind: 'cache',
        technology: 'Redis',
        cargo: ['redis'],
        rubygems: ['redis', 'redis-client'],
        composer: ['predis/predis', 'ext-redis'],
        nuget: ['StackExchange.Redis', 'Microsoft.Extensions.Caching.StackExchangeRedis'],
    },
    { kind: 'queue', technology: 'Kafka', cargo: ['rdkafka'], rubygems: ['rdkafka', 'ruby-kafka', 'karafka'], composer: ['ext-rdkafka', 'longlang/phpkafka'], nuget: ['Confluent.Kafka'] },
    { kind: 'queue', technology: 'RabbitMQ', cargo: ['lapin'], rubygems: ['bunny'], composer: ['php-amqplib/php-amqplib', 'ext-amqp'], nuget: ['RabbitMQ.Client'] },
    {
        kind: 'database',
        technology: 'Elasticsearch',
        cargo: ['elasticsearch'],
        rubygems: ['elasticsearch', 'elasticsearch-model'],
        composer: ['elasticsearch/elasticsearch', 'elastic/elasticsearch'],
        nuget: ['NEST', 'Elastic.Clients.Elasticsearch', 'Elasticsearch.Net'],
    },
    {
        kind: 'storage',
        technology: 'Amazon S3',
        cargo: ['aws-sdk-s3', 'rust-s3'],
        rubygems: ['aws-sdk-s3'],
        composer: ['league/flysystem-aws-s3-v3'],
        nuget: ['AWSSDK.S3'],
    },
]

/** Server frameworks: a unit is a deployable service when it depends on one. */
export const FRAMEWORK_DEPENDENCIES: Record<Ecosystem, Record<string, string>> = {
    npm: {
        express: 'Express',
        fastify: 'Fastify',
        koa: 'Koa',
        '@hapi/hapi': 'hapi',
        '@nestjs/core': 'NestJS',
        next: 'Next.js',
        nuxt: 'Nuxt',
        hono: 'Hono',
        '@remix-run/node': 'Remix',
    },
    pypi: {
        fastapi: 'FastAPI',
        flask: 'Flask',
        django: 'Django',
        starlette: 'Starlette',
        aiohttp: 'aiohttp',
        celery: 'Celery',
        sanic: 'Sanic',
        tornado: 'Tornado',
    },
    go: {
        'github.com/gin-gonic/gin': 'Gin',
        'github.com/labstack/echo/v4': 'Echo',
        'github.com/gofiber/fiber/v2': 'Fiber',
        'github.com/go-chi/chi/v5': 'chi',
    },
    maven: {
        'spring-boot-starter-web': 'Spring Boot',
        'spring-boot-starter-webmvc': 'Spring Boot',
        'spring-boot-starter-webflux': 'Spring WebFlux',
        // Spring Cloud server starters: each runs a server of its own.
        'spring-cloud-starter-eureka-server': 'Spring Cloud Eureka Server',
        'spring-cloud-starter-netflix-eureka-server': 'Spring Cloud Eureka Server',
        'spring-cloud-starter-zuul': 'Spring Cloud Zuul',
        'spring-cloud-starter-netflix-zuul': 'Spring Cloud Zuul',
        'spring-cloud-starter-gateway': 'Spring Cloud Gateway',
        'spring-cloud-starter-gateway-mvc': 'Spring Cloud Gateway',
        'spring-cloud-starter-gateway-server-webflux': 'Spring Cloud Gateway',
        'spring-cloud-starter-gateway-server-webmvc': 'Spring Cloud Gateway',
        'spring-cloud-config-server': 'Spring Cloud Config Server',
        'spring-cloud-starter-oauth2': 'Spring Cloud OAuth2',
        'spring-security-oauth2-authorization-server': 'Spring Authorization Server',
        'spring-boot-starter-oauth2-authorization-server': 'Spring Authorization Server',
        'quarkus-resteasy': 'Quarkus',
        'micronaut-http-server-netty': 'Micronaut',
    },
    cargo: {
        axum: 'Axum',
        'actix-web': 'Actix Web',
        rocket: 'Rocket',
        warp: 'Warp',
        tonic: 'tonic',
    },
    rubygems: {
        rails: 'Rails',
        sinatra: 'Sinatra',
        hanami: 'Hanami',
        sidekiq: 'Sidekiq',
    },
    composer: {
        'laravel/framework': 'Laravel',
        'symfony/framework-bundle': 'Symfony',
        'slim/slim': 'Slim',
    },
    nuget: {
        'Microsoft.AspNetCore.App': 'ASP.NET Core',
        'Microsoft.NET.Sdk.Web': 'ASP.NET Core',
        MassTransit: 'MassTransit',
        'Yarp.ReverseProxy': 'YARP',
    },
}

/** A dependency name as the tables compare it. */
export function normalizeDependencyName(ecosystem: Ecosystem, name: string): string {
    const lower = name.trim().toLowerCase()
    return ecosystem === 'pypi' ? lower.replace(/[-_.]+/g, '-') : lower
}

/** An image reference as the table compares it: no digest, tag or registry host, lower-cased. */
export function normalizeImage(image: string): string {
    let name = image.trim().toLowerCase().split('@')[0] ?? ''
    const slash = name.lastIndexOf('/')
    const colon = name.indexOf(':', slash + 1)
    if (colon !== -1) name = name.slice(0, colon)
    const parts = name.split('/')
    if (parts.length > 1) {
        const first = parts[0] ?? ''
        if (first.includes('.') || first.includes(':') || first === 'localhost') parts.shift()
    }
    name = parts.join('/')
    if (name.startsWith('library/')) name = name.slice('library/'.length)
    return name
}

const IMAGE_INDEX = new Map<string, Classification>()
for (const rule of IMAGE_RULES) {
    for (const image of rule.images) {
        const normalized = normalizeImage(image)
        if (!IMAGE_INDEX.has(normalized)) IMAGE_INDEX.set(normalized, { kind: rule.kind, technology: rule.technology })
    }
}

export const ECOSYSTEMS: readonly Ecosystem[] = ['npm', 'pypi', 'go', 'maven', 'cargo', 'rubygems', 'composer', 'nuget']

const DEPENDENCY_INDEX: Record<Ecosystem, Map<string, Classification>> = {
    npm: new Map(),
    pypi: new Map(),
    go: new Map(),
    maven: new Map(),
    cargo: new Map(),
    rubygems: new Map(),
    composer: new Map(),
    nuget: new Map(),
}
for (const rule of DEPENDENCY_RULES) {
    for (const ecosystem of ECOSYSTEMS) {
        for (const name of rule[ecosystem] ?? []) {
            const key = normalizeDependencyName(ecosystem, name)
            if (!DEPENDENCY_INDEX[ecosystem].has(key)) {
                DEPENDENCY_INDEX[ecosystem].set(key, { kind: rule.kind, technology: rule.technology })
            }
        }
    }
}

const FRAMEWORK_INDEX: Record<Ecosystem, Map<string, string>> = {
    npm: new Map(),
    pypi: new Map(),
    go: new Map(),
    maven: new Map(),
    cargo: new Map(),
    rubygems: new Map(),
    composer: new Map(),
    nuget: new Map(),
}
for (const ecosystem of ECOSYSTEMS) {
    for (const [name, technology] of Object.entries(FRAMEWORK_DEPENDENCIES[ecosystem])) {
        FRAMEWORK_INDEX[ecosystem].set(normalizeDependencyName(ecosystem, name), technology)
    }
}

/**
 * The kind and technology an image names, or null for an image the table does not know. An image
 * from a publisher the table does not list is known by its own name: `acme/postgres` is PostgreSQL.
 */
export function classifyImage(image: string): Classification | null {
    const name = normalizeImage(image)
    const found = IMAGE_INDEX.get(name) ?? IMAGE_INDEX.get(name.slice(name.lastIndexOf('/') + 1))
    return found ? { ...found } : null
}

const GATEWAY_TECHNOLOGIES = new Set(IMAGE_RULES.filter((rule) => rule.kind === 'gateway').map((rule) => rule.technology))

/** Whether a technology of the image or framework table is a gateway or reverse proxy. */
export function isGatewayTechnology(technology: string): boolean {
    return GATEWAY_TECHNOLOGIES.has(technology)
}

/** The kind and technology a client-library dependency names, or null when it is not one. */
export function classifyDependency(ecosystem: Ecosystem, name: string): Classification | null {
    const found = DEPENDENCY_INDEX[ecosystem].get(normalizeDependencyName(ecosystem, name))
    return found ? { ...found } : null
}

/** The framework a dependency names, or null when it is not a listed server framework. */
export function frameworkFor(ecosystem: Ecosystem, name: string): string | null {
    return FRAMEWORK_INDEX[ecosystem].get(normalizeDependencyName(ecosystem, name)) ?? null
}
