Built something useful for Strands Agents? Add it to the [integrations page](/integrations/index.md) so other developers can discover it. A listing is one small YAML file — an on-site documentation page is optional.

## What we list

Reusable packages published to PyPI, npm, or crates.io that extend Strands Agents: model providers, decision models, tools, session managers, memory stores, storage backends, plugins, observability backends, integrations, agent extensions, and interventions. Vendor integrations documented by a dev guide (with no installable Strands package) also qualify: see the `docsUrl` field below.

**Out of scope:** example agents, demos, and applications *built with* Strands. The catalog lists building blocks you add to your own agent, not finished agents or one-off projects.

Starting from scratch?

The [extension template](https://github.com/strands-agents/extension-template) gives you a ready-made project structure with testing, linting, and publishing already set up.

## Add your entry

1.  Fork [strands-agents/harness-sdk](https://github.com/strands-agents/harness-sdk)
2.  Add one file: `site/src/content/catalog/<your-package>.yaml`
3.  Open a PR with the **Integration submission** template: append `?template=catalog-submission.md` to the compare URL, e.g. `https://github.com/strands-agents/harness-sdk/compare/main...<your-fork>:<your-branch>?template=catalog-submission.md`

Your entry:

```yaml
name: your-package-name
description: One sentence describing what it does
integrationType: tool        # tool | model-provider | decision-model | session-manager | memory-store | storage | integration | plugin | observability | agent-extension | intervention
languages:
  python:                    # include the languages you publish for
    package: your-package-name
  typescript:
    package: "@your-scope/your-package"
  rust:
    package: your-package-name
github: https://github.com/your-org/your-repo
docsUrl: https://your-docs-site.example.com/strands   # optional — see below
addedDate: 2026-07-31        # the date you open the PR
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | ✅ | Display name in the catalog |
| `description` | ✅ | One sentence, ~160 characters max — the card clamps longer text |
| `integrationType` | ✅ | One of the eleven types above |
| `languages` | Yes | Package metadata for at least one language; see below |
| `github` | ✅ | Public repository URL, starting with `https://github.com/` |
| `addedDate` | ✅ | Date of submission (drives the “New” badge) |
| `docsUrl` | Recommended | Link to your own docs page about the Strands integration — your card’s primary link. Must start with `https://`. |
| `docsPage` | Legacy | On-site docs page reference — existing entries only; new submissions link their own docs via `docsUrl` |
| `maintainedBy` | Optional | Who stands behind the integration, shown and filtered on the catalog. Defaults to `community` (maintained by an individual developer). Set `partner` only if you represent the company behind the integration and the entry’s `github` org is that company’s official org — a maintainer verifies this before merging. `strands` and `aws` are granted by the Strands team. |

The maintainer shown on your card and the PyPI, npm, and crates.io links are derived automatically: the maintainer from your `github` URL’s owner, the registry links from your `package` names. Don’t declare `maintainer` or `registry` fields; the build rejects them.

### Language packages

Add at least one `python`, `typescript`, or `rust` block under `languages`. Set `package` to the name published on PyPI, npm, or crates.io. Python extras use the `pkg[extra]` form, such as `temporalio[strands-agents]`.

For a vendor guide with no Strands-specific package, leave the language block empty (`python: {}`) and set `docsUrl` to your guide.

Leave `featured` and `badges` unset — the Strands team grants those, and CI flags submissions that set them for maintainer review.

The site build validates your file against the schema, so a malformed entry fails CI with a clear error.

## Link your own documentation

Host your integration’s documentation on your own site or repo and point your entry’s `docsUrl` at it — that’s where your card sends visitors. Your docs stay current because you own them; pages copied into this site tend to go stale as your package evolves. Without a `docsUrl`, the card links to your GitHub repo, which works fine too.

New submissions should not add documentation pages under `site/src/content/docs/`. Existing on-site pages (referenced via `docsPage`) remain supported for entries that already have them.

## Questions?

Ask in [Discord](https://discord.gg/strands) or open an issue at [strands-agents/harness-sdk](https://github.com/strands-agents/harness-sdk/issues).