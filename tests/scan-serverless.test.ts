import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { scanRepo } from '../src/scan/scan.js'
import { readServerless } from '../src/scan/readers/serverless.js'
import { readRepoFile, walkRepo } from '../src/scan/walk.js'

let root: string
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scan-sls-'))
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
    return readServerless(walked.files, (rel) => readRepoFile(root, rel))
}

const SERVERLESS = `service: shop
provider:
  name: aws
functions:
  worker:
    handler: worker.handle
    events:
      - sqs:
          arn:
            Fn::GetAtt: [JobsQueue, Arn]
      - schedule: rate(5 minutes)
  notifier:
    handler: n.handle
    events:
      - sns: order-events
      - s3: uploads
      - stream:
          type: dynamodb
          arn: !GetAtt Orders.StreamArn
  api:
    handler: a.handle
    events:
      - http:
          path: /x
          method: get
      - httpApi: 'GET /y'
  idle:
    handler: i.handle
resources:
  Resources:
    JobsQueue:
      Type: AWS::SQS::Queue
    Orders:
      Type: AWS::DynamoDB::Table
`

const SAM = `AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Resources:
  Handler:
    Type: AWS::Serverless::Function
    Properties:
      Events:
        Jobs:
          Type: SQS
          Properties:
            Queue: !GetAtt Jobs.Arn
        Topic:
          Type: SNS
          Properties:
            Topic: !Ref Events
        Files:
          Type: S3
          Properties:
            Bucket: !Ref Assets
        Rows:
          Type: DynamoDB
          Properties:
            Stream: !GetAtt Table.StreamArn
        Foreign:
          Type: SQS
          Properties:
            Queue: arn:aws:sqs:us-east-1:1:other
        Plain:
          Type: SNS
          Properties:
            Topic: Events
  Jobs:
    Type: AWS::SQS::Queue
  Events:
    Type: AWS::SNS::Topic
  Assets:
    Type: AWS::S3::Bucket
  Table:
    Type: AWS::DynamoDB::Table
  Db:
    Type: AWS::RDS::DBInstance
  Cluster:
    Type: AWS::RDS::DBCluster
  Cache:
    Type: AWS::ElastiCache::ReplicationGroup
  Gw:
    Type: AWS::Serverless::Api
  Rest:
    Type: AWS::ApiGateway::RestApi
  Raw:
    Type: AWS::Lambda::Function
  Other:
    Type: AWS::Unknown::Thing
`

