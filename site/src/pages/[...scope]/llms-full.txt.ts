import type { APIRoute, GetStaticPaths } from 'astro'
import { getCollection } from 'astro:content'
import { buildVariantLlmsFull, llmsVariants, textResponse, variantSegment, type LlmsVariant } from '@util/llms'

/** Focused llms-full.txt: `/<product>/llms-full.txt`, and `/harness/<language>/llms-full.txt`. */
export const getStaticPaths = (() =>
  llmsVariants().map((variant) => ({
    params: { scope: variantSegment(variant) },
    props: { variant },
  }))) satisfies GetStaticPaths

export const GET: APIRoute = async ({ props }) => {
  const { variant } = props as { variant: LlmsVariant }
  const docs = await getCollection('docs', ({ data }) => !data.draft)
  const sampleGuides = await getCollection('sampleGuides')
  return textResponse(await buildVariantLlmsFull(variant, docs, sampleGuides))
}
