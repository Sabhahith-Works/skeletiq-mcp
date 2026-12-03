import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readSpringConfig } from '../src/scan/readers/spring.js'
import { scanRepo } from '../src/scan/scan.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-spring-'))
})
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

async function put(rel: string, content: string): Promise<void> {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
}

async function run() {
    const walked = await walkRepo(root)
    return readSpringConfig(walked.files, (rel) => readRepoFile(root, rel))
}

function pom(artifactId: string, dependency: string): string {
    return `<project>
  <artifactId>${artifactId}</artifactId>
  <dependencies>
    <dependency>
      <artifactId>${dependency}</artifactId>
    </dependency>
  </dependencies>
</project>
`
}

const AUTH_YML = `server:
  port: 9999
spring:
  application:
    name: auth-server
  datasource:
    url: jdbc:mysql://192.168.99.100:33306/default?useSSL=false
    username: default
`

describe('readSpringConfig', () => {
    it('gives a store for a datasource JDBC URL, connected from the module', async () => {
        await put('auth/pom.xml', pom('auth', 'spring-boot-starter-web'))
        await put('auth/src/main/resources/application.yml', AUTH_YML)
        const result = await run()
        expect(result.units).toEqual([
            {
                key: 'spring:mysql',
                canonical_key: 'spring:mysql',
                identity: 'weak',
                kind: 'database',
                name: 'mysql',
                technology: 'MySQL',
                state: 'declared',
                source: 'spring',
                evidence: [{ path: 'auth/src/main/resources/application.yml', start_line: 7, end_line: 7 }],
            },
        ])
        expect(result.connections).toEqual([
            {
                key: 'manifest:auth->spring:mysql',
                source: 'manifest:auth',
                target: 'spring:mysql',
                protocol: null,
                evidence: [{ path: 'auth/src/main/resources/application.yml', start_line: 7, end_line: 7 }],
            },
        ])
        expect(result.skipped).toEqual([])
    })

    it('names a store after a bare JDBC host, in a profile properties file', async () => {
        await put('orders/build.gradle', "plugins { id 'org.springframework.boot' }\n")
        await put(
            'orders/src/main/resources/application-prod.properties',
            '# prod\nspring.datasource.url=jdbc:postgresql://orders-db:5432/orders\nserver.port=8080\n',
        )
        const result = await run()
        expect(result.units.map((u) => [u.key, u.name, u.technology, u.evidence[0]?.start_line])).toEqual([
            ['spring:orders-db', 'orders-db', 'PostgreSQL', 2],
        ])
        expect(result.connections.map((c) => [c.source, c.target])).toEqual([['manifest:orders', 'spring:orders-db']])
    })

    it('reads escaped and continued values in a properties file', async () => {
        await put('orders/build.gradle', "plugins { id 'org.springframework.boot' }\n")
        await put(
            'orders/src/main/resources/application.properties',
            [
                'spring.datasource.url=jdbc\\:postgresql\\://orders-db\\:5432/orders',
                'billing.url=http\\://billing\\:8080/',
                '# a comment ending with a backslash \\',
                'spring.datasource.replica-url=jdbc:mysql://\\',
                '    replica-db:3306/orders',
                'server.port=8080',
                '',
            ].join('\n'),
        )
        const result = await run()
        expect(result.units.map((u) => [u.key, u.technology, u.evidence])).toEqual([
            ['spring:orders-db', 'PostgreSQL', [{ path: 'orders/src/main/resources/application.properties', start_line: 1, end_line: 1 }]],
            ['spring:replica-db', 'MySQL', [{ path: 'orders/src/main/resources/application.properties', start_line: 4, end_line: 5 }]],
        ])
        expect(result.connections).toEqual([
            {
                key: 'manifest:orders->spring:orders-db',
                source: 'manifest:orders',
                target: 'spring:orders-db',
                protocol: null,
                evidence: [{ path: 'orders/src/main/resources/application.properties', start_line: 1, end_line: 1 }],
            },
            {
                key: 'manifest:orders->name:billing',
                source: 'manifest:orders',
                target: 'name:billing',
                protocol: null,
                evidence: [{ path: 'orders/src/main/resources/application.properties', start_line: 2, end_line: 2, match: { token: 'billing', in: 'lines' } }],
            },
            {
                key: 'manifest:orders->spring:replica-db',
                source: 'manifest:orders',
                target: 'spring:replica-db',
                protocol: null,
                evidence: [{ path: 'orders/src/main/resources/application.properties', start_line: 4, end_line: 5 }],
            },
        ])
        expect(result.skipped).toEqual([])
    })

    it('gives a connection for a service URL whose host is a module, and a named target otherwise', async () => {
        await put('users/pom.xml', pom('users', 'spring-boot-starter-web'))
        await put('users/src/main/resources/application.yml', 'spring:\n  application:\n    name: USER-SERVICE\n')
        await put('gateway/pom.xml', pom('gateway', 'spring-boot-starter-web'))
        await put(
            'gateway/src/main/resources/application.yaml',
            `spring:
  application:
    name: gateway
  cloud:
    gateway:
      routes:
        - id: users
          uri: lb://USER-SERVICE
        - id: billing
          uri: http://billing:8080/
        - id: self
          uri: http://gateway:8080/
eureka:
  client:
    serviceUrl:
      defaultZone: http://localhost:8761/eureka/
`,
        )
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.connections).toEqual([
            {
                key: 'manifest:gateway->manifest:users',
                source: 'manifest:gateway',
                target: 'manifest:users',
                protocol: null,
                evidence: [{ path: 'gateway/src/main/resources/application.yaml', start_line: 8, end_line: 8, match: { token: 'user-service', in: 'lines' } }],
            },
            {
                key: 'manifest:gateway->name:billing',
                source: 'manifest:gateway',
                target: 'name:billing',
                protocol: null,
                evidence: [{ path: 'gateway/src/main/resources/application.yaml', start_line: 10, end_line: 10, match: { token: 'billing', in: 'lines' } }],
            },
        ])
    })

    it('gives a Zipkin server for a Zipkin base URL on a local host, cited from its key', async () => {
        await put('dept/pom.xml', pom('dept', 'spring-boot-starter-web'))
        await put('dept/src/main/resources/application.yml', 'spring:\n  zipkin:\n    base-url: http://127.0.0.1:9411/\n')
        const result = await run()
        expect(result.units.map((u) => [u.key, u.name, u.kind, u.technology])).toEqual([['spring:zipkin-server', 'zipkin-server', 'service', 'Zipkin']])
        expect(result.units[0]?.evidence).toEqual([
            { path: 'dept/src/main/resources/application.yml', start_line: 2, end_line: 3, match: { token: 'zipkin', in: 'lines' } },
        ])
        expect(result.connections.map((c) => c.key)).toEqual(['manifest:dept->spring:zipkin-server'])
    })

    it('gives nothing for a placeholder URL, an embedded database or a test config, and no error', async () => {
        await put('svc/pom.xml', pom('svc', 'spring-boot-starter-web'))
        await put(
            'svc/src/main/resources/application.yml',
            `spring:
  datasource:
    url: jdbc:mysql://\${DB_HOST:localhost}:3306/app
  zipkin:
    base-url: \${ZIPKIN_URL}
eureka:
  client:
    serviceUrl:
      defaultZone: http://\${EUREKA_HOST}:8761/eureka/
---
spring:
  datasource:
    url: jdbc:h2:mem:testdb
`,
        )
        await put('svc/src/test/resources/application.yml', 'spring:\n  datasource:\n    url: jdbc:mysql://test-db:3306/app\n')
        const result = await run()
        expect(result.units).toEqual([])
        expect(result.connections).toEqual([])
        expect(result.skipped).toEqual([])
    })

    it('skips an unparseable file with its line and an unreadable one', async () => {
        await put('a/src/main/resources/application.yml', 'spring:\n  datasource: [\n')
        await put('b/src/main/resources/application.properties', 'spring.datasource.url=jdbc:mysql://db/app\n')
        const walked = await walkRepo(root)
        const result = await readSpringConfig(walked.files, (rel) => (rel.startsWith('b/') ? Promise.resolve(null) : readRepoFile(root, rel)))
        expect(result.units).toEqual([])
        expect(result.skipped).toContainEqual({ path: 'b/src/main/resources/application.properties', reason: 'unreadable' })
        expect(result.skipped.find((s) => s.path === 'a/src/main/resources/application.yml')?.reason).toBe('unparseable')
    })
})