describe('readServerless', () => {
    it('a serverless.yml function is a service and a schedule event gives no connection', async () => {
        await put('serverless.yml', SERVERLESS)
        const result = await run()
        expect(result.units.find((u) => u.name === 'worker')).toMatchObject({
            kind: 'service',
            state: 'declared',
            evidence: [{ path: 'serverless.yml', start_line: 5, end_line: 11 }],
        })
        expect(result.units.find((u) => u.name === 'idle')).toMatchObject({
            kind: 'service',
            evidence: [{ path: 'serverless.yml', start_line: 27, end_line: 28 }],
        })
        expect(result.connections.filter((c) => c.source.endsWith('functions.idle'))).toEqual([])
        expect(result.signals).toEqual([])
    })

    it('sqs and stream events connect the function to the resource, as source to target', async () => {
        await put('serverless.yml', SERVERLESS)
        const result = await run()
        const queue = result.units.find((u) => u.name === 'JobsQueue')
        expect(queue).toMatchObject({ kind: 'queue' })
        expect(result.connections.find((c) => c.target === queue?.key)).toMatchObject({
            source: 'serverless:serverless.yml:functions.worker',
            evidence: [{ path: 'serverless.yml', start_line: 8, end_line: 10, match: { token: 'JobsQueue', in: 'lines' } }],
        })
        const table = result.units.find((u) => u.name === 'Orders')
        expect(table).toMatchObject({ kind: 'database' })
        expect(result.connections.find((c) => c.target === table?.key)).toMatchObject({
            source: 'serverless:serverless.yml:functions.notifier',
            evidence: [{ path: 'serverless.yml', start_line: 17, end_line: 19, match: { token: 'Orders', in: 'lines' } }],
        })
    })

    it('sns and s3 events that name a topic or bucket give a unit and a connection', async () => {
        await put('serverless.yml', SERVERLESS)
        const result = await run()
        const topic = result.units.find((u) => u.name === 'order-events')
        const bucket = result.units.find((u) => u.name === 'uploads')
        expect(topic).toMatchObject({ kind: 'queue' })
        expect(bucket).toMatchObject({ kind: 'storage' })
        const lines = new Map([['order-events', 15], ['uploads', 16]])
        for (const unit of [topic, bucket]) {
            const connection = result.connections.find((c) => c.target === unit?.key)
            expect(connection?.source).toBe('serverless:serverless.yml:functions.notifier')
            const line = lines.get(unit?.name ?? '')
            expect(connection?.evidence).toEqual([
                { path: 'serverless.yml', start_line: line, end_line: line, match: { token: unit?.name, in: 'lines' } },
            ])
        }
    })

    it('http and httpApi events give one gateway unit', async () => {
        await put('serverless.yml', SERVERLESS)
        const result = await run()
        const gateways = result.units.filter((u) => u.kind === 'gateway')
        expect(gateways).toHaveLength(1)
        expect(gateways[0]).toMatchObject({ name: 'shop API', evidence: [{ path: 'serverless.yml', start_line: 23, end_line: 25, match: { token: 'http', in: 'lines' } }] })
    })

    it('a SAM template reads each resource type as its kind', async () => {
        await put('template.yaml', SAM)
        const result = await run()
        const kind = (name: string) => result.units.find((u) => u.name === name)?.kind
        expect(kind('Handler')).toBe('service')
        expect(kind('Raw')).toBe('service')
        expect(kind('Jobs')).toBe('queue')
        expect(kind('Events')).toBe('queue')
        expect(kind('Table')).toBe('database')
        expect(kind('Db')).toBe('database')
        expect(kind('Cluster')).toBe('database')
        expect(kind('Assets')).toBe('storage')
        expect(kind('Cache')).toBe('cache')
        expect(kind('Gw')).toBe('gateway')
        expect(kind('Rest')).toBe('gateway')
        expect(kind('Other')).toBeUndefined()
        const lineOf = (name: string) => result.units.find((u) => u.name === name)?.evidence[0]
        expect(lineOf('Handler')).toMatchObject({ start_line: 4, end_line: 31 })
        expect(lineOf('Events')).toMatchObject({ start_line: 34, end_line: 35 })
        expect(lineOf('Assets')).toMatchObject({ start_line: 36, end_line: 37 })
        expect(lineOf('Table')).toMatchObject({ start_line: 38, end_line: 39 })
        expect(lineOf('Db')).toMatchObject({ start_line: 40, end_line: 41 })
        expect(lineOf('Cluster')).toMatchObject({ start_line: 42, end_line: 43 })
        expect(lineOf('Cache')).toMatchObject({ start_line: 44, end_line: 45 })
        expect(lineOf('Gw')).toMatchObject({ start_line: 46, end_line: 47 })
        expect(lineOf('Rest')).toMatchObject({ start_line: 48, end_line: 49 })
        expect(lineOf('Raw')).toMatchObject({ start_line: 50, end_line: 51 })
        expect(result.units.find((u) => u.name === 'Jobs')?.evidence).toEqual([
            { path: 'template.yaml', start_line: 32, end_line: 33 },
        ])
    })

    it('a SAM function event whose source is a Ref or GetAtt gives a declared connection to it', async () => {
        await put('template.yaml', SAM)
        const result = await run()
        const handler = 'serverless:template.yaml:Resources.Handler'
        expect(result.connections.map((c) => c.target).sort()).toEqual(
            ['Assets', 'Events', 'Jobs', 'Table'].map((id) => `serverless:template.yaml:Resources.${id}`),
        )
        for (const c of result.connections) expect(c.source).toBe(handler)
        expect(result.connections.find((c) => c.target.endsWith('.Jobs'))?.evidence).toEqual([
            { path: 'template.yaml', start_line: 9, end_line: 11, match: { token: 'Jobs', in: 'lines' } },
        ])
    })

    it('an event that refers to a resource outside the template is a signal, not a connection', async () => {
        await put('template.yaml', SAM)
        const result = await run()
        expect(result.connections.some((c) => c.target.includes('other'))).toBe(false)
        expect(result.signals.map((s) => s.name).sort()).toEqual(['SNS:Plain', 'SQS:Foreign'])
        for (const s of result.signals) expect(s).toMatchObject({ kind: 'dependency', from: 'serverless:template.yaml:Resources.Handler' })
    })

    it('a template.yaml that is not CloudFormation gives nothing', async () => {
        await put('template.yaml', 'title: page\nResources:\n  A:\n    Type: AWS::SQS::Queue\n')
        const result = await run()
        expect(result).toMatchObject({ units: [], connections: [], signals: [], skipped: [] })
    })

    it('a broken template.yaml with no CloudFormation marker gives nothing', async () => {
        await put('template.yaml', 'title: {{ .Values.x }}\nbody: [\n')
        const result = await run()
        expect(result.skipped).toEqual([])
        expect(result.units).toEqual([])
    })

    it('an unparseable template is unparseable', async () => {
        await put('template.yaml', 'AWSTemplateFormatVersion: x\nResources: [\n')
        const result = await run()
        expect(result.skipped).toMatchObject([{ path: 'template.yaml', reason: 'unparseable' }])
    })

    it('the shorthand sqs and stream forms connect to a declared resource', async () => {
        await put(
            'serverless.yml',
            `service: shop
functions:
  w:
    handler: w.h
    events:
      - sqs: !GetAtt JobsQueue.Arn
      - stream: !GetAtt Orders.StreamArn
      - sns: !Ref Topic
resources:
  Resources:
    JobsQueue:
      Type: AWS::SQS::Queue
      Properties:
        QueueName: real-name
    Orders:
      Type: AWS::DynamoDB::Table
    Topic:
      Type: AWS::SNS::Topic
`,
        )
        const result = await run()
        expect(result.signals).toEqual([])
        expect(result.connections.map((c) => c.target).sort()).toEqual(
            ['JobsQueue', 'Orders', 'Topic'].map((id) => `serverless:serverless.yml:Resources.${id}`),
        )
        const queue = result.connections.find((c) => c.target.endsWith('JobsQueue'))
        expect(queue?.evidence).toEqual([
            { path: 'serverless.yml', start_line: 6, end_line: 6, match: { token: 'JobsQueue', in: 'lines' } },
        ])
        expect(result.units.find((u) => u.name === 'real-name')).toMatchObject({ kind: 'queue' })
    })

    it('an sns arn reference wins over topicName and makes no second topic', async () => {
        await put(
            'serverless.yml',
            `service: shop
functions:
  w:
    handler: w.h
    events:
      - sns:
          arn: !Ref SuperTopic
          topicName: MyCustomTopic
resources:
  Resources:
    SuperTopic:
      Type: AWS::SNS::Topic
`,
        )
        const result = await run()
        expect(result.units.filter((u) => u.kind === 'queue')).toHaveLength(1)
        expect(result.units.some((u) => u.name === 'MyCustomTopic')).toBe(false)
        expect(result.connections.map((c) => c.target)).toEqual(['serverless:serverless.yml:Resources.SuperTopic'])
    })

    it('variable expressions are not taken as names', async () => {
        await put(
            'serverless.yml',
            `service: \${self:custom.app}
functions:
  w:
    handler: w.h
    events:
      - s3: \${self:custom.bucket}
      - sns: \${self:custom.topic}
      - http: GET /x
resources:
  Resources:
    Orders:
      Type: AWS::DynamoDB::Table
      Properties:
        TableName: \${self:service}-orders-\${sls:stage}
`,
        )
        const result = await run()
        expect(result.units.map((u) => u.name).sort()).toEqual(['API Gateway', 'Orders', 'w'])
        expect(result.connections).toEqual([])
        expect(result.signals.map((s) => s.name).sort()).toEqual(['s3:0', 'sns:1'])
    })

    it('an ImportValue event is a signal and no connection', async () => {
        await put(
            'template.yaml',
            `AWSTemplateFormatVersion: '2010-09-09'
Resources:
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      Events:
        Q:
          Type: SQS
          Properties:
            Queue: !ImportValue other-stack-queue
`,
        )
        const result = await run()
        expect(result.connections).toEqual([])
        expect(result.signals).toMatchObject([{ name: 'SQS:Q', kind: 'dependency' }])
    })
})

