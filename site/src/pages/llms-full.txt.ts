import type { APIRoute } from 'astro'
import { getCollection } from 'astro:content'
import { siteLink } from '@util/links'
import { LANDINGS, SITE_SUMMARY, SITE_TITLE, buildLlmsFull, focusedFileLines, textResponse } from '@util/llms'
import {
  FAQ_INTRO,
  FAQ_TITLE,
  faqAbsoluteMarkdownHref,
  faqAnswerMarkdown,
  faqCategories,
  faqItems,
} from '../config/faq'

function faqMarkdown(): string {
  const lines: string[] = []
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
  return lines.join('\n')
}

/**
 * The full text of every product's docs. It is larger than most context
 * windows, so it opens by pointing readers to the focused files.
 */
export const GET: APIRoute = async () => {
  const allDocs = await getCollection('docs', ({ data }) => !data.draft && data.externalDocs?.status !== 'preview')
  // Exclude API documentation from full content
  const docs = allDocs.filter((doc) => !doc.id.startsWith('docs/api/'))
  const sampleGuides = await getCollection('sampleGuides')
  const blogPosts = await getCollection('blog', ({ data }) => !data.draft)

  const content = await buildLlmsFull({
    title: SITE_TITLE,
    summary: SITE_SUMMARY,
    intro: [
      '## Focused files',
      '',
      'This file holds the full text of every Strands product’s docs and is larger than most context windows. Prefer a focused file for one product, or one SDK language of the harness:',
      '',
      ...focusedFileLines(),
    ],
    landings: LANDINGS,
    sections: [{ markdown: faqMarkdown(), source: siteLink('/faq/index.md') }],
    docs,
    sampleGuides,
    blogPosts,
  })
  return textResponse(content)
}
