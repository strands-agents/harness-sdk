# Agent Development Guide - Documentation Site

This document provides guidance for AI agents working on the Strands Agents documentation site (the `site/` directory). For human contributor guidelines, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Purpose and Scope
This directory contains the documentation site for Strands Agents, providing guides for the Python, TypeScript, and Rust SDKs.

**AGENTS.md** contains agent-specific repository information including:
- Directory structure with summaries of what is included in each directory
- Development workflow instructions for agents to follow when developing features
- Coding patterns and testing patterns to follow when writing code
- Style guidelines, organizational patterns, and best practices

**For human contributors**: See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, testing, and contribution guidelines.

## Team Process Documents

When working on SDK features or documentation, familiarize yourself with these team processes:

* **[Feature Lifecycle Process](../team/FEATURE_LIFECYCLE.md)**: How features are added, versioned, deprecated, and graduated from experimental status
* **[API Bar Raising](../team/API_BAR_RAISING.md)**: Standards for API design quality
* **[Decisions](../team/DECISIONS.md)**: Key architectural and design decisions
* **[Tenets](../team/TENETS.md)**: Core principles guiding SDK development

These documents define the standards and processes that ensure consistency and quality across the Strands SDK.

## Documentation Skills and Voice References

Documentation authoring skills and shared reference material live under `.agents/`. The `.claude/skills`, `.claude/references`, `.kiro/skills`, and `.kiro/references` paths are symlinks into `.agents/`, so edits through any path hit the same files.

On Windows, these symlinks require Developer Mode or `git config core.symlinks true`. If they don't resolve on your machine, work directly in `.agents/` — every tool-specific path is just a pointer to the same files.

```
.agents/
├── skills/
│   ├── docs-writer/      # Draft or rewrite doc pages
│   ├── docs-reviewer/    # Review drafts before PR submission
│   ├── docs-audit/       # Assess published pages for quality
│   ├── docs-verifier/    # Verify every claim and example against source
│   └── docs-planner/     # Prioritize the docs backlog
└── references/
    ├── voice-guide.md       # Five-layer voice stack
    ├── terminology.md       # Canonical terms (one concept, one term)
    ├── mdx-authoring.md     # Tabs, snippets, callouts
    └── code-verification.md # Verifying code examples against SDK source
```

| Skill | Purpose | Sample triggers |
|-------|---------|-----------------|
| `docs-writer`   | Draft or rewrite doc pages          | "write a doc", "draft a page", "rewrite the quickstart" |
| `docs-reviewer` | Review drafts before PR submission  | "review this draft", "is this ready to ship" |
| `docs-audit`    | Assess published pages for quality  | "audit this page", "check docs quality" |
| `docs-verifier` | Verify every claim and example against source | "verify this page", "fact-check the docs" |
| `docs-planner`  | Prioritize the docs backlog         | "plan docs work", "what docs need writing" |

When authoring or reviewing documentation pages, follow the voice guide and the terminology lock. When verifying code examples in docs, follow the tiered procedure in `.agents/references/code-verification.md`.

## Directory Structure

