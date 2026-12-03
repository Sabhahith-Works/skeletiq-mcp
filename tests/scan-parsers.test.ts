import { describe, expect, it } from 'vitest'

import { parseYamlDocuments } from '../src/scan/parsers.js'

const OPTION = { cloudFormationTags: true }

describe('parseYamlDocuments with cloudFormationTags', () => {
    it('a short-form Ref and its long form parse to the same value', () => {
        const short = parseYamlDocuments('Queue: !Ref Jobs\n', OPTION)[0]?.value
        const long = parseYamlDocuments('Queue:\n  Ref: Jobs\n', OPTION)[0]?.value
        expect(short).toEqual({ Queue: { Ref: 'Jobs' } })
        expect(short).toEqual(long)
    })

    it('GetAtt splits at the first dot', () => {
        expect(parseYamlDocuments('Arn: !GetAtt Jobs.Outputs.Arn\n', OPTION)[0]?.value).toEqual({
            Arn: { 'Fn::GetAtt': ['Jobs', 'Outputs.Arn'] },
        })
        expect(parseYamlDocuments('Arn: !GetAtt [Jobs, Arn]\n', OPTION)[0]?.value).toEqual({
            Arn: { 'Fn::GetAtt': ['Jobs', 'Arn'] },
        })
    })

    it('other functions become their long form, nested ones included', () => {
        expect(parseYamlDocuments('A: !Sub "x-${B}"\nC: !Join [",", [!Ref D, e]]\nF: !Condition Prod\n', OPTION)[0]?.value).toEqual({
            A: { 'Fn::Sub': 'x-${B}' },
            C: { 'Fn::Join': [',', [{ Ref: 'D' }, 'e']] },
            F: { Condition: 'Prod' },
        })
    })

    it('without the option a tagged value is still the plain string', () => {
        expect(parseYamlDocuments('Queue: !Ref Jobs\nArn: !GetAtt Jobs.Arn\n')[0]?.value).toEqual({
            Queue: 'Jobs',
            Arn: 'Jobs.Arn',
        })
    })
})
