/// <reference types="astro/client" />

declare global {
  namespace App {
    interface Locals {
      // Needed to avoid casts when accessing the starlight route
      starlightRoute: import('@astrojs/starlight/route-data').StarlightRouteData
      // Page-specific JSON-LD nodes, set in page frontmatter before Head.astro renders
      structuredData?: import('./util/structured-data').JsonLdNode[]
      // Shows (true) or hides (false) the language toggle on a non-docs page, set
      // in layout frontmatter before Navigation renders (see util/language-toggle-visibility)
      languageToggle?: boolean
    }
  }
}

export {}
