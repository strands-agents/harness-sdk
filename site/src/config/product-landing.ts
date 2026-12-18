import { siteLink } from '../util/links'
import { buildProductContentMarkdown, getProductContent } from './product-content'
import type { ProductContentProject } from './product-content'

interface LandingLink {
  label: string
  href: string
}

export interface LandingPage {
  name: string
  headline: string
  description: string
  quickstart: string
  packages?: readonly LandingLink[]
  exampleTitle: string
  exampleDescription: string
  features: (LandingLink & { category: string; title: string; description: string })[]
  nextSteps: LandingLink[]
}

export interface ProductLandingPage extends LandingPage {
  slug: ProductContentProject
  install: string
  example: { language: 'json' | 'python' | 'toml'; source: string }
}

export const PRODUCT_LANDINGS = Object.values(
  import.meta.glob<ProductLandingPage>('./product-landings/*.ts', { eager: true, import: 'default' })
)

export async function buildLandingMarkdown(
  project: ProductContentProject,
  page: LandingPage,
  exampleLines: readonly string[],
  headingLevel: 1 | 2
) {
  const heading = '#'.repeat(headingLevel)
  const level = `${heading}#`
  const content = await getProductContent(project)
  return [
    `${heading} ${page.name}`,
    '',
    page.description,
    '',
    `${level} ${page.exampleTitle}`,
    '',
    page.exampleDescription,
    '',
    ...exampleLines,
    ...(page.packages?.length
      ? [`${level} Packages`, '', ...page.packages.map(({ label, href }) => `- [${label}](${href})`), '']
      : []),
    `${level} Capabilities`,
    '',
    ...page.features.map(
      ({ title, description, label, href }) => `- **${title}.** ${description} [${label}](${siteLink(href)}).`
    ),
    '',
    ...buildProductContentMarkdown(content, headingLevel + 1),
    `${level} Start with ${page.name}`,
    '',
    ...page.nextSteps.map(({ label, href }) => `- [${label}](${siteLink(href)})`),
    '',
  ].join('\n')
}

export function buildProductLandingMarkdown(page: ProductLandingPage, headingLevel: 1 | 2 = 1) {
  return buildLandingMarkdown(
    page.slug,
    page,
    ['```sh', page.install, '```', '', `\`\`\`${page.example.language}`, page.example.source, '```', ''],
    headingLevel
  )
}

export async function productLandingMarkdownResponse(page: ProductLandingPage) {
  return new Response(await buildProductLandingMarkdown(page), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  })
}