```
├── AGENTS.md
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── external-docs.config.json    # Upstream refs plus site-owned routes and navigation
├── SITE-ARCHITECTURE.md          # Detailed Astro/Starlight customizations
├── .build/
│   ├── api-docs/                 # Generated Python and TypeScript API references
│   ├── changelog/                # Release files read by the changelog collection: data/changelog branch plus curation (not committed)
│   ├── changelog-data/           # Fetched checkout of the data/changelog branch (not committed)
│   ├── external-docs/
│   │   ├── strands-box/          # Generated imported Box docs (not committed)
│   │   ├── strands-decider/      # Generated imported Decider docs (not committed)
│   │   └── strands-stash/        # Generated imported Stash docs (not committed)
│   ├── rustdoc-target/           # Cargo target for Rust API generation
│   └── samples/pages/            # Generated sample guides (not committed)
├── src/                          # Astro source files
│   ├── components/               # Custom Astro components
│   │   ├── CommandPill.astro     # Copyable command block for standalone product pages
│   │   ├── CourseNotice.astro    # Course recording and example update notices
│   │   ├── BlogSampleSource.astro # Blog code excerpts and file tabs from the samples checkout
│   │   ├── FaqAnswer.astro       # Shared renderer for structured FAQ answers
│   │   ├── HarnessLandingPage.astro  # Shared landing page design for Harness and Harness SDK
│   │   ├── HomeFaq.astro         # Five-question homepage FAQ preview
│   │   ├── ProductContent.astro  # Project-filtered video and blog cards for product pages
│   │   ├── ProductContentPlaceholder.astro # Accent-aware fallback artwork for product article cards
│   │   ├── ProductLanding.astro  # Shared hero, example layout, and capability cards
│   │   ├── SearchFacets.astro    # Tags a page with its product and languages for the search filters
│   │   ├── SiteSearch.astro      # Site-wide search dialog with product and language filters
│   │   ├── SingleExampleLanding.astro # Product landing page with one highlighted example
│   │   ├── SiteHead.astro        # Shared metadata, scripts, and analytics for standalone pages
│   │   ├── SocialMeta.astro      # Shared Open Graph and Twitter preview tags
│   │   ├── box/                  # Sections of the standalone /box/ product landing page
│   │   ├── decider/              # Sections of the standalone /decider/ product landing page
│   │   ├── community/            # Sections of the /community/ hub page (hero, courses, events, blog)
│   │   ├── overrides/            # Starlight component overrides
│   │   ├── samples/              # Native Starlight page wrapper for generated sample guides
│   │   └── ...
│   ├── config/                   # Site, product landing, and standalone-page configuration
│   │   └── product-landings/     # Copy, examples, and links for single-example product pages
│   ├── content/                  # Content collections
│   │   ├── announcements/        # Site-wide announcement banner entries (one YAML each, auto-expire after 14 days)
│   │   ├── catalog/              # Community catalog entries (one YAML per integration, zod-validated)
│   │   ├── changelog-curated/    # Hand-written release highlights and notes; generated release files live on the data/changelog branch (see .github/workflows/CHANGELOG-SYNC.md)
│   │   ├── courses/              # Course metadata (one YAML per course, zod-validated)
│   │   ├── events/               # Community event entries (one YAML per event, zod-validated)
│   │   ├── jobs/                 # Open roles listed on /careers/ (one YAML per amazon.jobs posting, zod-validated)
│   │   └── docs/                 # Documentation content (Markdown/MDX)
│   │       ├── api/
│   │       │   ├── python/
│   │       │   │   └── _generated/   # Symlink to .build/api-docs/python
│   │       │   ├── rust/
│   │       │   │   └── index.mdx     # Landing page for the embedded rustdoc reference
│   │       │   └── typescript/
│   │       │       └── _generated/   # Symlink to .build/api-docs/typescript
│   │       ├── assets/
│   │       ├── contribute/
│   │       ├── examples/
│   │       ├── integrations/
│   │       ├── labs/
│   │       │   └── strands-decider # Symlink to .build/external-docs/strands-decider/content
│   │       ├── learning/         # Course lesson pages
│   │       └── user-guide/
│   │           ├── box           # Symlink to .build/external-docs/strands-box/content
│   │           └── stash         # Symlink to .build/external-docs/strands-stash/content
│   ├── data/                     # Workflow-maintained catalog-stats.json (do not hand-edit)
│   ├── layouts/                  # Custom layouts, including the shared standalone product shell
│   ├── pages/                    # Astro pages, including generated /examples routes
│   │   ├── box.astro             # Standalone Box product landing page
│   │   ├── careers.astro         # Standalone careers page listing the jobs collection
│   │   ├── box/index.md.ts       # Machine-readable Box landing endpoint
│   │   ├── decider.astro         # Standalone Decider product landing page
│   │   ├── decider/index.md.ts   # Machine-readable Decider landing endpoint
│   │   ├── evals.astro            # Standalone Strands Evals landing page
│   │   ├── evals/index.md.ts      # Machine-readable Evals landing endpoint
│   │   ├── faq.astro             # Standalone FAQ page
│   │   ├── faq/index.md.ts       # Machine-readable FAQ endpoint
│   │   ├── shell.astro            # Standalone Strands Shell landing page
│   │   ├── shell/index.md.ts      # Machine-readable Shell landing endpoint
│   │   ├── harness.astro         # Standalone Strands harness landing page
│   │   ├── harness/index.md.ts   # Machine-readable Harness landing endpoint
│   │   ├── harness-sdk.astro     # Standalone Strands Harness SDK landing page
│   │   ├── harness-sdk/index.md.ts # Machine-readable Harness SDK landing endpoint
│   │   ├── stash.astro            # Standalone Strands Stash landing page
│   │   ├── stash/index.md.ts      # Machine-readable Stash landing endpoint
│   │   └── openapi.json.ts       # OpenAPI description of public website data feeds
│   ├── plugins/                  # Remark/Rehype plugins
│   ├── styles/                   # Global styles
│   └── util/                     # Utility functions
├── public/
│   └── docs/api/rust/reference/  # Generated rustdoc HTML (not committed)
├── astro.config.mjs              # Astro configuration
├── ec.config.mjs                 # Shared Expressive Code config for Markdown and components
├── package.json                  # Node.js dependencies and scripts
├── tsconfig.json                 # TypeScript configuration
├── LICENSE
├── NOTICE
├── README.md
├── overrides/                    # Legacy MkDocs overrides (being migrated)
├── rust-snippets/                # Cargo crate that compiles page-adjacent Rust snippets
├── scripts/                      # Build and utility scripts
│   ├── content-ref-overrides.ts  # Validate production source overrides and split them by importer
│   ├── api-generation-rust.ts    # Generate the embedded rustdoc API reference
│   ├── rust-api-links.ts         # Validate Rust API links against rustdoc output
│   ├── catalog/                  # Catalog stats refresh
│   ├── changelog/                # Generate release files (sync) and fetch them for the build (fetch)
│   ├── external-docs/            # External Markdown import
│   └── samples/                  # Import samples metadata and guides at build time
├── test/                         # Test files
└── test-snippets/                # TypeScript snippet test files
```
### Directory Purposes


