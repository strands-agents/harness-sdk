import { getSingletonHighlighter } from 'shiki'
import { SDK_LANGUAGES, type SdkLanguage } from '../config/languages'

const themes = { light: 'github-light-default', dark: 'github-dark-default' } as const

export async function highlightSdkExamples(examples: Record<SdkLanguage, string>) {
  const highlighter = await getSingletonHighlighter({
    langs: [...SDK_LANGUAGES],
    themes: Object.values(themes),
  })

  function highlightedRows(lang: SdkLanguage) {
    const lines = highlighter.codeToTokensWithThemes(examples[lang], { lang, themes })
    return lines.map((tokens, index) => ({
      lineNo: index + 1,
      tokens: tokens.map(({ content, variants }) => ({
        text: content,
        color: `light-dark(${variants.light?.color ?? 'currentColor'}, ${variants.dark?.color ?? 'currentColor'})`,
      })),
    }))
  }

  return {
    codePy: highlightedRows('python'),
    codeTs: highlightedRows('typescript'),
    codeRs: highlightedRows('rust'),
  }
}
