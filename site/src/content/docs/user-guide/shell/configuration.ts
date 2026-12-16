import { Shell } from '@strands-agents/shell'

async function configureBinds() {
  // --8<-- [start:binds]
  const shell = await Shell.create({
    binds: [
      {
        source: '/host/project',
        destination: '/workspace',
        mode: 'copy',
      },
      {
        source: '/tmp/output',
        destination: '/output',
        mode: 'direct',
      },
    ],
  })
  // --8<-- [end:binds]
}

async function configureReadonlyBind() {
  // --8<-- [start:readonly_bind]
  const shell = await Shell.create({
    binds: [
      {
        source: '/host/reference',
        destination: '/ref',
        mode: 'direct',
        readonly: true,
      },
    ],
  })
  // --8<-- [end:readonly_bind]
}

async function configureCredentials() {
  // --8<-- [start:credentials]
  const shell = await Shell.create({
    credentials: [
      {
        url: 'https://api.example.com/',
        envVar: 'API_TOKEN',
      },
    ],
    allowedUrls: ['https://api.example.com/'],
  })

  const result = await shell.run('curl https://api.example.com/v1/status')
  // --8<-- [end:credentials]
}

async function configureNetworkAccess() {
  // --8<-- [start:network_access]
  const shell = await Shell.create({
    allowedUrls: ['https://internal-api.corp.example.com/'],
  })
  // --8<-- [end:network_access]
}

async function configureBehavior() {
  // --8<-- [start:behavior]
  const shell = await Shell.create({
    env: { PROJECT: 'demo' },
    timeout: 30,
  })
  // --8<-- [end:behavior]
}

async function configureLimits() {
  // --8<-- [start:limits]
  const shell = await Shell.create({
    limits: {
      maxOutput: 1 << 20,
      maxFileSize: 10 << 20,
    },
  })
  // --8<-- [end:limits]
}

async function loadConfigFile() {
  // --8<-- [start:config_file]
  const shell = await Shell.create({ configFile: 'sandbox.toml' })
  // --8<-- [end:config_file]
}
