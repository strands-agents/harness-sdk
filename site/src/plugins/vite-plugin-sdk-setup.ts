/**
 * Vite plugin that generates each missing SDK API reference independently.
 *
 * Rustdoc is optional for a normal local build so contributors who are not
 * changing Rust documentation do not need a Rust toolchain. CI and full builds
 * run `sdk:generate` explicitly and still require every reference.
 */
import { execSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { Plugin } from 'vite'

const SDK_GENERATORS = [
  { directory: '.build/api-docs/python', script: 'sdk:generate:py' },
  { directory: '.build/api-docs/typescript', script: 'sdk:generate:ts' },
] as const

function run(command: string): void {
  console.log(`[sdk-setup] Running: ${command}`)
  execSync(command, { stdio: 'inherit' })
}

function hasCargo(): boolean {
  return spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0
}

function setupSdks(): void {
  for (const generator of SDK_GENERATORS) {
    if (!existsSync(generator.directory)) {
      run(`npm run ${generator.script}`)
    }
  }

  const rustdocDirectory = 'public/docs/api/rust/reference'
  if (!existsSync(rustdocDirectory)) {
    if (hasCargo()) {
      run('npm run sdk:generate:rs')
    } else {
      console.warn(
        '[sdk-setup] Rust API docs are missing and cargo is unavailable; continuing without the embedded Rust reference'
      )
    }
  }
}

export default function sdkSetupPlugin(): Plugin {
  return {
    name: 'vite-plugin-sdk-setup',
    enforce: 'pre',
    buildStart() {
      setupSdks()
    },
    // configureServer runs after the watcher is up (buildStart fires before it),
    // so newly generated files are picked up by Astro's content layer.
    configureServer(server) {
      setupSdks()
      server.watcher.emit('change', '.build/api-docs')
    },
  }
}