describe('scanRepo on serverless files', () => {
    it('a serverless.yml gives declared functions and resources with key-line citations and its connections', async () => {
        await put('serverless.yml', SERVERLESS)
        const sheet = await scanRepo(root)
        const unit = (name: string) => sheet.units.find((u) => u.name === name)
        for (const name of ['worker', 'notifier', 'idle', 'JobsQueue', 'Orders']) expect(unit(name)?.state).toBe('declared')
        expect(unit('worker')?.evidence[0]).toMatchObject({ start_line: 5, end_line: 11 })
        expect(unit('JobsQueue')?.evidence[0]).toMatchObject({ start_line: 31, end_line: 32 })
        expect(unit('Orders')?.evidence[0]).toMatchObject({ start_line: 33, end_line: 34 })
        expect(sheet.connections.some((c) => c.target === unit('JobsQueue')?.key && c.source === unit('worker')?.key)).toBe(true)
    })

    it('a SAM template gives declared units and connections', async () => {
        await put('template.yaml', SAM)
        const sheet = await scanRepo(root)
        const unit = (name: string) => sheet.units.find((u) => u.name === name)
        for (const name of ['Handler', 'Jobs', 'Events', 'Assets', 'Table']) expect(unit(name)?.state).toBe('declared')
        expect(unit('Jobs')?.evidence[0]).toMatchObject({ start_line: 32, end_line: 33 })
        expect(sheet.connections.filter((c) => c.source === unit('Handler')?.key)).toHaveLength(4)
    })
})

