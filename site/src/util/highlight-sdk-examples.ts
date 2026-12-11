import {
  bundledLanguages,
  bundledThemes,
  createBundledHighlighter,
  createOnigurumaEngine,
  createSingletonShorthands,
} from 'shiki'
import { CODE_THEMES } from '../config/code-themes'
import { DOGWOOD_GRAMMAR } from '../config/dogwood-grammar'
import type { SdkLanguage } from '../config/languages'

const { codeToTokensWithThemes } = createSingletonShorthands(
  createBundledHighlighter({
    langs: { ...bundledLanguages, [DOGWOOD_GRAMMAR.name]: DOGWOOD_GRAMMAR },
    themes: bundledThemes,
    engine: () => createOnigurumaEngine(import('shiki/wasm')),
  })
)

type HighlightLanguage = Parameters<typeof codeToTokensWithThemes>[1]['lang']

export async function highlightCodeRows(source: string, lang: HighlightLanguage) {
  const lines = await codeToTokensWithThemes(source, { lang, themes: CODE_THEMES })
  return lines.map((tokens, index) => ({
    lineNo: index + 1,
    tokens: tokens.map(({ content, variants }) => ({
      text: content,
      color: `light-dark(${variants.light?.color ?? 'currentColor'}, ${variants.dark?.color ?? 'currentColor'})`,
    })),
  }))
}

export async function highlightSdkExamples(examples: Record<SdkLanguage, string>) {
  const [codePy, codeTs, codeRs] = await Promise.all([
    highlightCodeRows(examples.python, 'python'),
    highlightCodeRows(examples.typescript, 'typescript'),
    highlightCodeRows(examples.rust, 'rust'),
  ])
  return { codePy, codeTs, codeRs }
}
