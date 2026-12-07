import { getSingletonHighlighter } from 'shiki'
import { SDK_LANGUAGES, type SdkLanguage } from '../config/languages'
import type { BundledLanguage, Highlighter } from 'shiki'

const themes = { light: 'github-light-default', dark: 'github-dark-default' } as const

function rowsFor(highlighter: Highlighter, source: string, lang: BundledLanguage) {
  const lines = highlighter.codeToTokensWithThemes(source, { lang, themes })
  return lines.map((tokens, index) => ({
    lineNo: index + 1,
    tokens: tokens.map(({ content, variants }) => ({
      text: content,
      color: `light-dark(${variants.light?.color ?? 'currentColor'}, ${variants.dark?.color ?? 'currentColor'})`,
    })),
  }))
}

export async function highlightCodeRows(source: string, lang: BundledLanguage) {
  const highlighter = await getSingletonHighlighter({ langs: [lang], themes: Object.values(themes) })
  return rowsFor(highlighter, source, lang)
}

export async function highlightSdkExamples(examples: Record<SdkLanguage, string>) {
  const highlighter = await getSingletonHighlighter({ langs: [...SDK_LANGUAGES], themes: Object.values(themes) })
  return {
    codePy: rowsFor(highlighter, examples.python, 'python'),
    codeTs: rowsFor(highlighter, examples.typescript, 'typescript'),
    codeRs: rowsFor(highlighter, examples.rust, 'rust'),
  }
}
