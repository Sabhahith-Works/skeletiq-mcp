/**
 * The third-party service rule table: which environment-variable prefixes and client-library
 * dependencies name an outside service. It is data; the functions below only look names up.
 *
 * A variable name is compared upper-cased: it matches a prefix when it equals it or continues
 * with `_`. A dependency is compared by its exact lower-cased name (PyPI names folded as in
 * `normalizeDependencyName`). Nothing else matches.
 */

import type { Ecosystem } from './technologies.js'
import { ECOSYSTEMS, normalizeDependencyName } from './technologies.js'

export interface ThirdPartyService {
    name: string
    /** Upper-case prefixes of variable names. */
    envPrefixes: string[]
    dependencies: Record<Ecosystem, string[]>
}

type LegacyEcosystem = 'npm' | 'pypi' | 'go' | 'maven'

interface ThirdPartyEntry {
    name: string
    envPrefixes: string[]
    dependencies: Record<LegacyEcosystem, string[]> & Partial<Record<Exclude<Ecosystem, LegacyEcosystem>, string[]>>
}

const none: string[] = []

const ENTRIES: ThirdPartyEntry[] = [
    { name: 'Stripe', envPrefixes: ['STRIPE'], dependencies: { npm: ['stripe', '@stripe/stripe-js'], pypi: ['stripe'], go: ['github.com/stripe/stripe-go', 'github.com/stripe/stripe-go/v72', 'github.com/stripe/stripe-go/v73', 'github.com/stripe/stripe-go/v74', 'github.com/stripe/stripe-go/v75', 'github.com/stripe/stripe-go/v76', 'github.com/stripe/stripe-go/v77', 'github.com/stripe/stripe-go/v78', 'github.com/stripe/stripe-go/v79', 'github.com/stripe/stripe-go/v80', 'github.com/stripe/stripe-go/v81', 'github.com/stripe/stripe-go/v82'], maven: ['stripe-java'], cargo: ['async-stripe'], rubygems: ['stripe'], composer: ['stripe/stripe-php'], nuget: ['Stripe.net'] } },
    { name: 'Razorpay', envPrefixes: ['RAZORPAY'], dependencies: { npm: ['razorpay'], pypi: ['razorpay'], go: ['github.com/razorpay/razorpay-go'], maven: ['razorpay-java'], rubygems: ['razorpay'], composer: ['razorpay/razorpay'], nuget: ['Razorpay'] } },
    { name: 'PayPal', envPrefixes: ['PAYPAL'], dependencies: { npm: ['@paypal/checkout-server-sdk', '@paypal/paypal-js'], pypi: ['paypalrestsdk', 'paypal-checkout-serversdk'], go: none, maven: none, rubygems: ['paypal-sdk-rest'], composer: ['paypal/rest-api-sdk-php', 'paypal/paypal-server-sdk'], nuget: ['PayPalCheckoutSdk', 'PayPal'] } },
    { name: 'Braintree', envPrefixes: ['BRAINTREE'], dependencies: { npm: ['braintree'], pypi: ['braintree'], go: ['github.com/braintree-go/braintree-go'], maven: ['braintree-java'], rubygems: ['braintree'], composer: ['braintree/braintree_php'], nuget: ['Braintree'] } },
    { name: 'Adyen', envPrefixes: ['ADYEN'], dependencies: { npm: ['@adyen/api-library'], pypi: ['adyen'], go: ['github.com/adyen/adyen-go-api-library'], maven: ['adyen-java-api-library'], rubygems: ['adyen-ruby-api-library'], composer: ['adyen/php-api-library'], nuget: ['Adyen'] } },
    { name: 'Sentry', envPrefixes: ['SENTRY'], dependencies: { npm: ['@sentry/node', '@sentry/browser', '@sentry/react', '@sentry/nextjs'], pypi: ['sentry-sdk'], go: ['github.com/getsentry/sentry-go'], maven: ['sentry', 'sentry-spring-boot-starter'], cargo: ['sentry'], rubygems: ['sentry-ruby', 'sentry-rails'], composer: ['sentry/sentry-laravel', 'sentry/sentry-symfony', 'sentry/sentry'], nuget: ['Sentry.AspNetCore', 'Sentry'] } },
    { name: 'Datadog', envPrefixes: ['DATADOG', 'DD'], dependencies: { npm: ['dd-trace', 'datadog-metrics'], pypi: ['ddtrace', 'datadog'], go: ['gopkg.in/datadog/dd-trace-go.v1'], maven: ['dd-trace-api', 'dd-java-agent'], rubygems: ['ddtrace', 'datadog'], composer: ['datadog/dd-trace'], nuget: ['Datadog.Trace'] } },
    { name: 'New Relic', envPrefixes: ['NEW_RELIC', 'NEWRELIC'], dependencies: { npm: ['newrelic'], pypi: ['newrelic'], go: ['github.com/newrelic/go-agent', 'github.com/newrelic/go-agent/v3'], maven: ['newrelic-api', 'newrelic-java'], rubygems: ['newrelic_rpm'], nuget: ['NewRelic.Agent.Api'] } },
    { name: 'Bugsnag', envPrefixes: ['BUGSNAG'], dependencies: { npm: ['@bugsnag/js', '@bugsnag/node'], pypi: ['bugsnag'], go: ['github.com/bugsnag/bugsnag-go', 'github.com/bugsnag/bugsnag-go/v2', 'github.com/bugsnag/bugsnag-go/v3'], maven: ['bugsnag'], rubygems: ['bugsnag'], composer: ['bugsnag/bugsnag', 'bugsnag/bugsnag-laravel'], nuget: ['Bugsnag'] } },
    { name: 'Rollbar', envPrefixes: ['ROLLBAR'], dependencies: { npm: ['rollbar'], pypi: ['rollbar'], go: ['github.com/rollbar/rollbar-go'], maven: ['rollbar-java'], rubygems: ['rollbar'], composer: ['rollbar/rollbar', 'rollbar/rollbar-laravel'], nuget: ['Rollbar'] } },
    { name: 'Resend', envPrefixes: ['RESEND'], dependencies: { npm: ['resend'], pypi: ['resend'], go: ['github.com/resend/resend-go'], maven: ['resend-java'], cargo: ['resend-rs'], rubygems: ['resend'], composer: ['resend/resend-php', 'resend/resend-laravel'], nuget: ['Resend'] } },
    { name: 'SendGrid', envPrefixes: ['SENDGRID'], dependencies: { npm: ['@sendgrid/mail'], pypi: ['sendgrid'], go: ['github.com/sendgrid/sendgrid-go'], maven: ['sendgrid-java'], rubygems: ['sendgrid-ruby'], composer: ['sendgrid/sendgrid'], nuget: ['SendGrid'] } },
    { name: 'Mailgun', envPrefixes: ['MAILGUN'], dependencies: { npm: ['mailgun.js', 'mailgun-js'], pypi: ['mailgun'], go: ['github.com/mailgun/mailgun-go', 'github.com/mailgun/mailgun-go/v3', 'github.com/mailgun/mailgun-go/v4'], maven: ['mailgun-java'], rubygems: ['mailgun-ruby'], composer: ['mailgun/mailgun-php'] } },
    { name: 'Postmark', envPrefixes: ['POSTMARK'], dependencies: { npm: ['postmark'], pypi: ['postmarker'], go: ['github.com/keighl/postmark'], maven: ['postmark'], rubygems: ['postmark', 'postmark-rails'], composer: ['wildbit/postmark-php'], nuget: ['Postmark'] } },
    { name: 'Mailchimp', envPrefixes: ['MAILCHIMP'], dependencies: { npm: ['@mailchimp/mailchimp_marketing'], pypi: ['mailchimp3', 'mailchimp-marketing'], go: none, maven: none, rubygems: ['mailchimp-marketing', 'gibbon'], composer: ['mailchimp/marketing'], nuget: ['MailChimp.Net.V3'] } },
    { name: 'Twilio', envPrefixes: ['TWILIO'], dependencies: { npm: ['twilio'], pypi: ['twilio'], go: ['github.com/twilio/twilio-go'], maven: ['twilio'], rubygems: ['twilio-ruby'], composer: ['twilio/sdk'], nuget: ['Twilio'] } },
    { name: 'Vonage', envPrefixes: ['VONAGE', 'NEXMO'], dependencies: { npm: ['@vonage/server-sdk'], pypi: ['vonage'], go: ['github.com/vonage/vonage-go-sdk'], maven: none, rubygems: ['vonage'], composer: ['vonage/client', 'vonage/client-core'], nuget: ['Vonage'] } },
    { name: 'OpenAI', envPrefixes: ['OPENAI'], dependencies: { npm: ['openai'], pypi: ['openai'], go: ['github.com/openai/openai-go', 'github.com/sashabaranov/go-openai'], maven: ['openai-java'], cargo: ['async-openai'], rubygems: ['ruby-openai', 'openai'], composer: ['openai-php/client', 'openai-php/laravel'], nuget: ['OpenAI'] } },
    { name: 'Anthropic', envPrefixes: ['ANTHROPIC'], dependencies: { npm: ['@anthropic-ai/sdk'], pypi: ['anthropic'], go: ['github.com/anthropics/anthropic-sdk-go'], maven: ['anthropic-java'], rubygems: ['anthropic'], composer: ['anthropic-ai/sdk'], nuget: ['Anthropic.SDK', 'Anthropic'] } },
    { name: 'Cohere', envPrefixes: ['COHERE'], dependencies: { npm: ['cohere-ai'], pypi: ['cohere'], go: ['github.com/cohere-ai/cohere-go'], maven: ['cohere-java'], rubygems: ['cohere-ruby'], nuget: ['Cohere'] } },
    { name: 'Google Gemini', envPrefixes: ['GEMINI'], dependencies: { npm: ['@google/generative-ai', '@google/genai'], pypi: ['google-generativeai', 'google-genai'], go: ['github.com/google/generative-ai-go'], maven: none, rubygems: ['gemini-ai'], composer: ['google-gemini-php/client'], nuget: ['Google.GenAI'] } },
    { name: 'Mistral', envPrefixes: ['MISTRAL'], dependencies: { npm: ['@mistralai/mistralai'], pypi: ['mistralai'], go: none, maven: none, rubygems: ['mistral-ai'], nuget: ['Mistral.SDK'] } },
    { name: 'Hugging Face', envPrefixes: ['HUGGINGFACE', 'HUGGING_FACE', 'HF'], dependencies: { npm: ['@huggingface/inference'], pypi: ['huggingface-hub'], go: none, maven: none, cargo: ['hf-hub'] } },
    { name: 'Google sign-in', envPrefixes: ['GOOGLE_CLIENT', 'GOOGLE_OAUTH'], dependencies: { npm: ['google-auth-library', '@react-oauth/google'], pypi: ['google-auth-oauthlib'], go: none, maven: ['google-api-client'], rubygems: ['omniauth-google-oauth2'], composer: ['league/oauth2-google'], nuget: ['Microsoft.AspNetCore.Authentication.Google'] } },
    { name: 'Auth0', envPrefixes: ['AUTH0'], dependencies: { npm: ['auth0', '@auth0/auth0-react', '@auth0/nextjs-auth0'], pypi: ['auth0-python'], go: ['github.com/auth0/go-auth0'], maven: ['auth0'], rubygems: ['auth0'], composer: ['auth0/auth0-php', 'auth0/login'], nuget: ['Auth0.AspNetCore.Authentication', 'Auth0.ManagementApi'] } },
    { name: 'Clerk', envPrefixes: ['CLERK'], dependencies: { npm: ['@clerk/clerk-sdk-node', '@clerk/nextjs', '@clerk/clerk-react'], pypi: ['clerk-backend-api'], go: ['github.com/clerk/clerk-sdk-go', 'github.com/clerk/clerk-sdk-go/v2'], maven: none, rubygems: ['clerk-sdk-ruby'], composer: ['clerkinc/backend-php'], nuget: ['Clerk.BackendAPI'] } },
    { name: 'Okta', envPrefixes: ['OKTA'], dependencies: { npm: ['@okta/okta-sdk-nodejs', '@okta/okta-auth-js'], pypi: ['okta'], go: ['github.com/okta/okta-sdk-golang', 'github.com/okta/okta-sdk-golang/v2', 'github.com/okta/okta-sdk-golang/v3', 'github.com/okta/okta-sdk-golang/v4', 'github.com/okta/okta-sdk-golang/v5'], maven: ['okta-sdk-api'], rubygems: ['oktakit'], composer: ['okta/sdk'], nuget: ['Okta.Sdk'] } },
    { name: 'Firebase', envPrefixes: ['FIREBASE'], dependencies: { npm: ['firebase', 'firebase-admin'], pypi: ['firebase-admin'], go: ['firebase.google.com/go', 'firebase.google.com/go/v4'], maven: ['firebase-admin'], rubygems: ['firebase-admin-sdk'], composer: ['kreait/firebase-php', 'kreait/laravel-firebase'], nuget: ['FirebaseAdmin'] } },
    { name: 'Supabase', envPrefixes: ['SUPABASE'], dependencies: { npm: ['@supabase/supabase-js'], pypi: ['supabase'], go: ['github.com/supabase-community/supabase-go'], maven: none, nuget: ['Supabase'] } },
    { name: 'AWS S3', envPrefixes: ['AWS_S3', 'S3'], dependencies: { npm: ['@aws-sdk/client-s3'], pypi: none, go: ['github.com/aws/aws-sdk-go-v2/service/s3'], maven: none, cargo: ['aws-sdk-s3'], rubygems: ['aws-sdk-s3'], composer: ['league/flysystem-aws-s3-v3'], nuget: ['AWSSDK.S3'] } },
    { name: 'Cloudflare R2', envPrefixes: ['R2', 'CLOUDFLARE_R2'], dependencies: { npm: none, pypi: none, go: none, maven: none } },
    { name: 'Google Cloud Storage', envPrefixes: ['GCS', 'GOOGLE_CLOUD_STORAGE'], dependencies: { npm: ['@google-cloud/storage'], pypi: ['google-cloud-storage'], go: ['cloud.google.com/go/storage'], maven: ['google-cloud-storage'], cargo: ['google-cloud-storage'], rubygems: ['google-cloud-storage'], composer: ['google/cloud-storage'], nuget: ['Google.Cloud.Storage.V1'] } },
    { name: 'Azure Blob Storage', envPrefixes: ['AZURE_STORAGE', 'AZURE_BLOB'], dependencies: { npm: ['@azure/storage-blob'], pypi: ['azure-storage-blob'], go: ['github.com/azure/azure-sdk-for-go/sdk/storage/azblob'], maven: ['azure-storage-blob'], cargo: ['azure_storage_blobs'], rubygems: ['azure-storage-blob'], composer: ['microsoft/azure-storage-blob'], nuget: ['Azure.Storage.Blobs'] } },
    { name: 'Algolia', envPrefixes: ['ALGOLIA'], dependencies: { npm: ['algoliasearch'], pypi: ['algoliasearch'], go: ['github.com/algolia/algoliasearch-client-go', 'github.com/algolia/algoliasearch-client-go/v3', 'github.com/algolia/algoliasearch-client-go/v4'], maven: ['algoliasearch'], rubygems: ['algolia'], composer: ['algolia/algoliasearch-client-php'], nuget: ['Algolia.Search'] } },
    { name: 'Segment', envPrefixes: ['SEGMENT'], dependencies: { npm: ['@segment/analytics-node', 'analytics-node', '@segment/analytics-next'], pypi: ['segment-analytics-python', 'analytics-python'], go: ['github.com/segmentio/analytics-go'], maven: none, rubygems: ['analytics-ruby'], composer: ['segmentio/analytics-php'], nuget: ['Analytics'] } },
    { name: 'PostHog', envPrefixes: ['POSTHOG'], dependencies: { npm: ['posthog-node', 'posthog-js'], pypi: ['posthog'], go: ['github.com/posthog/posthog-go'], maven: none, cargo: ['posthog-rs'], rubygems: ['posthog-ruby'], composer: ['posthog/posthog-php'], nuget: ['PostHog'] } },
    { name: 'Mixpanel', envPrefixes: ['MIXPANEL'], dependencies: { npm: ['mixpanel', 'mixpanel-browser'], pypi: ['mixpanel'], go: none, maven: ['mixpanel-java'], rubygems: ['mixpanel-ruby'], composer: ['mixpanel/mixpanel-php'], nuget: ['mixpanel-csharp'] } },
    { name: 'Amplitude', envPrefixes: ['AMPLITUDE'], dependencies: { npm: ['@amplitude/analytics-node', '@amplitude/analytics-browser'], pypi: ['amplitude-analytics'], go: none, maven: none, rubygems: ['amplitude-api'] } },
    { name: 'Slack', envPrefixes: ['SLACK'], dependencies: { npm: ['@slack/web-api', '@slack/bolt'], pypi: ['slack-sdk', 'slack-bolt'], go: ['github.com/slack-go/slack'], maven: ['slack-api-client'], cargo: ['slack-morphism'], rubygems: ['slack-ruby-client'], composer: ['jolicode/slack-php-api'], nuget: ['SlackNet'] } },
    { name: 'GitHub', envPrefixes: ['GITHUB'], dependencies: { npm: ['@octokit/rest', 'octokit'], pypi: ['pygithub'], go: ['github.com/google/go-github', 'github.com/google/go-github/v60', 'github.com/google/go-github/v61', 'github.com/google/go-github/v62', 'github.com/google/go-github/v63', 'github.com/google/go-github/v64', 'github.com/google/go-github/v65', 'github.com/google/go-github/v66', 'github.com/google/go-github/v67', 'github.com/google/go-github/v68', 'github.com/google/go-github/v69', 'github.com/google/go-github/v70', 'github.com/google/go-github/v71', 'github.com/google/go-github/v72', 'github.com/google/go-github/v73', 'github.com/google/go-github/v74', 'github.com/google/go-github/v75'], maven: ['github-api'], cargo: ['octocrab'], rubygems: ['octokit'], composer: ['knplabs/github-api'], nuget: ['Octokit'] } },
    { name: 'Intercom', envPrefixes: ['INTERCOM'], dependencies: { npm: ['intercom-client'], pypi: ['python-intercom'], go: none, maven: ['intercom-java'], rubygems: ['intercom'], composer: ['intercom/intercom-php'], nuget: ['Intercom.Dotnet.Client'] } },
    { name: 'LaunchDarkly', envPrefixes: ['LAUNCHDARKLY'], dependencies: { npm: ['launchdarkly-node-server-sdk', '@launchdarkly/node-server-sdk'], pypi: ['launchdarkly-server-sdk'], go: ['github.com/launchdarkly/go-server-sdk', 'github.com/launchdarkly/go-server-sdk/v6', 'github.com/launchdarkly/go-server-sdk/v7'], maven: ['launchdarkly-java-server-sdk'], cargo: ['launchdarkly-server-sdk'], rubygems: ['launchdarkly-server-sdk'], composer: ['launchdarkly/server-sdk'], nuget: ['LaunchDarkly.ServerSdk'] } },
    { name: 'Pinecone', envPrefixes: ['PINECONE'], dependencies: { npm: ['@pinecone-database/pinecone'], pypi: ['pinecone', 'pinecone-client'], go: ['github.com/pinecone-io/go-pinecone'], maven: ['pinecone-client'], cargo: ['pinecone-sdk'], rubygems: ['pinecone'], composer: ['probots-io/pinecone-php'], nuget: ['Pinecone.Client'] } },
    { name: 'Cloudinary', envPrefixes: ['CLOUDINARY'], dependencies: { npm: ['cloudinary'], pypi: ['cloudinary'], go: ['github.com/cloudinary/cloudinary-go', 'github.com/cloudinary/cloudinary-go/v2'], maven: ['cloudinary-http44', 'cloudinary-core'], cargo: ['cloudinary'], rubygems: ['cloudinary'], composer: ['cloudinary/cloudinary_php'], nuget: ['CloudinaryDotNet'] } },
    { name: 'Pusher', envPrefixes: ['PUSHER'], dependencies: { npm: ['pusher', 'pusher-js'], pypi: ['pusher'], go: ['github.com/pusher/pusher-http-go', 'github.com/pusher/pusher-http-go/v5'], maven: ['pusher-http-java'], rubygems: ['pusher'], composer: ['pusher/pusher-php-server'], nuget: ['PusherServer'] } },
    { name: 'AWS SQS', envPrefixes: ['AWS_SQS', 'SQS'], dependencies: { npm: ['@aws-sdk/client-sqs'], pypi: none, go: ['github.com/aws/aws-sdk-go-v2/service/sqs'], maven: ['aws-java-sdk-sqs', 'sqs'], cargo: ['aws-sdk-sqs'], rubygems: ['aws-sdk-sqs'], nuget: ['AWSSDK.SQS'] } },
    { name: 'AWS SNS', envPrefixes: ['AWS_SNS', 'SNS'], dependencies: { npm: ['@aws-sdk/client-sns'], pypi: none, go: ['github.com/aws/aws-sdk-go-v2/service/sns'], maven: ['aws-java-sdk-sns', 'sns'], cargo: ['aws-sdk-sns'], rubygems: ['aws-sdk-sns'], nuget: ['AWSSDK.SimpleNotificationService'] } },
    { name: 'AWS SES', envPrefixes: ['AWS_SES', 'SES'], dependencies: { npm: ['@aws-sdk/client-ses', '@aws-sdk/client-sesv2'], pypi: none, go: ['github.com/aws/aws-sdk-go-v2/service/ses', 'github.com/aws/aws-sdk-go-v2/service/sesv2'], maven: ['aws-java-sdk-ses', 'aws-java-sdk-sesv2', 'ses', 'sesv2'], cargo: ['aws-sdk-ses', 'aws-sdk-sesv2'], rubygems: ['aws-sdk-ses', 'aws-sdk-sesv2'], nuget: ['AWSSDK.SimpleEmail', 'AWSSDK.SimpleEmailV2'] } },
]