**IMPORTANT**: After making changes that affect the directory structure (adding new directories, moving files, or adding significant new files), you MUST update this directory structure section to reflect the current state of the repository.

## Development Workflow for Agents

### 1. Environment Setup
#### Prerequisites

- Python 3.10+
- Node.js 22+, npm
- Rust 1.96+ for validating Rust documentation snippets and generating the
  embedded API reference

#### Setup and Installation

From the repository root:

```bash
cd site
npm ci
```

#### Building and Previewing

Generate the static site:

```bash
npm run build
```

Run a local development server at http://localhost:4321/:

```bash
npm run dev
```

To embed a Strands sample in a blog post, set `sample` in frontmatter to its directory in `strands-agents/samples`.
In MDX, pass `props.sample` to `BlogSampleSource` with the file tabs or named section to display. Use
`props.sample.githubUrl` for the repository link. Set `SAMPLES_SOURCE_DIR` to a checkout containing the sample to preview
the source locally.

To include a draft article at its direct URL in a PR preview, set `preview: true` alongside `draft: true`. Published
builds and feeds still exclude the draft.

### 2. Making Changes

1. **Create feature branch**: `git checkout -b agent-tasks/{ISSUE_NUMBER}`
2. **Implement changes** following the patterns below
3. **Run quality checks** before committing
4. **Commit with conventional commits**: `feat:`, `fix:`, `refactor:`, `docs:`, etc.
5. **Push to remote**: `git push origin agent-tasks/{ISSUE_NUMBER}`

### 3. Quality Gates

From `site/`:

```bash
npm run format        # apply formatting fixes
npm run check         # check formatting, build, check types, and run tests
npm run typecheck:snippets # validate TypeScript and Rust documentation snippets
```

CI enforces these checks.

When a Rust workspace dependency or a dependency in `rust-snippets/Cargo.toml`
changes, refresh and commit the site-owned lockfile:

```bash
cargo update --manifest-path rust-snippets/Cargo.toml
```

A normal local build can omit the embedded Rust reference when `cargo` is not
installed. Run `npm run build:all` to generate and validate every SDK reference.

## Coding Patterns and Best Practices

### Code Style Guidelines (for Typescript)

TypeScript formatting and import organization follow the same conventions as the TypeScript SDK; see [strands-ts/AGENTS.md](../strands-ts/AGENTS.md). Prettier enforces formatting (no semicolons, single quotes, 120-character lines, 2-space indent, ES5 trailing commas); order imports as external dependencies, then internal modules, then type-only imports.

One site-specific exception: files under `src/content/docs/` are limited to 90 characters per line, including template literal contents (not enforced by Prettier). See [.agents/references/mdx-authoring.md](../.agents/references/mdx-authoring.md).

### Code Examples in Documentation Pages

When adding or editing code examples in documentation pages, you MUST follow [.agents/references/mdx-authoring.md](../.agents/references/mdx-authoring.md). It is the authoritative reference for `<Tabs>`/`<Tab>` usage, `--8<--` snippet inclusion, snippet naming and scoping, callouts, frontmatter fields, line length, and validation commands.

For the underlying Astro/Starlight implementation (the snippets plugin, custom components, frontmatter banners), see [SITE-ARCHITECTURE.md](SITE-ARCHITECTURE.md).

## Agent-Specific Notes

### When Implementing Features

1. **Read task requirements** carefully from the GitHub issue
2. **Use existing patterns** as reference
3. **Run quality checks** before committing


### Integration with Other Files

- **CONTRIBUTING.md**: Contains testing/setup commands and human contribution guidelines
- **README.md**: Public-facing documentation, links to strandsagents.com
- **SITE-ARCHITECTURE.md**: Comprehensive documentation of Astro/Starlight customizations, components, and plugins
- **package.json**: Defines scripts for building, testing, and linting
- **src/config/navigation.yml**: Defines the navigation structure (loaded by `src/sidebar.ts` for Astro)

## Additional Resources

- [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/intro.html)
- [The Rust Programming Language](https://doc.rust-lang.org/book/)
- [TSDoc Reference](https://tsdoc.org/)
- [Conventional Commits](https://www.conventionalcommits.org/)
- [Strands Agents Documentation](https://strandsagents.com/)
- [TypeScript SDK](../strands-ts/)
- [Rust SDK](../strands-rs/)
