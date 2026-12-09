import type { LanguageRegistration } from 'shiki'

export const DOGWOOD_GRAMMAR = {
  name: 'dogwood' as const,
  scopeName: 'source.dogwood',
  repository: {},
  patterns: [
    { name: 'comment.line.double-slash.dogwood', match: '//.*$' },
    {
      name: 'string.quoted.double.dogwood',
      begin: '"',
      end: '"',
      patterns: [{ name: 'constant.character.escape.dogwood', match: '\\\\.' }],
    },
    { name: 'keyword.other.annotation.dogwood', match: '@[a-zA-Z_][a-zA-Z_0-9]*' },
    { name: 'keyword.control.dogwood', match: '\\b(?:permit|forbid|when|unless|temporal|formerly|within)\\b' },
    { name: 'keyword.operator.dogwood', match: '\\b(?:has|like|in|is)\\b|==|!=|&&|\\|\\|' },
    { name: 'constant.language.boolean.dogwood', match: '\\b(?:true|false)\\b' },
    { name: 'constant.numeric.dogwood', match: '\\b\\d+(?:ms|[smhd])?\\b' },
  ],
} satisfies LanguageRegistration
