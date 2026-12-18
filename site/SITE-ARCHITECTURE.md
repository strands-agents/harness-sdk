# Astro/Starlight CMS Customizations

This document explains the custom modifications made to the Astro/Starlight setup for the Strands Agents documentation site.

## Overview

We're using [Astro](https://astro.build/) with the [Starlight](https://starlight.astro.build/) documentation theme. However, we've made several customizations to preserve compatibility with our existing MkDocs-based documentation structure and navigation.

## Key Customizations

### 1. Sidebar Generation (`src/sidebar.ts`)

**What it does:** Reads the navigation structure from `src/config/navigation.yml` and converts it to Starlight's sidebar format. It does not apply any collapse behavior — that is handled entirely by the route middleware.

**Why:** Starlight can auto-generate sidebars from the file structure, but we have a specific navigation layout defined in `navigation.yml` that we want to preserve. The config file also contains navbar and GitHub dropdown configuration.

**Collapse opt-in:** Add `collapsed: true` to any group in `navigation.yml` to make it collapsed by default. This value is passed through to the middleware, which is the sole owner of collapse decisions.

**Badges:** Badges (like "new", "community", "experimental") come from page frontmatter, not the navigation config. This allows page authors to control badges directly.

### 2. Route Middleware (`src/route-middleware.ts`)

**What it does:** Filters the sidebar at buildtime so each page only shows
items from its section, and applies collapse behavior via `applyCollapse()`.
For generated API pages (Python and TypeScript), it dynamically generates
sidebars from the docs collection and computes pagination links. The Rust API
route is a static landing page for the embedded rustdoc reference and uses the
normal scoped sidebar.