describe('Spring in the scan', () => {
    it('makes a module with a Spring Cloud server starter a service', async () => {
        await put('discovery/pom.xml', pom('discovery', 'spring-cloud-starter-eureka-server'))
        await put('gateway/pom.xml', pom('gateway', 'spring-cloud-starter-zuul'))
        await put('auth/pom.xml', pom('auth', 'spring-cloud-starter-oauth2'))
        await put('config/pom.xml', pom('config', 'spring-cloud-config-server'))
        await put('lib/pom.xml', pom('lib', 'spring-cloud-starter-eureka'))
        const sheet = await scanRepo(root)
        expect(sheet.units.map((u) => [u.key, u.kind, u.technology])).toEqual([
            ['manifest:auth', 'service', 'Spring Cloud OAuth2'],
            ['manifest:config', 'service', 'Spring Cloud Config Server'],
            ['manifest:discovery', 'service', 'Spring Cloud Eureka Server'],
            ['manifest:gateway', 'gateway', 'Spring Cloud Zuul'],
        ])
    })

    it('resolves a named target to the unit of that name and drops one no unit has', async () => {
        await put('billing/pom.xml', pom('billing', 'spring-boot-starter-web'))
        await put('gateway/pom.xml', pom('gateway', 'spring-boot-starter-web'))
        await put('gateway/src/main/resources/application.yml', 'routes:\n  billing: http://billing:8080/\n  ledger: http://ledger:8080/\n')
        const sheet = await scanRepo(root)
        expect(sheet.connections.map((c) => [c.source, c.target])).toEqual([['manifest:gateway', 'manifest:billing']])
    })

    it('folds a store named after a bare host into the compose service of that name', async () => {
        await put('docker-compose.yml', 'services:\n  orders-db:\n    image: postgres:16\n')
        await put('orders/pom.xml', pom('orders', 'spring-boot-starter-web'))
        await put('orders/src/main/resources/application.yml', 'spring:\n  datasource:\n    url: jdbc:postgresql://orders-db:5432/orders\n')
        const sheet = await scanRepo(root)
        expect(sheet.units.filter((u) => u.name === 'orders-db').map((u) => u.key)).toEqual(['compose:orders-db'])
        expect(sheet.connections.map((c) => [c.source, c.target])).toEqual([['manifest:orders', 'compose:orders-db']])
    })
})

