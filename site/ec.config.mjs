import { defineEcConfig } from 'astro-expressive-code'
import { CODE_THEMES } from './src/config/code-themes.ts'
import { DOGWOOD_GRAMMAR } from './src/config/dogwood-grammar.ts'

export default defineEcConfig({
  themes: Object.values(CODE_THEMES),
  shiki: { langs: [DOGWOOD_GRAMMAR] },
  // Match Starlight's active theme and frame styles.
  themeCssSelector: (theme) => `[data-theme='${theme.type}']`,
  styleOverrides: { frames: { shadowColor: 'transparent' } },
})
