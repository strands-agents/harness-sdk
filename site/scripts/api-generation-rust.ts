/**
 * Generate the Rust API reference with rustdoc.
 *
 * The generated HTML stays out of the content collection because rustdoc
 * provides its own navigation, search, source links, and cross-crate links.
 * The output is copied into the public directory under
 * /docs/api/rust/reference/ for the Astro build.
 */

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, rmSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { invalidRustApiLinks } from './rust-api-links'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const SITE_DIR = resolve(SCRIPT_DIR, '..')
const REPOSITORY_ROOT = resolve(SITE_DIR, '..')
const RUSTDOC_TARGET_DIR = resolve(SITE_DIR, '.build/rustdoc-target')
const GENERATED_DOCS_DIR = resolve(RUSTDOC_TARGET_DIR, 'doc')
const DOCUMENTATION_DIR = resolve(SITE_DIR, 'src/content/docs')
const OUTPUT_DIR = resolve(SITE_DIR, 'public/docs/api/rust/reference')
const REQUIRED_CRATE_ROOTS = ['strands/index.html', 'strands_harness/index.html', 'strands_macros/index.html']

function main(): void {
  console.log('Generating Rust API documentation with rustdoc...')

  rmSync(GENERATED_DOCS_DIR, { recursive: true, force: true })
  rmSync(OUTPUT_DIR, { recursive: true, force: true })

  execFileSync('cargo', ['doc', '--workspace', '--all-features', '--no-deps', '--target-dir', RUSTDOC_TARGET_DIR], {
    cwd: REPOSITORY_ROOT,
    env: {
      ...process.env,
      // `docsrs` enables the crates' unstable `doc_cfg` feature. The site uses
      // the repository's pinned stable toolchain, so keep that flag for the
      // docs.rs nightly build rather than relying on RUSTC_BOOTSTRAP here.
      RUSTDOCFLAGS: [process.env.RUSTDOCFLAGS, '-D warnings'].filter(Boolean).join(' '),
    },
    stdio: 'inherit',
  })

  if (!existsSync(GENERATED_DOCS_DIR)) {
    throw new Error(`rustdoc did not create ${GENERATED_DOCS_DIR}`)
  }

  cpSync(GENERATED_DOCS_DIR, OUTPUT_DIR, {
    recursive: true,
    filter: (source) => basename(source) !== '.lock',
  })

  for (const crateRoot of REQUIRED_CRATE_ROOTS) {
    if (!existsSync(resolve(OUTPUT_DIR, crateRoot))) {
      throw new Error(`rustdoc did not generate ${crateRoot}`)
    }
  }

  const invalidLinks = invalidRustApiLinks(DOCUMENTATION_DIR, OUTPUT_DIR)
  if (invalidLinks.length > 0) {
    throw new Error(`Invalid Rust API links:\n${invalidLinks.map((link) => `- ${link}`).join('\n')}`)
  }

  console.log(`Rust API documentation written to ${OUTPUT_DIR}`)
}

main()
