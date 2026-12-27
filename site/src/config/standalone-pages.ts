export interface IndexableStandalonePage {
  /** Route slug without leading or trailing slashes. */
  slug: string
  /** Astro source file that owns the route. */
  pageFile: string
  /** Source paths whose newest commit date represents this route in the sitemap. */
  lastmodSources?: string[]
}

function productLanding(slug: string, extraSources: string[] = []): IndexableStandalonePage {
  const pageFile = `src/pages/${slug}.astro`
  return {
    slug,
    pageFile,
    lastmodSources: [
      pageFile,
      `src/pages/${slug}/`,
      `src/config/product-landings/${slug}.ts`,
      ...extraSources,
      'src/components/SingleExampleLanding.astro',
      'src/components/ProductLanding.astro',
      'src/layouts/ProductLandingLayout.astro',
    ],
  }
}

/**
 * Indexable Astro pages that do not belong to a content collection.
 *
 * Keep this list focused on route discovery. Historical URLs belong in
 * legacy-routes.json, while generated detail pages remain owned by their
 * collections.
 */
export const INDEXABLE_STANDALONE_PAGES: IndexableStandalonePage[] = [
  {
    slug: 'box',
    pageFile: 'src/pages/box.astro',
    lastmodSources: [
      'src/pages/box.astro',
      'src/pages/box/',
      'src/config/box-landing.ts',
      'src/components/box/',
      'src/components/SiteHead.astro',
      'src/components/SocialMeta.astro',
      'src/layouts/ProductLandingLayout.astro',
    ],
  },
  productLanding('shell'),
  {
    slug: 'careers',
    pageFile: 'src/pages/careers.astro',
    lastmodSources: ['src/pages/careers.astro', 'src/content/jobs/'],
  },
  {
    slug: 'decider',
    pageFile: 'src/pages/decider.astro',
    lastmodSources: [
      'src/pages/decider.astro',
      'src/pages/decider/',
      'src/config/decider-landing.ts',
      'src/components/decider/',
      'src/components/SiteHead.astro',
      'src/components/SocialMeta.astro',
      'src/layouts/ProductLandingLayout.astro',
    ],
  },
  {
    slug: 'examples',
    pageFile: 'src/pages/examples.astro',
  },
  productLanding('evals', ['src/content/docs/user-guide/evals-sdk/landing-example.py']),
  {
    slug: 'faq',
    pageFile: 'src/pages/faq.astro',
  },
  {
    slug: 'harness',
    pageFile: 'src/pages/harness.astro',
    lastmodSources: [
      'src/pages/harness.astro',
      'src/pages/harness/',
      'src/components/HarnessLandingPage.astro',
      'src/components/ProductLanding.astro',
      'src/config/harness-landing.ts',
      'src/layouts/ProductLandingLayout.astro',
    ],
  },
  {
    slug: 'harness-sdk',
    pageFile: 'src/pages/harness-sdk.astro',
    lastmodSources: [
      'src/pages/harness-sdk.astro',
      'src/pages/harness-sdk/',
      'src/components/HarnessLandingPage.astro',
      'src/components/ProductLanding.astro',
      'src/config/harness-landing.ts',
      'src/layouts/ProductLandingLayout.astro',
    ],
  },
  {
    slug: 'integrations',
    pageFile: 'src/pages/integrations.astro',
  },
  productLanding('stash'),
]