describe('connections between Spring modules', () => {
    const module = async (dir: string, name: string, config: string, file = 'application.yml') => {
        await put(`${dir}/pom.xml`, pom(dir, 'spring-boot-starter-web'))
        await put(`${dir}/src/main/resources/${file}`, `spring.application.name: ${name}\n${config}`)
    }
    const links = (result: Awaited<ReturnType<typeof run>>) => result.connections.map((c) => [c.source, c.target, c.evidence[0]?.path, c.evidence[0]?.start_line, c.evidence[0]?.match?.token])

    it('a localhost URL is the one module on that port', async () => {
        await module('discovery', 'discovery', 'server.port: 8761\n')
        await module('cart', 'cart', 'server.port: ${PORT:8080}\nzone: ${ZONE:http://localhost:8761/eureka/}\nself: http://localhost:8080\nother: http://localhost:9999\n')
        expect(links(await run())).toEqual([['manifest:cart', 'manifest:discovery', 'cart/src/main/resources/application.yml', 3, '8761']])
        await module('second', 'second', 'server.port: 8761\n')
        expect(links(await run())).toEqual([])
    })

    it('reads bootstrap files and a config server import', async () => {
        await module('config', 'config-server', 'server.port: 8888\n')
        await module('a', 'a', 'spring.cloud.config.uri: http://localhost:8888\n', 'bootstrap.yml')
        await module('b', 'b', 'spring.config.import: optional:configserver:http://config-server:8888\n')
        expect(links(await run())).toEqual([
            ['manifest:a', 'manifest:config', 'a/src/main/resources/bootstrap.yml', 2, '8888'],
            ['manifest:b', 'manifest:config', 'b/src/main/resources/application.yml', 2, 'config-server'],
        ])
    })

    it('a service id, a host key and a broker list name the part they reach', async () => {
        await module('orders', 'Order-Service', '')
        await module('edge', 'edge', 'zuul.routes.one.serviceId: order-service\nspring.rabbitmq.host: rabbit\nspring.kafka.bootstrap-servers: kafka-1:9092,kafka-2:9092\nspring.redis.host: localhost\n')
        expect(links(await run()).map((l) => [l[1], l[3]])).toEqual([
            ['manifest:orders', 2],
            ['name:rabbit', 3],
            ['name:kafka-1', 4],
            ['name:kafka-2', 4],
        ])
    })

    it('a gateway route connects to a module whose pom names the Spring MVC starter', async () => {
        await module('edge', 'edge', 'spring.cloud.gateway.routes[0].uri: lb://vets\n')
        await put('vets-module/pom.xml', pom('vets-module', 'spring-boot-starter-webmvc'))
        await put('vets-module/src/main/resources/application.yml', 'spring.application.name: vets\n')
        const sheet = await scanRepo(root)
        expect(sheet.units.find((u) => u.key === 'manifest:vets-module')).toMatchObject({ kind: 'service', technology: 'Spring Boot' })
        expect(sheet.connections).toMatchObject([
            { source: 'manifest:edge', target: 'manifest:vets-module', evidence: [{ path: 'edge/src/main/resources/application.yml', start_line: 2, match: { token: 'vets' } }] },
        ])
    })

    it('a config server repository or a mail host names an outside service', async () => {
        await module('config', 'config', 'spring.cloud.config.server.git.uri: https://github.com/acme/settings\ninfo.url: https://github.com/acme/app\n')
        await module('mailer', 'mailer', 'spring.mail.host: smtp.gmail.com\n')
        const result = await run()
        expect(result.units.map((u) => [u.key, u.state])).toEqual([['third-party:GitHub', 'observed'], ['third-party:Gmail SMTP', 'observed']])
        expect(links(result)).toEqual([
            ['manifest:config', 'third-party:GitHub', 'config/src/main/resources/application.yml', 2, 'github.com'],
            ['manifest:mailer', 'third-party:Gmail SMTP', 'mailer/src/main/resources/application.yml', 2, 'smtp.gmail.com'],
        ])
    })

    it('a file a config server serves belongs to the application it is named after, and its application.yml to all of them', async () => {
        await module('config', 'config', 'spring.cloud.config.server.native.search-locations: classpath:/shared\n')
        await module('orders', 'orders', '', 'bootstrap.yml')
        await module('billing', 'billing', '', 'bootstrap.yml')
        await put('config/src/main/resources/shared/orders.yml', 'spring.data.mongodb.host: orders-db\n')
        await put('config/src/main/resources/shared/billing.yml', 'server.port: 7000\n')
        await put('config/src/main/resources/shared/application.yml', 'zone: http://registry:8761\n')
        expect(links(await run()).map((l) => l.slice(0, 4))).toEqual([
            ['manifest:orders', 'name:orders-db', 'config/src/main/resources/shared/orders.yml', 1],
            ['manifest:billing', 'name:registry', 'config/src/main/resources/shared/application.yml', 1],
            ['manifest:orders', 'name:registry', 'config/src/main/resources/shared/application.yml', 1],
        ])
    })
})
