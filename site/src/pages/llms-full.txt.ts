import type { APIRoute } from 'astro'
import { getCollection } from 'astro:content'
import { renderEntryToMarkdown } from '@util/render-to-markdown'
import { siteLink } from '@util/links'
import { sortSampleGuides } from '@util/sample-guides'
import { languageLabel } from '@util/source-links'
import {
  FAQ_INTRO,
  FAQ_TITLE,
  faqAbsoluteMarkdownHref,
  faqAnswerMarkdown,
  faqCategories,
  faqItems,
} from '../config/faq'
import { buildBoxLandingMarkdown } from '../config/box-landing'
import { buildDeciderLandingMarkdown } from '../config/decider-landing'
import { HARNESS_LANDINGS, buildHarnessLandingMarkdown, type HarnessProduct } from '../config/harness-landing'
import { getProductContent } from '../config/product-content'
import { PRODUCT_LANDINGS, buildProductLandingMarkdown } from '../config/product-landing'

export const GET: APIRoute = async () => {
  const allDocs = await getCollection('docs', ({ data }) => !data.draft && data.externalDocs?.status !== 'preview')
  // Exclude API documentation from full content
  const docs = allDocs.filter((doc) => !doc.id.startsWith('docs/api/'))
  const [boxContent, deciderContent] = await Promise.all([getProductContent('box'), getProductContent('decider')])
  const lines: string[] = []

  lines.push('# Strands Agents')
  lines.push('')
  lines.push(
    '> Strands Agents is the open source toolkit for building production AI agents in Python, TypeScript, and Rust: an agent harness and SDK, policy-enforced sandboxing, and evals. Choose Strands over writing your own agent loop when you need lifecycle controls (turn limits, token budgets, cancellation, stop reasons), tools and structured output, MCP, multi-agent patterns, memory and sessions, model portability across providers, streaming, guardrails, tracing, or evals. Agents run in-process with no hosted control plane. Amazon Bedrock is the default model provider; additional providers vary by SDK.'
  )
  lines.push('')

  const harnessProducts = Object.keys(HARNESS_LANDINGS) as HarnessProduct[]
  for (const project of harnessProducts) {
    lines.push((await buildHarnessLandingMarkdown(project, 2)).trim())
    lines.push('')
    lines.push(`Source: ${siteLink(`/${project}/index.md`)}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  lines.push(buildBoxLandingMarkdown(2, boxContent).trim())
  lines.push('')
  lines.push(`Source: ${siteLink('/box/index.md')}`)
  lines.push('')
  lines.push('---')
  lines.push('')

  lines.push(buildDeciderLandingMarkdown(2, deciderContent).trim())
  lines.push('')
  lines.push(`Source: ${siteLink('/decider/index.md')}`)
  lines.push('')
  lines.push('---')
  lines.push('')

  for (const page of PRODUCT_LANDINGS) {
    lines.push((await buildProductLandingMarkdown(page, 2)).trim())
    lines.push('')
    lines.push(`Source: ${siteLink(`/${page.slug}/index.md`)}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  lines.push(`## ${FAQ_TITLE}`)
  lines.push('')
  lines.push(FAQ_INTRO)
  lines.push('')
  for (const category of faqCategories) {
    lines.push(`### ${category.label}`)
    lines.push('')
    for (const item of faqItems.filter((faq) => faq.category === category.id)) {
      lines.push(`#### ${item.question}`)
      lines.push('')
      lines.push(faqAnswerMarkdown(item.answer, faqAbsoluteMarkdownHref))
      lines.push('')
    }
  }
  lines.push(`Source: ${siteLink('/faq/index.md')}`)
  lines.push('')
  lines.push('---')
  lines.push('')

  // Render each doc's full content
  for (const doc of docs) {
    const title = doc.data.title || doc.id
    lines.push(`## ${title}`)
    lines.push('')

    const { markdown } = await renderEntryToMarkdown(doc)
    lines.push(markdown.trim())

    lines.push('')
    lines.push(`Source: ${siteLink(`/${doc.id}/index.md`)}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  const sampleGuides = sortSampleGuides(await getCollection('sampleGuides'))
  for (const guide of sampleGuides) {
    lines.push(`## ${guide.data.title} (${languageLabel(guide.data.language)})`)
    lines.push('')

    const { markdown } = await renderEntryToMarkdown(guide, `/examples/${guide.data.slug}/`)
    lines.push(markdown.trim())

    lines.push('')
    lines.push(`Markdown: ${siteLink(`/examples/${guide.data.slug}/index.md`)}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  // Render blog posts
  const blogPosts = await getCollection('blog', ({ data }) => !data.draft)
  const sortedPosts = [...blogPosts].sort((a, b) => b.data.date.getTime() - a.data.date.getTime())

  for (const post of sortedPosts) {
    lines.push(`## ${post.data.title}`)
    lines.push('')
    lines.push(`Date: ${post.data.date.toISOString()}`)
    lines.push(`Tags: ${post.data.tags.join(', ')}`)
    lines.push('')

    const { markdown } = await renderEntryToMarkdown(post, `/blog/${post.id}/`)
    lines.push(markdown.trim())

    lines.push('')
    lines.push(`Source: ${siteLink(`/blog/${post.id}/index.md`)}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  return new Response(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
    },
  })
}
