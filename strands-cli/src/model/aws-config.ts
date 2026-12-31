import type { STSClientConfig } from '@aws-sdk/client-sts'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expandHome } from '../paths.js'

export interface AwsConfigurationDiscovery {
  profiles: readonly string[]
  regions: readonly string[]
  profileRegions?: Readonly<Record<string, string>>
  credentialStatus?: 'valid' | 'missing' | 'expired' | 'unavailable'
}

export function requireBedrockRegion(model: unknown): void {
  if (
    model !== undefined &&
    (typeof model !== 'string' ||
      (model.includes('/') && !model.startsWith('bedrock/') && !model.startsWith('bedrock-mantle/')))
  ) {
    return
  }
  if (
    process.env.AWS_BEARER_TOKEN_BEDROCK &&
    !process.env.AWS_REGION &&
    !process.env.AWS_DEFAULT_REGION &&
    !discoverAwsConfiguration().profileRegions?.[process.env.AWS_PROFILE || 'default']
  ) {
    throw new Error(
      'A Bedrock API token is configured, but its region is missing. Set AWS_REGION or AWS_DEFAULT_REGION ' +
        'to the region that issued AWS_BEARER_TOKEN_BEDROCK.'
    )
  }
}

type AwsCredentialProvider = Extract<NonNullable<STSClientConfig['credentials']>, (...args: never[]) => unknown>
type FromIni = (init?: { ignoreCache?: boolean }) => AwsCredentialProvider

let followingAwsCredentialFiles = false

/**
 * Makes every AWS client of this process see keys that change in the AWS credential files. The AWS SDK reads each file
 * once, and its clients keep keys without an expiration for as long as they live. The harness and the provider SDKs
 * build those clients, so their shared file reader is the only place to say otherwise.
 */
export function followAwsCredentialFiles(): void {
  if (followingAwsCredentialFiles) return
  followingAwsCredentialFiles = true
  const packages = ['@aws-sdk/client-bedrock', '@aws-sdk/credential-provider-node', '@aws-sdk/credential-provider-ini']
  const load = packages.reduce((from, name) => createRequire(from.resolve(name)), createRequire(import.meta.url))
  const reader = load(packages.at(-1)!) as { fromIni: FromIni }
  const { fromIni } = reader
  reader.fromIni = (init): AwsCredentialProvider => {
    const read = fromIni({ ...init, ignoreCache: true })
    return async (properties) => {
      const credentials = await read(properties)
      const source = (credentials as { $source?: Record<string, string> }).$source
      // Only keys written in a file. A credential process without an expiration may ask the user on each run.
      return credentials.expiration || !source?.CREDENTIALS_PROFILE
        ? credentials
        : // The SDK loads keys that have already expired again in a loop.
          { ...credentials, expiration: new Date(Date.now() + 100) }
    }
  }
}

export function discoverAwsConfiguration(environment: NodeJS.ProcessEnv = process.env): AwsConfigurationDiscovery {
  const profiles = new Set<string>()
  const regions = new Set<string>()
  const profileRegions: Record<string, string> = Object.create(null)
  const { filepath, configFilepath } = awsConfigurationFiles(environment)
  for (const [path, isConfigFile] of [
    [filepath, false],
    [configFilepath, true],
  ] as const) {
    const text = readConfiguration(path)
    let currentProfile: string | undefined
    for (const rawLine of text?.split(/\r?\n/u) ?? []) {
      const line = rawLine.trim()
      const section = /^\[([^\]]+)\]$/u.exec(line)?.[1]?.trim()
      if (section) {
        currentProfile =
          !isConfigFile || section === 'default'
            ? section
            : section.startsWith('profile ')
              ? section.slice('profile '.length).trim()
              : undefined
        if (currentProfile) profiles.add(currentProfile)
        continue
      }
      const region = /^region\s*=\s*([a-z0-9-]+)(?:\s*[#;].*)?$/iu.exec(line)?.[1]
      if (currentProfile && region) {
        regions.add(region)
        profileRegions[currentProfile] = region
      }
    }
  }
  return {
    profiles: [...profiles].sort(),
    regions: [...regions].sort(),
    profileRegions,
  }
}

export function awsConfigurationFiles(environment: NodeJS.ProcessEnv): { filepath: string; configFilepath: string } {
  return {
    filepath: environment.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), '.aws', 'credentials'),
    configFilepath: environment.AWS_CONFIG_FILE || join(homedir(), '.aws', 'config'),
  }
}

function readConfiguration(path: string): string | undefined {
  try {
    path = expandHome(path)
    const stats = statSync(path)
    if (!stats.isFile() || stats.size > 1_048_576) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}