**Why:** The sidebar is organized around products (Strands harness, SDK, Shell, Box, Stash, Evals SDK, and Decider) plus Examples and Community. Without this middleware, every page would show the entire tree. The middleware scopes it to the current section (matched by the longest `basePath` in `navigation.yml`'s `navbar`), so more specific paths win. Site-owned product sidebars follow Get started → Build guides → Run guides → Components → Reference. Federated products use the bands from their manifests; Stash uses Get started, Capabilities, Guides, Sources, Integrations, and Reference. First-level bands always render open; depth ≥ 1 subgroups collapse by default (see `applyCollapse()`), and no first-level band sets `collapsed:`. The SDK is the largest scope — the SDK concepts, deploy, observability, and safety pages plus the generated API reference (`/docs/api/`) all resolve to it — while Strands harness, Shell, Box, Stash, Evals SDK, and Decider each scope to their own product pages.

**Product scoping, the switcher & hubs:** The scoped sidebar renders as the normal Starlight left rail. On product pages, `Sidebar.astro` leads with a **product switcher**: the current product slug (e.g. `/harness`) links to the product landing page, and a caret beside it opens a menu of every product's docs home (`docsHref`) so you can jump products without leaving the rail. Non-product sections (`/learn`, `/examples`, `/integrations`, `/changelog`, `/labs`, `/contribute`) show their plain slug with the same menu. The `PageTitle` override (`src/components/overrides/PageTitle.astro`) renders a product's hub page (`currentPath === product.href`) as a lightweight hero (slug eyebrow, H1, tagline, Quickstart CTA) and every other product page with a small slug eyebrow above the H1. The current product is resolved by `currentProduct()` (`src/util/current-product.ts`) using the same longest-`basePath` rule. Products are declared once in `navigation.yml` under `products:` (the single source of truth for the header "Products" dropdown), and per-product `navbar` `basePath` entries drive the scoping. API/Blog/Changelog pages keep their traditional left sidebar.

**Right table of contents:** Disabled globally via `tableOfContents: false` in `astro.config.mjs`, so no page renders the right "On this page" rail.

**Python API sidebar:** When viewing pages under `docs/api/python/`, the middleware uses `buildPythonApiSidebar()` from `src/dynamic-sidebar.ts` to generate a nested sidebar structure based on module names (e.g., `strands.agent.agent` becomes `Agent > Agent`).

**TypeScript API sidebar:** When viewing pages under `docs/api/typescript/`, the middleware uses `buildTypeScriptApiSidebar()` to generate a category-grouped sidebar (Classes, Interfaces, Type Aliases, Functions).

**Pagination:** For API pages, the middleware also updates `starlightRoute.pagination` using `getPrevNextLinks()` from `src/dynamic-sidebar.ts`. This ensures the previous/next navigation links at the bottom of pages work correctly with the dynamically generated sidebar. Pagination labels use actual page titles (from the docs collection) rather than sidebar nav labels.

**Non-matching pages:** Pages that don't belong to any nav section (e.g., the landing page) now show an empty sidebar instead of the full sidebar.

**Pagination pruning for regular pages:** Starlight pre-computes prev/next links from the full sidebar before middleware runs. The middleware now prunes any links that fall outside the current nav section and overrides labels with actual page titles.

### 3. Generated Sample Guides (`scripts/samples/`, `src/pages/examples/`)

The build imports the samples repository's `samples.json` catalog and guide content into `.build/samples/pages`.
For curated manifests, the generated catalog is the union of samples in the ordered top-level collections and
samples mapped by a top-level `families` entry. Uncollected samples that are not part of a family remain available in
the repository but do not generate website routes. A family with `kind: "workshop"` defines shared workshop
metadata, ordered lessons, a language-to-sample map, and a source file plus run command for each language lesson.
Those workshop variants generate routes without joining a collection.

Workshop families can also define an ordered `sections` array. Available sections organize the lesson sidebar and
describe the outcome, level, duration, and topics for each part. Planned sections appear only in the overview
roadmap, so maintainers can show where the workshop is heading without publishing empty lesson routes. Lessons use a
stable `sectionId`; the importer still accepts the older display-only `section` field for manifests produced before
structured sections were added.

Lesson metadata can provide a scenario, learning concepts, a walkthrough, an exercise, and a stretch challenge. When
those fields are present, the importer opens with the scenario and a compact concept list, then generates two
substantive sections: `Build it` combines the walkthrough with the complete source, and `Run and verify` combines the
run command, exercise, checkpoint, and challenge. Older lesson records keep the compact description, run command,
source, and checkpoint layout.

The `/examples/` route is a redirect-only entry point with no catalog or sidebar. It sends readers to the first
workshop overview using the Examples-specific language preference, then the site-wide language preference, and
finally the default language. Python, TypeScript, and Rust targets are embedded in the page so the redirect works
without a client-side catalog.

Each language has an overview at `/examples/{language}/{workshop}/` and one generated route per lesson at
`/examples/{language}/{workshop}/{lesson}/`. Curated guide sidebars keep the ordered workshop curriculum visible and
group lessons under the available sections declared by the workshop. The overview renders all declared sections as a
roadmap, including planned sections and their proposed topics. The header language switcher preserves the current
lesson, and planned sections never enter the sidebar, pagination, sitemap, or language-switch targets. Workshop
sidebars collapse every section on the overview and expand only the section containing the current lesson. A
language-specific **More examples** group follows the workshop when that language has standalone collection guides;
the group is omitted when there are none.

- Set `SAMPLES_SOURCE_DIR` to a checkout of the samples repository.
- Set `SAMPLES_REQUIRE_SOURCE=1` to fail when the source checkout is missing or has no samples. Without it, the build clears generated guides and renders the local setup message at `/examples/`.

Docs CI and pull request previews check out `strands-agents/samples@main` once. Manual production
deploys do the same by default, but an emergency `content_ref_overrides` input can select an exact
Samples commit. `samples:sync` reads only that checkout for the rest of the build. Production
records the resolved Samples revision alongside the external documentation revisions in the
workflow summary. Samples commits and merges do not trigger site
rebuilds, but the next website build picks them up.

The importer warns when a guide links to a missing file and fails when a guide references a missing image.

### 4. MkDocs Snippets Plugin (`src/plugins/remark-mkdocs-snippets.ts`)

**What it does:** Processes MkDocs-style code snippet references in markdown files.

**Why:** Our existing documentation uses MkDocs' snippet syntax to include code from external files. This plugin provides compatibility so we don't need to rewrite all our code examples.

**Syntax supported:**
```markdown
```typescript
--8<-- "path/to/file.ts:section_name"
```
```

**Source file markers:**
```typescript
// --8<-- [start:section_name]
const example = "This code will be included"
// --8<-- [end:section_name]
```

Rust `.rs` files use the same `// --8<--` region markers and live beside the
page that includes them. The site-owned `rust-snippets` Cargo crate discovers
and compiles them. Its dependency set is intentionally a superset for aggregate
checking, so each page must still document the direct crates and optional
features its rendered Rust regions use. TypeScript and Rust snippets are checked
by `npm run typecheck:snippets`.

### 5. Relative Link Resolution (`src/util/links.ts`, `src/components/PageLink.astro`)

**What it does:** Converts MkDocs-style relative file links to Astro slug-based URLs at render time.

**Why:** MkDocs uses relative links to files (e.g., `../tools/custom-tools.md`), while Astro uses slugs by default and doesn't validate internal links. Rather than rewriting all links to use slugs, we override the default `<a>` element to resolve relative paths automatically. This provides a better authoring experience—linking to files feels more natural than memorizing slug paths.

**How it works:**

1. `PageLink.astro` replaces the default anchor element via `astro-auto-import`
2. When rendering a link, it checks if the href is relative (not absolute, not anchor-only)
3. For relative links, it strips the site's base path from the current URL before resolving, then re-applies it to the result — this ensures correct behavior when the site is deployed under a sub-path
4. The resolved path is matched against the content collection to find the correct slug
5. If no match is found, a warning is logged during development

**Example resolution:**

From page `user-guide/concepts/agents/state.mdx`:
- `conversation-management.md` → `/user-guide/concepts/agents/conversation-management/`
- `../tools/custom-tools.md` → `/user-guide/concepts/tools/custom-tools/`
- `../tools/index.md` → `/user-guide/concepts/tools/`

**Slug generation:** The content collection uses a custom `generateId` function in `src/content.config.ts` that shares the same normalization logic (`normalizePathToSlug`) as link resolution. This ensures consistency between how pages are identified and how links resolve to them.

The collection base is `src/content` (not `src/content/docs`), so all doc slugs include a `docs/` prefix (e.g., `docs/user-guide/concepts/agents/state`). The `generateId` function strips this prefix from path-based slugs so that URLs remain clean (e.g., `/docs/user-guide/...`). Files with an explicit `slug` frontmatter field (such as generated API docs) use that value directly and must include the `docs/` prefix themselves.

### 6. API Reference Links (`@api` shorthand)

**What it does:** Provides a shorthand format for linking to API reference pages that's cleaner than relative paths.

**Syntax:**
```markdown
<!-- Python API -->
[@api/python/strands.agent.agent](link text)
[@api/python/strands.agent.agent#AgentResult](link text with anchor)

<!-- TypeScript API -->
[@api/typescript/Agent](link text)
[@api/typescript/Agent#constructor](link text with anchor)
```

**How it works:**

1. Links starting with `@api/` are detected by `isApiShorthand()` in `src/util/links.ts`
2. `resolveApiShorthand()` converts them to absolute paths (e.g., `/docs/api/python/strands.agent.agent/`)
3. `PageLink.astro` applies the site's base path for correct URL generation

**Why use this format:**
- Cleaner than relative paths with `../api-reference/python/...`
- Doesn't break when the linking page moves to a different directory
- Matches the actual URL structure of the generated API docs
- Validated against the content collection at build time

**Examples:**
```markdown
<!-- Instead of this (fragile, verbose): -->
[AgentResult](../api-reference/python/agent/agent_result.md#strands.agent.agent_result.AgentResult)

<!-- Use this (clean, stable): -->
[AgentResult](@api/python/strands.agent.agent_result#AgentResult)
```

### 7. External Documentation Federation

**What it does:** Imports versioned Markdown from product repositories into the Starlight
content collection. The current integrations publish Box and Stash under `/docs/user-guide/`
and Strands Decider under `/docs/labs/strands-decider/`.

**Why:** Product documentation changes with its implementation. Keeping the source Markdown
in the product repository lets one commit update behavior and documentation together. The
site owns the route prefix, publication status, navigation placement, presentation, and tracked
ref; the upstream manifest owns each page's route suffix.

#### Upstream contract

Each product publishes `docs/site-manifest.json` with `schemaVersion`, product metadata, and
an ordered page list. Each page declares a unique lowercase kebab-case ID, a unique normalized
Markdown source under `docs/`, a unique route suffix composed of lowercase kebab-case path
components, title, description, and `nav: { group: string, order: positive integer }`.
Group/order pairs must also be unique. Source files are Markdown; the generator writes
`.mdx` so upstream pages can use any JSX component the site has auto-imported, under the
MDX safety rules described below.

`nav.group` accepts either a non-empty string (a flat top-level group) or an array of
non-empty strings (a path of nested sidebar groups, outermost first). Uniqueness still
holds: no two pages may share the same `(group-path, order)` tuple. A nested group's
sidebar position comes from the minimum `order` of its descendants, so the first entry in
a subgroup also fixes where the subgroup sits in its parent.

The transformer parses each page with `remark-mdx` and rejects, anywhere in the
tree:

- `mdxjsEsm` — `import` / `export` statements
- `mdxFlowExpression`, `mdxTextExpression` — bare `{expression}` in prose
- `mdxJsxExpressionAttribute` — spread or expression-only attributes (`<Foo {...rest} />`)
- `mdxJsxAttributeValueExpression` — expression-valued attributes (`<Foo n={1} />`)

A JSX element whose attributes are all literal strings (or boolean-style bare
attributes) passes regardless of name — including raw HTML tags. Data flow
from upstream to components stays a literal pipe. The trust boundary is
`astro-auto-import` in `astro.config.mjs`: upstream may use any component the
site has auto-imported, and an unknown capitalized tag fails at Astro build
time (a CI error, not a security event). Adding a new component for upstream
repos to use is one auto-import entry in `astro.config.mjs`; the external-docs
pipeline needs no change.

Schema version 1 accepts source files anywhere under `docs/`. This broadens the `docs/user/`
restriction without invalidating existing manifests. Within `docs/`, the manifest's explicit
page list is the publication boundary; unlisted files are never imported.

The manifest's optional `product.status` field is deprecated schema-v1 compatibility metadata.
When present, it must be `preview` or `stable`, but it never gates publication. The site registry
is the publication authority: its `publicationStatus` determines whether imported pages are
preview or stable on this site. Preview pages render a documentation-preview caution and remain
out of search and machine-readable publication surfaces. Stable imported pages are automatically
included in `llms.txt`, `llms-full.txt`, search, and the sitemap; there is no separate
machine-readable indexing switch. Changing publication status does not require a coordinated
source-repository change.

#### Site registry and source resolution

`external-docs.config.json` owns the GitHub repository, tracked ref, manifest path, route
prefix, sidebar label, and publication status. Each current product tracks `main`; every other ref
is rejected by the config schema.

Every `external-docs:generate` invocation creates a fresh shallow checkout for each product,
fetches its configured `main` branch, and resolves `FETCH_HEAD` once. The manifest, Markdown pages,
and linked assets all come from that checkout. Local builds, CI, pull request previews, and
production deploys therefore use the latest `main` commit available when each product is fetched.
A failed fetch fails the build instead of falling back to stale content.

Manual production deploys accept an emergency-only `content_ref_overrides` input. The value is a
comma-separated list of source IDs and exact revisions, such as
`samples=<40-character SHA>,strands-box=<40-character SHA>,strands-decider=<40-character SHA>,strands-stash=<40-character SHA>`.
Overrides apply only to that production run. CI, pull request previews, and production otherwise
follow `main` for every source. Local builds follow `main` for external documentation products;
Samples uses the `SAMPLES_SOURCE_DIR` behavior described above.

If a documentation source's `main` revision breaks sample import, external documentation
generation, or redirect validation:

1. Copy the last known-good source revision from the summary of a successful
   `Docs: Deploy to GitHub Pages` run.
2. Dispatch `Docs: Deploy to GitHub Pages` with that source and revision in
   `content_ref_overrides`.
3. Repair the upstream repository, then leave the input empty on the next production deploy.

External product revisions are recorded in generated page provenance and generated navigation. The
production deployment summary records those revisions together with the resolved Samples
revision. These are per-build records, not committed inputs. They also keep
source and asset links internally consistent if a branch advances while a build is running.
Upstream product commits do not trigger site rebuilds, but the next website build picks them up.

#### Generated layout

`npm run external-docs:generate` writes each product to:

```text
.build/external-docs/<product-id>/
├── content/          # Generated .mdx pages
└── navigation.json  # Generated groups and page links
```

Tracked content symlinks expose each product's generated content to Astro. Each
`externalDocs: <product-id>` entry in `navigation.yml` expands that product's `navigation.json`;
page lists do not need a second manually maintained copy. Static aliases serve the Box
quickstart at `/docs/user-guide/box/`, Stash's overview at `/docs/user-guide/stash/`, and
Decider's overview at `/docs/labs/strands-decider/`.

The generator:

- strips the upstream H1 because Starlight renders the manifest title;
- adds Starlight frontmatter, an upstream edit link to the configured ref, and source
  provenance;
- rewrites links to other published manifest pages as page-relative site routes so they work
  under production and preview base paths;
- rewrites other relative links and same-repository `blob`, `tree`, and raw `main` URLs to the
  resolved build commit while keeping GitHub edit URLs on the configured editable ref;
- treats unsupported `dw` and `cedar` code fences as plain text;
- passes JSX elements through to the `.mdx` output so Astro resolves them via
  auto-import, subject to the MDX safety rules above (no `import`/`export`, no
  bare `{expression}`, no spread or expression-valued attributes);
- rejects unsafe paths, source symlinks, frontmatter, executable snippet
  includes, and anything the MDX validator blocks.

#### Adding a product

The importer core is reusable, but each product still requires explicit site wiring:

1. Add the repository, tracked ref, manifest, route prefix, navigation label, and publication
   status to `external-docs.config.json`.
2. Keep source files under `docs/`. The manifest page list explicitly selects which files the
   site publishes.
3. Add a content symlink for the generated product directory and include its Markdown path in
   the `docs` collection glob in `src/content.config.ts`.
4. Add one `externalDocs: <product-id>` placeholder at the intended location in
   `src/config/navigation.yml`.
5. Run the full CMS build and content-collection tests; the sidebar-slug validation catches a
   generated route that the content collection failed to load.

Preview pages set `pagefind: false` and `noindex, nofollow`. The sitemap and
machine-readable documentation endpoints also omit them until the site's publication status
changes to `stable`. Once stable, every page is included automatically.

Build and development scripts generate external docs before Astro starts. To preview changes
from a local product checkout instead of the configured remote ref, set its source environment
variable:

```bash
EXTERNAL_DOCS_STRANDS_BOX_SOURCE=/path/to/box \
EXTERNAL_DOCS_STRANDS_DECIDER_SOURCE=/path/to/decider \
EXTERNAL_DOCS_STRANDS_STASH_SOURCE=/path/to/stash \
npm run dev
```

Remote generation replaces each cached checkout and requires network access. Set a local source
for every configured product, as above, to start the development server offline.

### 8. Image Zoom (`starlight-image-zoom`)

**What it does:** The [starlight-image-zoom](https://github.com/HiDeoo/starlight-image-zoom) Starlight plugin wraps every Markdown image in a zoom control, so readers can click a shrunk screenshot to see it at full size. Add `data-zoom-off` to an `<img>` to opt out; images inside links are never zoomable.

**Site wiring:** The plugin normally installs its own `MarkdownContent` override, but it skips that when one already exists. Our `src/components/overrides/MarkdownContent.astro` therefore renders the plugin's `<ImageZoom />` element itself. The plugin also adds `rehype-raw` to the Markdown pipeline so it can see images written as raw HTML.

**Limits:** It only wraps `<img>` and `<picture>` in Markdown. `<Diagram>` SVGs are inlined by a component and aren't zoomable.

### 9. Docs Layout (`src/styles/custom.css`)

**What it does:** Sets the docs text column to `--sl-content-width: 55rem` (via `--docs-content-width`, which blog posts also use, because Starlight raises `--sl-content-width` to 67.5rem on splash pages) and, at 72rem and up on every page with both sidebars, gives the TOC a fixed column of `--sl-sidebar-width` (300px), matching the left sidebar, with the text centred between the two (`.right-sidebar-container` and `.main-pane` rules).

**Why:** Starlight gives the TOC a column of the TOC width plus half the spare width and pushes the text against it, so on wide screens the text sits off centre with the spare space on its left. Centring the text balances the page, and gives wide tables and images equal room on both sides.

**What readers see:** Below about 1480px there is no spare width, so the layout looks the same as Starlight's. Above that, the TOC stays pinned to the window's right edge, so it sits further from the text as the screen grows: about 220px away at 1920px and about 540px at 2560px, where Starlight keeps it 24px away.

### 10. Wide Tables and Images (`src/styles/custom.css`)

**What it does:** On large screens, a top-level table that doesn't fit the text column, or a Markdown image wider than it, grows into the spare room on both sides of the text, staying centred on it, up to `--wide-max` (72rem). Anything that fits keeps its normal width and position. Authors mark nothing, so imported product docs get it too. A component can opt in to the full wide width from its own styles with `--wide-grow` and `cqw`, as `FoundationComparison.astro` does, since the comparison wraps heavily at column width.

**Why:** Tables with long cells wrap into tall rows at column width, and large screenshots are shrunk. A page-wide content width would make every paragraph harder to read, so only tables and images grow; prose and code blocks keep the column width. Blog posts follow the same split with their own rule (see the last bullet below).

**How the width is worked out:** On docs pages, only pages with the left sidebar get wider elements, and only at 72rem and up (blog posts follow their own rule, below). Each side has `(100vw - sidebar - TOC - column) / 2 - panel padding` of room with a TOC (the text is centred between the sidebar and the TOC, see [Docs Layout](#9-docs-layout-srcstylescustomcss)), or `(100vw - sidebar - column) / 2 - panel padding` without one. With a 55rem column there is no room up to about 1536px screens; at 1728px each side gains 100px, and the 136px-per-side cap is reached at about 1850px.

- **Tables** get `width: max-content` with `min-width: 100%` and the cap as `max-width`, so a table grows only as far as its unwrapped cells need, and a table too wide even at the cap still scrolls inside itself.
- **Images** get the cap as `max-width`, so only an image wider than the column grows.
- **Centring:** `.sl-markdown-content` is an inline-size container (which stops its first child's top margin collapsing through it, so that margin is set to 0), and each element is moved by `translateX(min(0px, 50cqw - 50%))`. That is 0 for an element no wider than the column and half its overhang for a wider one.
- Only direct children of `.sl-markdown-content` widen. Inside an aside or a `<TabItem>` they stay at the width of their box. The block stops one 1.5rem panel padding short of the TOC, the sidebar or the window edge, which also absorbs the up to ~8px a classic scrollbar adds to `100vw`.
- **Blog posts** (`BlogPostLayout.astro`) use the docs text column and body text (`--docs-content-width`, 16px, 1.75 line height), and widen top-level tables and images the same way, from 50rem up. With no sidebars, each side has `(100vw - column) / 2 - 1.5rem` of room, so the 72rem cap is reached on any screen about 1200px or wider. Code blocks keep the column width.

### 11. Site Search (`src/components/SiteSearch.astro`)

**What it does:** One search dialog on every page, opened from the nav's search buttons or with Ctrl+K / Cmd+K. With no query it shows only the search box, like Starlight's dialog did. Once there's a query, a sidebar beside the results lets readers pick one entry: All, Harness + SDK (both Harness products, which are one stack, as a single entry), each other navbar product, or Blog. While Harness + SDK is selected, it also offers an SDK language. The language starts as the one the header's language toggle shows, until the reader picks one in the dialog. Each entry shows its hit count for the current query; Harness + SDK's comes from a second, product-only search, since Pagefind counts each product separately. On phones the filters are one swipeable row above the results. Search box, results and sizes follow the Starlight dialog it replaces.

**Defaults:** The dialog starts on the current page's product. On a Harness or Harness SDK page it starts on Harness + SDK, on a blog page on Blog, and on a page without a product (home, community) on All. Nothing is saved between pages.

**How pages are tagged:** Starlight still builds the Pagefind index. `src/components/SearchFacets.astro` adds hidden `data-pagefind-filter` tags for `product` and `language`, from `src/util/search-facets.ts`:

- **Product:** the navbar product whose `basePath` holds the page (the rule `currentProduct()` uses), a product landing page's own product, a changelog stream's product (`PRODUCT_RELEASE_STREAM`), or Blog plus the navbar products in a post's `product:` frontmatter. Course lessons (`/docs/learning/`), integrations (`/docs/integrations/`) and examples (`/examples/`) count as Harness SDK. Other pages outside every product (contribute, community) get no tag and show only under All.
- **Language:** the language in the path (`quickstart/python`, `/docs/api/typescript/`, `/changelog/sdk/rust/`), else the languages the page documents (`languages` / `unsupportedLanguages`). Pages that don't vary by language get every language, so a language filter keeps them.

`MarkdownContent.astro` renders the tags on every Starlight page (docs, blog, changelog), and `ProductLandingLayout.astro` on product landing pages. `BlogPostLayout.astro` passes the post's product keys through `Astro.locals.blogPostProducts`.

**Why its own dialog:** The dialog's element lives in `src/util/site-search-element.ts`, with Pagefind passed in so `test/site-search-dialog.test.ts` can drive it against a fake index. It calls Pagefind's search API (`pagefind.js`) and renders the results itself, so neither Pagefind's UI nor its stylesheet loads. Its styles are scoped to the component and use the site's tokens from `fonts.css`, so they can't leak into the pages around it. Pagefind's default UI ANDs values of the same filter (two products return nothing) and can't start with a selection.

**No load-in shift:** The filters and the starting selection are in the page HTML, and the language filter sits in the sidebar, so showing it never moves the results. Counts have reserved width, the desktop dialog keeps one width and, once there's a query, one height. Results render once per query with the filters already applied, and earlier results stay dimmed until then. A newer keystroke or filter click supersedes an older search. The index loads when a nav search button is hovered or focused, or when the dialog opens.

**Analytics:** After each search the dialog dispatches a `strands:search` event (`{ term, resultCount, filters }`, with filters as `product:Box` / `language:Python` labels) on `document`, which `Analytics.astro` reports as the search's `searchFilter`.

## Configuration (`astro.config.mjs`)

The main config ties everything together:

```javascript
import { loadSidebarFromConfig } from "./src/sidebar.ts"
import remarkMkdocsSnippets from './src/plugins/remark-mkdocs-snippets.ts'
import AutoImport from 'astro-auto-import'

const sidebar = loadSidebarFromConfig(
  path.resolve('./src/config/navigation.yml'),
  path.resolve('./src/content')  // base is src/content, not src/content/docs
)

export default defineConfig({
  markdown: {
    remarkPlugins: [remarkMkdocsSnippets],
  },
  integrations: [
    astroExpressiveCode({
      themes: ['github-light', 'github-dark'],
      // Follow Starlight's data-theme attribute instead of prefers-color-scheme
      themeCssSelector: (theme) => `[data-theme='${theme.type}']`,
    }),
    starlight({
      markdown: {
        // Process generated docs through Starlight after following their content symlinks.
        processedDirs: [
          path.resolve('.build/api-docs'),
          path.resolve('.build/external-docs'),
        ],
      },
      sidebar: sidebar,
      routeMiddleware: './src/route-middleware.ts',
      // ...
    }),
    AutoImport({
      imports: [/* ... */],
      defaultComponents: {
        // Override anchor elements for relative link resolution
        a: './src/components/PageLink.astro'
      }
    })
  ],
})
```

Notable config details:
- `themeCssSelector` on Expressive Code makes code block themes follow Starlight's `[data-theme]` attribute rather than the browser's `prefers-color-scheme`, keeping syntax highlighting in sync with the site's theme toggle.
- `processedDirs` tells Starlight to run its rehype plugins (e.g. heading anchor links) on the real resolved paths of generated documentation symlinks.
- `AutoImport` makes the following components available in every MDX page without an explicit import: `Tabs` (AutoSyncTabs), `Tab` (Starlight's TabItem), `Syntax`, and `YouTube` (from `@astro-community/astro-embed-youtube`).

## Custom Frontmatter Fields

The documentation extends Starlight's default schema with custom fields that automatically render contextual banners at the top of pages.

### `externalDocs`

Generated external pages record their product, repository, tracked ref, resolved revision,
and source file. Authors do not set this field by hand. The verified site publication status is
recorded in the generated frontmatter: `preview` renders the upstream caution, while `stable`
keeps the provenance without the caution.

### `languages`

Declares an explicit subset of SDK languages documented on a page. Omission
means the page covers Python, TypeScript, and Rust.

```yaml
---
title: My Feature
languages: [Python, TypeScript]
---
```

Use this field for a documentation gap, not for an unavailable feature. The
site preserves the reader's selected language and shows the gap only when that
language is selected. The unavailable state replaces the page body and table
of contents so another SDK's examples are never shown under that selection.

### `unsupportedLanguages`

Declares SDKs that do not implement the documented feature.

```yaml
---
title: My Feature
unsupportedLanguages: Rust
---
```

An omitted `languages` field still covers every default language except those
listed in `unsupportedLanguages`. The site preserves the reader's selected
language and shows the unavailable state only for that language. The other
SDKs' page body and table of contents remain hidden until the reader selects an
available language.

The availability note offers a "Switch to Python" button for each documented
language. It changes the stored preference the same way the header toggle does.

### `languageToggle`

Shows or hides the header language toggle on one page.

```yaml
---
title: Labs
languageToggle: false
---
```

Most pages don't need it. Only multi-language products have an SDK language:
`MULTI_LANGUAGE_PRODUCTS` in `src/util/multi-language-pages.ts` (Harness, Harness SDK, Shell, Evals,
by their navbar `basePath`), with their landing pages, plus the homepage,
examples, integrations, learning, and contribute. There a path segment such as
`quickstart/python/` sets the page language, and the toggle shows. Everywhere
else (Box, Stash, Decider, the blog, the changelog, standalone pages) there is
no page language, the toggle is hidden, and no stored language hides the page
body, even when a segment such as Box's `reference/python/` names a language.
`languages` and `unsupportedLanguages` frontmatter has no effect there.
Blog posts with SDK language tabs keep the toggle. Set the field only when a
page differs from its section. Hiding drops the visible control only; the
language preference script still runs.

### `community`

Marks a page as community-contributed content.

```yaml
---
title: Community Tool
community: true
---
```

Renders a tip aside explaining the package is community-maintained, not officially supported.

### `experimental`

Marks a feature as experimental.

```yaml
---
title: Experimental Feature
experimental: true
---
```

Renders a tip aside warning the feature may change in future versions.

### `pageType`

Says what kind of page this is, so code can ask the page instead of guessing
from its URL. The only value today is `api`, which every page under
`docs/api/` gets from `docs/api/_meta.yml`. The JSON-LD type in `Head.astro`
(`APIReference`) and the API sections of `llms.txt` and `llms-full.txt` read
it. Checks about an API page's SDK language still use the
`docs/api/<language>/` path.

### Folder metadata (`_meta.yml`)

A `_meta.yml` in a folder under `src/content/docs/` gives every docs page in that
folder and its subfolders the same frontmatter values:

```yaml
# src/content/docs/api/_meta.yml
pageType: api
```

- The nearest `_meta.yml` wins over ones higher up, and a page's own
  frontmatter wins over all of them.
- Only the keys in `folderMetaSchema` (`src/util/folder-meta.ts`) are allowed.
  An unknown key, such as `title`, or a bad value fails the build and names the
  file. To let folders set another field, add it there.
- The values are merged before the collection schema runs, so they're checked
  and appear in `entry.data` like hand-written frontmatter.
- `withFolderMeta` wraps the docs collection's `glob()` loader. It mixes a hash
  of every `_meta.yml` into each page's digest, so editing one re-parses pages
  on the next build. In `astro dev` it re-syncs the pages under the folder.
- `_meta.yml` doesn't match the `*.{md,mdx}` page patterns, so it never becomes
  a page. A folder that is a symlink into `.build/` (generated API or imported
  docs) can't hold a committed `_meta.yml`. Put it in a parent folder, as
  `docs/api/_meta.yml` does, or have the generator write it.

### Rendering Order

When multiple fields are set, banners render top to bottom: experimental → external preview →
community → languages. Community pages suppress the separate language banner.

### Sidebar Badges

Pages can display badges in sidebar navigation:

```yaml
---
title: My Page
sidebar:
  label: "AWS Lambda"
  badge:
    text: New
    variant: note
---
```

Available variants: `note`, `tip`, `caution`, `danger`, `success`, `default`

**Badge sources:** Badges like "Experimental" or "Community" are determined from page frontmatter. Add a `sidebar.badge` field to a page's frontmatter to display a badge in the sidebar.

## MDX Components

Documentation pages use MDX format and can import [Starlight components](https://starlight.astro.build/components/using-components/):

```mdx
import { Tabs, TabItem } from '@astrojs/starlight/components';

<Tabs>
  <TabItem label="Python">Python code here</TabItem>
  <TabItem label="TypeScript">TypeScript code here</TabItem>
  <TabItem label="Rust">Rust code here</TabItem>
</Tabs>
```

Available: `Tabs`/`TabItem`, `Aside`, `Card`/`CardGrid`, `LinkCard`, `Icon`, `Badge`

### Auto-Imported Components

We use [astro-auto-import](https://github.com/delucis/astro-auto-import) to make `Tabs`, `Tab`, and `Syntax` available globally without explicit imports. Since language tabs and inline language-specific identifiers appear on nearly every page, this reduces boilerplate.

```mdx
<!-- No import needed — just use directly -->
<Tabs>
  <Tab label="Python">pip install strands</Tab>
  <Tab label="TypeScript">npm install @strands-agents/sdk</Tab>
  <Tab label="Rust">cargo add strands</Tab>
</Tabs>
```

`Tabs` maps to our `AutoSyncTabs` component (auto-syncs tabs with matching labels), and `Tab` maps to Starlight's `TabItem`.

For other components, use [explicit imports](https://starlight.astro.build/components/using-components/).

## Custom Components (`src/components/`)

### `AutoSyncTabs`

A wrapper around Starlight's `Tabs` that auto-generates a `syncKey` from tab labels. Tabs with identical label sets automatically sync together across the page. Auto-imported as `Tabs` (see above).

### `Syntax`

Inline component for language-specific identifiers in prose. Renders the selected SDK variant based on the global language toggle, avoiding the `"python_name (Python) or tsName (TypeScript)"` pattern. Auto-imported.

```mdx
Pass <Syntax py="context_manager" ts="contextManager" rs="context_manager" /> to configure...
```

Props:
- `py` (required): Python syntax variant
- `ts` (required): TypeScript syntax variant
- `rs` (optional): Rust syntax variant; include it on shared three-language pages
- `plain` (default: `false`): Renders as plain text instead of `<code>`.

The component reads the same `localStorage` key as the language toggle and swaps live without page reload.

**When to use:** Any time a single identifier, method name, or parameter differs between SDKs and you're writing shared prose (not inside a `<Tab>` section).

**When NOT to use:** For code blocks (use `<Tabs>`), for conceptual differences between SDKs that aren't simple name swaps, or for content that only applies to one language.

### `PageLink`

Replaces the default anchor element to enable MkDocs-style relative linking. Resolves relative hrefs against the current page's path and validates against the content collection. Logs warnings in development for broken links. Auto-imported as the default `a` element.

### Starlight Overrides (`src/components/overrides/`)

These override default Starlight components:

- **`Head.astro`**: Adds Mermaid diagram support, loads `SiteScripts` (Shortbread + WebSDK), and emits the page JSON-LD `@graph` built by `src/util/structured-data.ts`. Non-docs pages add their own nodes (blog post, changelog release, integrations list, sample guide) by setting `Astro.locals.structuredData` in frontmatter.
- **`EditLink.astro`**: Renders nothing, so Starlight's footer has no "Edit page" link; the edit link is in `PageActions` beside the title.
- **`Header.astro`**: Custom header with navigation tabs and theme-aware logos (see [Header Navigation](#header-navigation) below).
- **`Hero.astro`**: Suppresses the Starlight hero on `/blog/` paths. Blog pages pass a dummy `hero: { actions: [] }` to collapse Starlight's two-panel layout, and this override ensures that dummy hero has no visual output.
- **`MarkdownContent.astro`**: Injects the custom frontmatter banners (experimental, external preview, community, languages) at the top of page content.
- **`PageFrame.astro`**: Extends Starlight's default `PageFrame` to add a full-width site footer containing the `Copyright` component. The footer spans the content area (respecting sidebar offset) with `--sl-color-bg-nav` background to match the header.
- **`PageTitle.astro`**: Renders the H1 (or the product hub hero) with `PageActions` beside it: small "View as Markdown" and "Edit on GitHub" links that sit next to the title when it fits and wrap below it otherwise. The Markdown link shows only on pages with an `/index.md` twin, decided by `src/util/markdown-twin.ts`, which `Head.astro` also uses for its `rel="alternate"` link.
- **`Sidebar.astro`** and **`SidebarSublist.astro`**: Custom sidebar navigation that mimics MkDocs Material theme's `navigation.sections` behavior.

#### Sidebar Navigation Style

The custom sidebar components provide a flatter navigation style.

**How it works:**
1. Top-level groups render as non-collapsible section headers (uppercase labels), unless `collapsed: true` is set in `navigation.yml`, in which case they render as a collapsible with a caret icon
2. Nested groups are collapsible with a caret icon
3. Group labels link to their first child page (clickable navigation)
4. Groups auto-expand when they contain the current page
5. Indentation only starts at depth 2+ (first level under section headers has no indent)

**Why:** Starlight's default sidebar shows all groups as collapsible accordions. This override provides a cleaner hierarchy where top-level sections are always visible, and nested groups can be both navigated to and expanded.

### Header Navigation

The custom header (`src/components/overrides/Header.astro`) replicates the navigation tabs from the MkDocs Material theme used on strandsagents.com.

**Features:**
- Navigation tabs displayed below the main header row on desktop
- Mobile dropdown menu next to the search bar for small screens
- GitHub repository dropdown (`src/components/GitHubDropdown.astro`) replacing the default social icons
- Theme-aware logos (`logo-header-light.svg` / `logo-header-dark.svg`)
- Active state detection using longest-match path logic

**Configuring Navigation Links:**

Edit `src/config/navbar.ts` to add, remove, or reorder navigation links:

```typescript
const rawNavLinks: NavLink[] = [
  { label: 'Home', href: '/' },
  {
    label: 'User Guide',
    href: '/user-guide/quickstart/overview/',
    basePath: '/user-guide/',  // Used for active state detection
  },
  {
    label: 'Contribute ❤️',
    href: 'https://github.com/strands-agents/harness-sdk/blob/main/CONTRIBUTING.md',
    external: true,  // Opens in new tab with arrow icon
  },
]
```

**GitHub dropdown:** `src/config/navbar.ts` also exports `githubSections` — an array of grouped repository links shown in the `GitHubDropdown` component (desktop) and the mobile nav menu. Edit this to add or remove repos/orgs.

**Active state logic:** The header uses `findCurrentNavSection()` from `src/route-middleware.ts` to determine which tab is active. It finds the nav link with the longest matching `basePath` (or `href` if no `basePath`) that the current URL starts with.

**Theme-aware logos:** The header renders both `logo-header-light.svg` and `logo-header-dark.svg`, using CSS to show the appropriate one based on the `[data-theme]` attribute. Logo files are in `src/assets/`.

### Internal Aside Components

Used by `MarkdownContent.astro` to render frontmatter banners:

- `ExperimentalAside.astro`
- `ExternalDocsPreviewAside.astro`
- `CommunityContributionAside.astro`
- `LanguageSupportAside.astro`

These are not meant to be imported directly in MDX files—use the frontmatter fields instead.

## Python API Reference Generation

The Python API reference documentation is auto-generated from the SDK source code using pydoc-markdown.

### Generation Script (`scripts/api-generation-python.py`)

**What it does:** Parses Python source code from the SDK and generates MDX documentation files.

**How to run:**
```bash
uv run scripts/api-generation-python.py
```

**Input:** `.build/sdk-python/src` (cloned SDK repository)
**Output:** `.build/api-docs/python/*.mdx`

**Filtering:**
- Skips private modules (any module path containing `_` prefix)
- Skips explicitly excluded modules (e.g., `strands.agent` which just re-exports)

**Output format:** Each module becomes a flat MDX file named `strands.module.name.mdx` with frontmatter containing the title, slug, and `editUrl: false` (suppresses the "Edit this page" link on generated pages).

### Symlink Setup

The generated docs are accessed via a committed symlink:
```
src/content/docs/api/python/_generated -> ../../../../../.build/api-docs/python
```

This symlink is checked into git, so no manual setup is required. The generation script outputs to `.build/api-docs/python/`, and the symlink makes those files available to the content collection.

The index page (`src/content/docs/api/python/index.mdx`) is a permanent file (not generated) that imports the `PythonApiList` component.

### Dynamic Sidebar (`src/dynamic-sidebar.ts`)

**What it does:** Builds a hierarchical sidebar structure from Python API docs at runtime, and provides pagination utilities.

**How it works:**
1. Filters docs collection for `docs/api/python/*` pages
2. Parses module names from page titles (e.g., `strands.agent.agent`)
3. Builds a nested tree structure based on module path segments
4. Converts tree to Starlight sidebar entries with groups and links

**Pagination utilities:**
- `flattenSidebar()` - Converts nested sidebar structure to a flat list of links
- `getPrevNextLinks(sidebar, titlesByHref?)` - Finds the current page in the flattened sidebar and returns prev/next links. The optional `titlesByHref` map (href → title) overrides sidebar nav labels with actual page titles.

**Sorting:**
- Alphabetical A-Z within each level
- "Experimental" group always appears last
- Groups at depth ≥2 are collapsed by default

**Example transformation:**
```
strands.agent.agent      → Agent > Agent
strands.agent.base       → Agent > Base
strands.bidi.types       → Bidi > Types
```

### Index Page Component (`src/components/PythonApiList.astro`)

**What it does:** Renders the API reference index page with a hierarchical list of all modules.

**How it works:** Uses the same `buildPythonApiSidebar()` function as the route middleware to ensure consistency between the sidebar navigation and the index page listing.

### Path Alias

Components can be imported using the `@components` alias:
```typescript
import PythonApiList from '@components/PythonApiList.astro'
```

This is configured in `tsconfig.json` under `compilerOptions.paths`.

## TypeScript API Reference Generation

The TypeScript API reference documentation is auto-generated from the SDK source code using [typedoc](https://typedoc.org/) with [typedoc-plugin-markdown](https://typedoc-plugin-markdown.org/).

### Generation Script (`scripts/api-generation-typescript.ts`)

**What it does:** Runs typedoc to generate markdown files, then post-processes them to add frontmatter.

**How to run:**
```bash
npm run sdk:generate:ts
# or
npx tsx scripts/api-generation-typescript.ts
```

**Input:** `.build/sdk-typescript/src` (cloned SDK repository)
**Output:** `.build/api-docs/typescript/{classes,interfaces,type-aliases,functions,namespaces}/*.md`

### TypeDoc Configuration (`typedoc.json`)

Key settings:
- `outputFileStrategy: "members"` - Creates separate files per class/interface/type/function
- `fileExtension: ".md"` - Outputs standard markdown format
- `basePath: ".build/sdk-typescript"` - Strips build path prefix from source links
- `hideBreadcrumbs: true`, `hidePageHeader: true` - Cleaner output for Starlight integration
- `excludeExternals: true` - Excludes re-exported symbols from external packages

### Post-Processing

The generation script performs these transformations after typedoc runs:

1. **Adds frontmatter** with title, slug, category, and `editUrl: false` (suppresses the "Edit this page" link since these files are generated):
   ```yaml
   ---
   title: "Agent"
   slug: docs/api/typescript/Agent
   category: classes
   editUrl: false
   ---
   ```
   For namespace members, the slug includes the namespace as a prefix separated by a colon:
   ```yaml
   ---
   title: "setupTracer"
   slug: docs/api/typescript/telemetry:setupTracer
   category: functions
   editUrl: false
   ---
   ```

2. **Fixes relative links** to match the flat slug structure (e.g., `../interfaces/AgentData.md` → `../AgentData.md`) and updates `.md` extensions to `.mdx`. For namespace members and namespace index pages, cross-member links are rewritten to absolute slug paths (e.g., `[TracerConfig](../interfaces/TracerConfig.md)` → `[TracerConfig](/api/typescript/telemetry:TracerConfig)`) to ensure correct resolution regardless of the page's own URL.

3. **Converts to MDX** — runs content through a `unified`/`remark-gfm` pipeline with `mdxToMarkdown()` serialization, which escapes characters that are valid in markdown but invalid in MDX (e.g. `{`, `}` outside code blocks). Content inside code fences is left untouched. Files are written as `.mdx` instead of `.md`. A targeted replacement also handles the literal string `<name>Data` that typedoc emits in prose to describe the naming pattern for data interfaces.

4. **Deletes the generated index.md** - We use our own custom index page instead

### Flat Slugs with Category Grouping

Unlike Python API docs which use hierarchical slugs based on module paths, TypeScript API docs use flat slugs:
- URL: `/docs/api/typescript/Agent/` (not `/docs/api/typescript/classes/Agent/`)
- The `category` frontmatter field is used for sidebar grouping

This keeps URLs clean while still organizing the sidebar by type (Classes, Interfaces, Type Aliases, Functions).

### Namespace Exports

When the SDK exports a namespace (e.g., `export * as telemetry from './telemetry/index.js'`), typedoc generates a nested directory structure under `namespaces/<ns>/`. The generation script handles this specially:

- The namespace index page (`namespaces/<ns>/index.md`) is kept and written as `namespaces/<ns>.mdx` with slug `api/typescript/<ns>` and category `namespaces`.
- Members of the namespace (classes, interfaces, functions, etc.) are flattened into the same top-level category directories as regular exports, but their slugs are prefixed with the namespace name using a colon separator: `docs/api/typescript/<ns>:<MemberName>`.
- All cross-member links within a namespace are rewritten to absolute slug paths to avoid broken relative links after flattening.

### Symlink Setup

The generated docs are accessed via a committed symlink:
```
src/content/docs/api/typescript/_generated -> ../../../../../.build/api-docs/typescript
```

The index page (`src/content/docs/api/typescript/index.mdx`) is a permanent file that imports the `TypeScriptApiList` component.

### Dynamic Sidebar (`src/dynamic-sidebar.ts`)

**What it does:** Builds a category-grouped sidebar structure from TypeScript API docs at runtime.

**How it works:**
1. Filters docs collection for `docs/api/typescript/*` pages
2. Groups docs by their `category` frontmatter field
3. Creates sidebar groups for Classes, Interfaces, Type Aliases, and Functions
4. Sorts entries alphabetically within each group

**Example structure:**
```
Namespaces
  └── telemetry
Classes
  ├── Agent
  ├── BedrockModel
  └── Tool
Interfaces
  ├── AgentConfig
  ├── TracerConfig       ← namespace member, slug: docs/api/typescript/telemetry:TracerConfig
  └── ToolSpec
Type Aliases
  ├── ContentBlock
  └── ToolChoice
Functions
  ├── configureLogging
  ├── setupTracer        ← namespace member, slug: docs/api/typescript/telemetry:setupTracer
  └── tool
```

### Index Page Component (`src/components/TypeScriptApiList.astro`)

**What it does:** Renders the API reference index page with a categorized list of all exports.

**How it works:** Uses the same `buildTypeScriptApiSidebar()` function as the route middleware to ensure consistency between the sidebar navigation and the index page listing.

### Content Collection Schema

The `category` field is defined in `src/content.config.ts`:
```typescript
extend: z.object({
  // ...
  category: z.string().optional(),
})
```

This allows the content collection to validate and expose the category for sidebar generation.

## Rust API Reference

The Rust API route (`src/content/docs/api/rust/index.mdx`) is a Starlight landing
page for rustdoc HTML generated from the workspace crates. The generated pages
are hosted on the same domain under `/docs/api/rust/reference/`, so guide links
stay valid before the crates are published.

### Generation Script (`scripts/api-generation-rust.ts`)

Run the generator with:

```bash
npm run sdk:generate:rs
```

The script runs:

```bash
RUSTDOCFLAGS="-D warnings" cargo doc \
  --workspace \
  --all-features \
  --no-deps
```

It uses the site-local `.build/rustdoc-target/` Cargo target directory and
copies the resulting rustdoc tree to
`public/docs/api/rust/reference/`. This includes the `strands`,
`strands-macros`, and `strands-harness` crate pages plus rustdoc's shared
search, source, and static assets. The generated public directory is ignored
by Git and copied into `dist` as regular files, which keeps preview uploads
independent of symlink handling.

Rustdoc keeps its own navigation and search rather than joining the Starlight
content collection or dynamic sidebar. Links from MDX use the
`@api/rust/<rustdoc-path>` shorthand, which resolves to the embedded reference
and remains base-path aware in previews. The generator and
`test/rust-api-links.test.ts` validate every shorthand target and anchor
against the generated rustdoc tree. The general Astro broken-link checker
skips pages inside the generated reference because `cargo doc --no-deps`
intentionally leaves dependency links external; the Rust-specific validator
still checks every site-authored entry point.

The Vite setup plugin generates missing Python and TypeScript references
independently. When the Rust reference is missing, it generates rustdoc only if
`cargo` is available; otherwise a normal local build continues with a warning.
`npm run build:all` and CI generate all three references and fail if any
generator is unavailable.


## Custom Landing Page

The landing page uses a custom layout that provides the Starlight header without the full documentation page structure, allowing for full-width marketing content.

### Landing Layout (`src/layouts/LandingLayout.astro`)

**What it does:** Provides a minimal layout with the Starlight header, theme support, and CSS variables, but without the sidebar, table of contents, or content constraints of documentation pages.

**Key features:**
- Mocks `Astro.locals.starlightRoute` with minimal data needed for the Header component
- Mocks `Astro.locals.t` translation function (with `.all()` method for Search component)
- Includes `SiteScripts` for Shortbread consent and WebSDK

**Usage:**
```astro
---
import LandingLayout from '../layouts/LandingLayout.astro'
---

<LandingLayout title="Page Title" description="Optional description">
  <!-- Full-width content here -->
</LandingLayout>
```

### Landing Page (`src/pages/index.astro`)

The main landing page includes:
- Animated parallax curves background (replicating strandsagents.com effect)
- Hero section with frosted glass effect
- Feature cards that expand on hover to show descriptions
- Testimonials slider with fade transitions and auto-play
- Footer with `Copyright` component (left-aligned, `--sl-color-bg-nav` background)

**Assets:**
- `src/assets/curve-primary.svg` and `src/assets/curve-secondary.svg` - Animated strand patterns
- `src/assets/icons/icon-*.svg` - Feature card icons

## Testimonials Content Collection

Testimonials are managed as a content collection of Markdown files, with company logos stored alongside them.

### Schema (`src/content.config.ts`)

```typescript
testimonials: defineCollection({
  loader: glob({ base: 'src/content', pattern: 'testimonials/**/*.md' }),
  schema: ({ image }) => z.object({
    name: z.string(),
    title: z.string().optional(),
    logo: image().optional(),       // Light-mode company logo
    dark_logo: image().optional(),  // Dark-mode variant (falls back to logo)
    order: z.number().default(0),
  }),
})
```

Using Astro's `image()` helper ensures logos are processed through the asset pipeline (hashed, optimized) at build time.

### Content Location

`src/content/testimonials/` — each company has a `.md` file and its logo(s) stored alongside it:

```
src/content/testimonials/
├── smartsheet.md
├── smartsheet-logo.svg
├── smartsheet-logo-white.svg   ← dark-mode variant
├── landchecker.md
├── landchecker-logo.svg
└── ...
```

### File Format

Each testimonial is a Markdown file with frontmatter metadata and the quote as the body:

```markdown
---
name: JB Brown
title: VP Engineering, Smartsheet
logo: ./smartsheet-logo.svg
dark_logo: ./smartsheet-logo-white.svg
order: 1
---

At Smartsheet, we chose Strands...
```

The `order` field controls display sequence in the slider. Logo paths are relative to the file.

### Dark/Light Logo Switching

The landing page renders both `logo` and `dark_logo` (falling back to `logo` when no dark variant exists) and uses CSS to show the appropriate one based on Starlight's `[data-theme]` attribute:

```css
.logo-dark { display: none; }
[data-theme='dark'] .logo-light { display: none; }
[data-theme='dark'] .logo-dark { display: block; }
```

## Temporary Migration Files

The following files were created to support the MkDocs → Astro migration and should be deleted once migration is complete:

### Link Conversion Utilities

These files handle converting old MkDocs-style API reference links to the new `@api` shorthand format:

- `src/util/api-link-converter.ts` - Utility functions to detect and convert old API links
- `test/api-link-converter.test.ts` - Tests for the link converter

### Migration Scripts

These scripts assist with documentation maintenance:

- `scripts/update-quickstart.ts` - Quickstart-specific transformations
- `scripts/update-language-index.ts` - Updates language index pages
- `test/update-docs.test.ts` - Tests for API link conversion utilities


## URL Redirects (Old MkDocs URLs → New CMS URLs)

The old MkDocs site used versioned URLs like `/latest/documentation/docs/<path>/` and `/1.x/documentation/docs/<path>/`. The new CMS uses clean paths like `/docs/<path>/`. Some pages also moved or were renamed. The redirect system serves registered legacy URLs statically and keeps a client-side 404 fallback for unregistered paths.

### How It Works

1. **Published route registry** (`src/config/legacy-routes.json`) records the documentation paths preserved by the redirect compatibility layer. `scripts/update-known-routes.ts` appends routes from the live sitemap.
2. **Static route builder** (`src/util/redirect.static.ts`) combines the registry with exact rename rules and page-level `redirectFrom` metadata. It resolves versioned paths at build time and supplies the result to Astro's `redirects` configuration.
3. **Readable redirect pages** (`src/plugins/legacy-redirect-pages.ts`) replace Astro's internal redirect stubs with a copy of the destination page's rendered HTML. The copy adds an early base element, redirect tag, and script, so relative links stay anchored to the destination and browsers move to the canonical URL while `curl`, agent fetch tools, and browsers without JavaScript can read the guide at the old URL. External redirects keep Astro's normal link stub.
4. **404 fallback** (`src/content/404.mdx` and `src/components/Redirect404.astro`) handles recognizable paths that are not in the published registry. It builds a `redirectFromMap` via `src/util/redirect.build.ts` and redirects in the browser.
5. **`src/util/redirect.ts`** contains the shared redirect logic:
   - `resolveRedirectFromUrl(url, redirectFromMap?)` strips the version prefix (`/latest/`, `/1.x/`, `/1.5.x/`, etc.) and the `/documentation/` segment, then delegates to `resolveRedirect()`.
   - `resolveRedirect(slug, redirectFromMap?)` checks `SLUG_RULES` first (highest priority), then falls back to `redirectFromMap` for frontmatter-based redirects.

### Page-Level Redirects (`redirectFrom` frontmatter)

Individual pages can declare old slugs that should redirect to them:

```yaml
---
title: My Page
redirectFrom:
  - docs/old/path/to/page
---
```

This is useful when a page moves to a new URL. The `redirectFrom` slugs are collected at build time into a map and passed to the client-side redirect script. They must also be registered in `src/config/legacy-routes.json`; the sitemap coverage test enforces this.

### Adding New Redirect Rules

Edit `SLUG_RULES` in `src/util/redirect.ts` for structural renames affecting many pages. For single-page moves, prefer `redirectFrom` frontmatter instead. Each `SLUG_RULES` entry has a `match` regex and a `to` string or function:

```typescript
// Static rename
{ match: exactly('docs/old/path'), to: 'docs/new/path' },

// Pattern-based rename (capture group 1 = everything after the prefix)
{ match: startsWith('docs/old-prefix'), to: (m) => `docs/new-prefix/${m[1]}` },
```

Helper builders from `src/util/regex.ts`:
- `startsWith(prefix)` — matches slugs starting with `prefix/`, captures the rest in `m[1]`
- `exactly(s)` — matches the slug exactly

### Testing

- **`test/redirect.test.ts`**: unit tests for `resolveRedirect` and `resolveRedirectFromUrl` covering slug transforms, URL normalisation, trailing-slash preservation, and `redirectFromMap` priority rules.
- **`test/redirect-static.test.ts`**: build-time route generation tests, including published versioned paths.
- **`test/legacy-redirect-pages.test.ts`**: verifies that internal legacy routes contain the destination HTML and retain browser redirect behavior.
- **`test/sitemap-coverage.test.ts`**: integration tests including:
  - Every `redirectFrom` slug declared in frontmatter has a corresponding entry in `src/config/legacy-routes.json` (fails with copy-paste-ready JSON if missing).
  - Every known route resolves to a valid CMS entry (uses `buildRedirectFromMap()` so frontmatter-based redirects are honoured).
  - Live sitemap coverage (controlled by `VERIFY_LIVE_SITEMAP=true`, skipped locally).

Run with:
```bash
npm test
```

---

## LLM-Friendly Documentation (`llms.txt`)

We provide machine-readable documentation following the [llms.txt specification](https://llmstxt.org/), optimized for both humans and AI agents.

### Why Custom Implementation

We evaluated existing Astro llms.txt plugins/integrations but found them lacking:
- They generated HTML or poorly formatted markdown with navigation clutter
- Links weren't properly resolved to our documentation structure
- No support for our custom components (tabs, code snippets, etc.)

Our implementation renders documentation through Astro's container API, applies custom HTML-to-markdown transformations, and generates clean output with correct links.

### Endpoints

- `/llms.txt` - Index with every live doc plus generated sample guides, blog posts, and changelog entries
- `/llms-full.txt` - Complete docs, generated sample guide, and blog content (excludes API reference)
- `/{slug}/index.md` - Any doc page in raw markdown format
- `/examples/{sample}/index.md` - Any generated sample guide in raw markdown format
- `/integrations.json` - Integrations catalog feed built from the `catalog` collection, described by `/integrations.schema.json`
- `/openapi.json` - OpenAPI 3.1 description of the public website data feeds

### Implementation Files

| File | Purpose |
|------|---------|
| `src/pages/llms.txt.ts` | Generates a sidebar-ordered index, then appends any remaining live docs |
| `src/pages/llms-full.txt.ts` | Renders all docs inline |
| `src/pages/[...slug]/index.md.ts` | Dynamic endpoint for individual pages |
| `src/pages/examples/[...sample]/index.md.ts` | Dynamic endpoint for generated sample guides |
| `src/pages/integrations.json.ts`, `src/pages/integrations.schema.json.ts` | Integrations feed and its JSON Schema (`src/util/catalog-feed.ts`) |
| `src/pages/openapi.json.ts`, `src/util/openapi.ts` | OpenAPI document for the public integrations feed |
| `src/util/render-to-markdown.ts` | Renders MDX entries via AstroContainer |
| `src/util/html-to-markdown.ts` | HTML→Markdown conversion with custom rules |

### HTML-to-Markdown Transformations

Uses [Turndown](https://github.com/mixmark-io/turndown) with custom rules:

- **Tables**: GFM plugin for proper markdown table syntax
- **Code blocks**: Handles both standard and Expressive Code syntax highlighting
- **Tab panels**: Wraps content with `(( tab "Label" ))` markers
- **Local links**: Rewrites to `/index.md` format for LLM consumption
- **Cleanup**: Removes screen-reader elements, empty anchors, tab navigation lists, scripts

### Link Handling

The `src/util/links.ts` module was extended:
- `toRawMarkdownUrl()` - Converts paths to index.md URLs, skips files with extensions
- `isLocalLink()` - Identifies links that should be converted (excludes .txt, external, anchors)
- `resolveHref()` - Special-cases `llms.txt` and `llms-full.txt` for proper resolution
- `getSiteOrigin()` - Returns the value of the `SITE_DOMAIN` environment variable (trailing slash stripped), or an empty string if unset. Used by `llms.txt` and `llms-full.txt` to produce absolute URLs when a domain is known.

### Absolute URLs via `SITE_DOMAIN`

By default, links in `llms.txt` and `llms-full.txt` are relative (path-only). Set the `SITE_DOMAIN` environment variable at build time to prefix all links with the full domain:

```bash
SITE_DOMAIN=https://strandsagents.com npm run build
```

Without `SITE_DOMAIN`, links remain relative (e.g. `/user-guide/quickstart/`). With it set, they become absolute (e.g. `https://strandsagents.com/user-guide/quickstart/`).

`SITE_DOMAIN` also sets Astro's `site`, the origin for canonical URLs and share images. It defaults to `https://strandsagents.com`. PR previews build under `/pr-cms-<number>/`. After redirects are generated, the `preview-indexing` integration adds `noindex` to preview HTML and points local canonical links to their production paths. External canonical links retain their destination.

## Blog

The blog is a standalone section at `/blog/` with its own content collection, layouts, components, and routes — outside of Starlight's docs collection. It follows the same pattern as the custom landing page: reuses the Starlight header via `BlogLayout.astro` while opting out of the docs chrome (sidebar, table of contents, etc.).

### Content Collections

**Authors** (`src/content/authors.yaml`):
```yaml
- id: strands-team
  name: Strands Agents Team
  role: Core Team
  bio: The team behind the Strands Agents SDK.
```

Schema: `{ id, name, role, bio, avatar? }` — all strings. The `id` field is used as the reference key from blog post frontmatter. Stored as a single YAML file (array of author objects) rather than individual JSON files per author.

**Blog Posts** (`src/content/blog/*.mdx`):
```yaml
---
title: "Post Title"
date: 2026-02-20T00:00:00.000Z
description: "Short description for cards and meta tags."
authors: ["strands-team"]     # References author file IDs
tags: ["Open Source"]
product: ["harness-sdk"]      # Required. One or more product keys; the first sets the color
draft: false                  # Excluded from production builds
coverImage: "/path/to/image"  # Optional
---
```

`product` drives the product pills and colored slugs on the blog index. Known keys come from `products` in `src/config/navigation.yml` (the slug without its slash, such as `harness-sdk` or `box`). `labs` and `community` are blog-only keys. Any other lowercase kebab-case key gets its own pill in the default color. A misspelled key is therefore not rejected: it shows up as a new pill, so check the pill row when reviewing a post.

The `readingTime` field is injected automatically by the remark plugin (see below).

Both collections are registered in `src/content.config.ts` using glob loaders, following the same pattern as testimonials.

### Reading Time Remark Plugin (`src/plugins/remark-reading-time.ts`)

Extracts text from the markdown AST and injects a `readingTime` string (e.g., "3 min read") into `file.data.astro.frontmatter`. Registered in `astro.config.mjs` under `markdown.remarkPlugins`.

Dependencies: `reading-time`, `mdast-util-to-string`.

### Blog Utilities (`src/util/blog.ts`)

Helper functions used across all blog pages:

| Function | Purpose |
|----------|---------|
| `getPublishedPosts()` | All posts sorted by date desc, excludes drafts in prod |
| `getAllTags()` | Unique tags across all published posts |
| `getPostsByTag(tag)` | Posts filtered by tag |
| `getPostsByAuthor(authorId)` | Posts filtered by author ID |
| `resolveAuthors(ids)` | Looks up author collection entries by ID |
| `tagToSlug(tag)` / `slugToTag(slug)` | Bidirectional tag↔URL conversion |
| `formatDate(date)` | Human-readable date (e.g., "February 20, 2026") |
| `postProducts(post)` | Resolves a post's `product` keys to label, slug and accent |
| `CUSTOMER_STORY_TAG` | Tag that puts a post on the blog index "Built with Strands" shelf |

### Announcement Banner

The announcement banner renders above the navigation on every page and scrolls away with the page. The homepage and
product landing pages render it at the top of `<body>`. Every other page gets it from the `PageFrame` override, which
publishes the banner's visible height as `--announcement-offset`. `--sl-nav-height` includes that offset, so the fixed
header and everything pinned below it start under the banner.

`AnnouncementBanner.astro` compares the newest published blog post with the newest active entry in
`src/content/announcements/`. The newer item appears in the banner. A same-day manual announcement wins as an explicit
override, while an explicit `expires` date pins the manual announcement through that day. Manual announcements expire
after 14 days by default, then the banner returns to the newest blog post. When the banner promotes the newest post, the
homepage community panel features the next-most-recent post instead. During a manual campaign, the panel keeps the newest
blog post visible.

### Layouts

**`BlogLayout.astro`** — Base layout for all blog pages. Uses Starlight's `<StarlightPage>` component to get the full page shell (head, styles, theme, header) for free. Passes `hasSidebar={false}` and `template: 'splash'` to suppress sidebar and doc-page chrome. Passes `hero: { actions: [] }` to collapse Starlight's two-panel layout into a single content panel (suppressing the auto-generated `PageTitle`). Extra head tags (canonical URL, OG/Twitter meta, RSS autodiscovery) are injected via the `frontmatter.head` array. A named `<slot name="head" />` is forwarded for page-specific head content (e.g. JSON-LD). The `Hero` component override (`src/components/overrides/Hero.astro`) suppresses the hero on `/blog/` paths so the dummy hero value has no visual effect.

**`BlogPostLayout.astro`** — Wraps `BlogLayout` with article-specific chrome: product labels that link to the blog index filtered by that product, title, date, reading time, description, author byline, and the cover image or, without one, a full-width hero: a tint and dot field in the lead product's color behind the whole header, with the product labels in large type. Passes its `BlogPosting` node to the page JSON-LD graph through `Astro.locals.structuredData` (see `src/util/structured-data.ts`). OG image URL: `/blog/og/{slug}.png`.

### Components (`src/components/blog/`)

| Component | Purpose |
|-----------|---------|
| `BlogCard.astro` | Card for listing pages (product slugs, title, description, date and first author). |
| `BlogFeaturedPanel.astro` | Newest post with its cover in an outlined box, followed by an "Also new" row of cards for up to three other posts from the 30 days before it. |
| `BlogProductSlugs.astro` | Colored `/product` slugs for a post, resolved from its `product` frontmatter. |
| `BlogAuthorByline.astro` | Author avatar + name + role, links to `/blog/authors/[id]/` |
| `BlogTagList.astro` | Tag chips linking to `/blog/tags/[tagSlug]/` |
| `BlogPostGrid.astro` | Reusable card grid (auto-fill, 320px min, 1200px max). Resolves authors for all posts. |

### Pages

| Route | File | Description |
|-------|------|-------------|
| `/blog/` | `src/pages/blog/index.astro` | Featured panel, product pills, search, posts grouped by month for the 12 months up to the newest post and by year before that, with "Show more", and a shelf of posts tagged `Customer Story`. The page wraps each card in an element carrying the filter data. Selection, grouping, matching and URL state live in `src/util/blog-index.ts`; the page script only toggles visibility. |
| `/blog/[slug]` | `src/pages/blog/[slug].astro` | Individual post (via `getStaticPaths`) |
| `/blog/tags/[tag]/` | `src/pages/blog/tags/[tag].astro` | Posts filtered by tag |
| `/blog/authors/[author]/` | `src/pages/blog/authors/[author].astro` | Author page with bio + their posts |

### Navigation

Blog is added to the header nav in `src/config/navbar.ts`:
```typescript
{ label: 'Blog', href: '/blog/', basePath: '/blog/' }
```
Active state is handled by the existing `findCurrentNavSection()` longest-match logic.

### RSS Feeds

| Endpoint | File |
|----------|------|
| `/blog/feed.xml` | `src/pages/blog/feed.xml.ts` — Main feed (all posts) |
| `/blog/feed/[tag].xml` | `src/pages/blog/feed/[tag].xml.ts` — Per-tag feeds |

Uses `@astrojs/rss`. Currently includes description only (not full rendered content).

### AEO (Agentic Engine Optimization)

The blog extends the existing llms.txt system:

- **`/blog/[slug]/index.md`** — Raw markdown endpoint for each post (mirrors the `[...slug]/index.md.ts` pattern for docs). Uses `renderEntryToMarkdown()` with `basePath: /blog/${post.id}/`.
- **`/llms.txt`** — Extended with a `## Blog` section listing links to blog markdown endpoints.
- **`/llms-full.txt`** — Extended to render blog posts inline after docs content.
- **`src/util/render-to-markdown.ts`** — Generalized from `CollectionEntry<'docs'>` to `CollectionEntry<'docs'> | CollectionEntry<'blog'>` with an optional `basePath` parameter.

### OG Images

Build-time OG image generation with `satori` + `@resvg/resvg-js`, shared by the site-wide default (`/og-image.png`) and per-post cards (`/blog/og/[slug].png`):
- 1200×630px images from a title + description
- Strands branding: dark green-to-black gradient, halftone dot field, wordmark, and frog mark

Implementation: `src/util/og-image.ts` (renderer), `src/pages/og-image.png.ts`, `src/pages/blog/og/[slug].png.ts`

### robots.txt

`public/robots.txt` — Allows all crawlers including GPTBot, ClaudeBot, PerplexityBot. References sitemap.

## Dependency Version Pinning

### `astro-broken-links-checker`

This package is pinned to an exact version (`1.0.6`) rather than using a semver range. It's a low-popularity package, so we avoid automatic updates to prevent potentially pulling in malicious or breaking changes without an explicit review. Before upgrading, manually inspect the changelog and diff on the package's repository.

**Known bug:** The upstream plugin does not account for Astro's `base` path configuration, causing it to incorrectly flag all internal links as broken when the site is deployed under a sub-path. See [imazen/astro-broken-link-checker#16](https://github.com/imazen/astro-broken-link-checker/issues/16).

**Local fix:** Rather than waiting for an upstream fix, the plugin source has been inlined into `scripts/astro-broken-links-checker-index.js` and `scripts/astro-broken-links-checker-check-links.js`. The fix captures `config.base` in the `astro:config:setup` hook and strips the base prefix from internal links before resolving them against the `dist/` directory. `astro.config.mjs` imports from the local copy instead of the npm package.