const NO_DEPENDENCIES = { cargo: none, rubygems: none, composer: none, nuget: none }

export const THIRD_PARTY_SERVICES: ThirdPartyService[] = ENTRIES.map((entry) => ({
    ...entry,
    dependencies: { ...NO_DEPENDENCIES, ...entry.dependencies },
}))

const PREFIX_INDEX: { prefix: string; service: ThirdPartyService }[] = THIRD_PARTY_SERVICES.flatMap((service) =>
    service.envPrefixes.map((prefix) => ({ prefix, service })),
).sort((a, b) => b.prefix.length - a.prefix.length)

const DEPENDENCY_INDEX: Record<Ecosystem, Map<string, ThirdPartyService>> = {
    npm: new Map(),
    pypi: new Map(),
    go: new Map(),
    maven: new Map(),
    cargo: new Map(),
    rubygems: new Map(),
    composer: new Map(),
    nuget: new Map(),
}
for (const service of THIRD_PARTY_SERVICES) {
    for (const ecosystem of ECOSYSTEMS) {
        for (const name of service.dependencies[ecosystem]) {
            const key = normalizeDependencyName(ecosystem, name)
            if (!DEPENDENCY_INDEX[ecosystem].has(key)) DEPENDENCY_INDEX[ecosystem].set(key, service)
        }
    }
}

/** The service a variable name belongs to: its upper-cased form is a prefix, or a prefix followed by `_`. */
export function matchEnvName(name: string): ThirdPartyService | null {
    const upper = name.toUpperCase()
    for (const { prefix, service } of PREFIX_INDEX) {
        if (upper === prefix || upper.startsWith(`${prefix}_`)) return service
    }
    return null
}

/** The service a client-library dependency names, by exact lower-cased name. */
export function matchDependency(ecosystem: Ecosystem, name: string): ThirdPartyService | null {
    return DEPENDENCY_INDEX[ecosystem].get(normalizeDependencyName(ecosystem, name)) ?? null
}