describe('what a SAM template refers to', () => {
    const TEMPLATE = `AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Resources:
  Uploads:
    Type: AWS::S3::Bucket
  Events:
    Type: AWS::SNS::Topic
  Jobs:
    Type: AWS::SQS::Queue
    Properties:
      RedrivePolicy:
        deadLetterTargetArn: !GetAtt Dead.Arn
  Dead:
    Type: AWS::SQS::Queue
  Scores:
    Type: AWS::Serverless::SimpleTable
  Deliver:
    Type: AWS::SNS::Subscription
    Properties:
      TopicArn: !Ref Events
      Endpoint: !GetAtt Jobs.Arn
  Score:
    Type: AWS::Serverless::Function
    Properties:
      Tracing: Active
      Policies:
        - Statement:
            - Action: s3:GetObject
              Resource: !Sub 'arn:aws:s3:::\${Uploads}/*'
            - Action: [comprehend:DetectSentiment]
              Resource: '*'
      Environment:
        Variables:
          TABLE: !Ref Scores
          LEVEL: !Ref LogLevel
`

    it('connects a function, a topic and a queue to what they name, each cited at its line', async () => {
        await put('template.yaml', TEMPLATE)
        const result = await run()
        const short = (key: string) => key.replace('serverless:template.yaml:Resources.', '')
        expect(result.connections.map((c) => [short(c.source), short(c.target), c.evidence[0]?.start_line, c.evidence[0]?.match?.token])).toEqual([
            ['Jobs', 'Dead', 12, 'Dead'],
            ['Events', 'Jobs', 21, 'Jobs'],
            ['Score', 'Scores', 34, 'Scores'],
            ['Score', 'Uploads', 29, 'Uploads'],
            ['Score', 'third-party:AWS X-Ray', 25, 'Active'],
            ['Score', 'third-party:Amazon Comprehend', 30, 'comprehend:DetectSentiment'],
        ])
        expect(result.units.find((u) => u.name === 'Scores')).toMatchObject({ kind: 'database', technology: 'Amazon DynamoDB', evidence: [{ start_line: 15, end_line: 16 }] })
        expect(result.units.filter((u) => u.kind === 'external').map((u) => u.state)).toEqual(['observed', 'observed'])
    })

    it('a topic or bucket connects to the queue or topic it delivers to, and a function to the topic or bucket that triggers it', async () => {
        const text = `AWSTemplateFormatVersion: '2010-09-09'
Resources:
  Work:
    Type: AWS::SQS::Queue
  Handler:
    Type: AWS::Lambda::Function
  Inline:
    Type: AWS::SNS::Topic
    Properties:
      Subscription:
        - Protocol: sqs
          Endpoint: !GetAtt Work.Arn
        - Protocol: lambda
          Endpoint: !GetAtt Handler.Arn
  Plain:
    Type: AWS::SNS::Topic
  Deliver:
    Type: AWS::SNS::Subscription
    Properties:
      TopicArn: !Ref Plain
      Protocol: lambda
      Endpoint: !GetAtt Handler.Arn
  Files:
    Type: AWS::S3::Bucket
    Properties:
      NotificationConfiguration:
        LambdaConfigurations:
          - Event: s3:ObjectCreated:*
            Function: !GetAtt Handler.Arn
        QueueConfigurations:
          - Event: s3:ObjectCreated:*
            Queue: !GetAtt Work.Arn
        TopicConfigurations:
          - Event: s3:ObjectRemoved:*
            Topic: !Ref Plain
`
        await put('template.yaml', text)
        const short = (key: string) => key.replace('serverless:template.yaml:Resources.', '')
        expect((await run()).connections.map((c) => [short(c.source), short(c.target), c.evidence[0]?.start_line, c.evidence[0]?.match?.token])).toEqual([
            ['Inline', 'Work', 12, 'Work'],
            ['Handler', 'Inline', 14, 'Handler'],
            ['Handler', 'Plain', 22, 'Handler'],
            ['Handler', 'Files', 29, 'Handler'],
            ['Files', 'Work', 32, 'Work'],
            ['Files', 'Plain', 35, 'Plain'],
        ])
    })
})
