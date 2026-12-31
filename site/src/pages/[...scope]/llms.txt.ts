import type { APIRoute, GetStaticPaths } from 'astro'
import { getCollection } from 'astro:content'
import { getReleases } from '@util/changelog'
import { buildVariantLlmsTxt, llmsVariants, textResponse, variantSegment, type LlmsVariant } from '@util/llms'
import { loadSidebarFromConfig } from '../../sidebar'
import path from 'node:path'

/** Focused llms.txt: `/<product>/llms.txt`, and `/harness/<language>/llms.txt`. */
export const getStaticPaths = (() =>
  llmsVariants().map((variant) => ({
    params: { scope: variantSegment(variant) },
    props: { variant },
  }))) satisfies GetStaticPaths

export const GET: APIRoute = async ({ props }) => {
  const { variant } = props as { variant: LlmsVariant }
  const docs = await getCollection('docs', ({ data }) => !data.draft)
  const sidebar = loadSidebarFromConfig(path.resolve('./src/config/navigation.yml'), path.resolve('./src/content'))
  const sampleGuides = await getCollection('sampleGuides')
  const releases = await getReleases()
  return textResponse(buildVariantLlmsTxt(variant, docs, sidebar, sampleGuides, releases))
}
