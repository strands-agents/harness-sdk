/// <reference types="astro/client" />

declare global {
  namespace App {
    interface Locals {
      // Needed to avoid casts when accessing the starlight route
      starlightRoute: import('@astrojs/starlight/route-data').StarlightRouteData
      // Page-specific JSON-LD nodes, set in page frontmatter before Head.astro renders
      structuredData?: import('./util/structured-data').JsonLdNode[]
      /** Extra links beside the page title (see PageActions.astro), set by pages without a docs entry. */
      pageActions?: import('./util/page-actions').PageAction[]
      // Shows (true) or hides (false) the language toggle on a non-docs page, set
      // in layout frontmatter before Navigation renders (see util/language-toggle-visibility)
      languageToggle?: boolean
      /** `product:` keys of the blog post being rendered, set by BlogPostLayout for search facets. */
      blogPostProducts?: string[]
    }
  }
}

export {}
