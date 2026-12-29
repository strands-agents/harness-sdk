import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const a2aDir = fileURLToPath(new URL('..', import.meta.url))
const sources = readdirSync(a2aDir).filter((name) => name.endsWith('.ts'))

/**
 * Lists `namespace.member` reads on a `import * as namespace from '@a2a-js/sdk...'` binding. webpack 5 and
 * ncc analyze those reads statically and reject a member that the installed `@a2a-js/sdk` major lacks, even
 * when the code never runs on that major. Binding the namespace to a local constant first keeps the read
 * out of that analysis, so only the constant may be read by property.
 */
function directNamespaceReads(text: string): string[] {
  const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true)
  const namespaces = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const bindings = statement.importClause?.namedBindings
    if (
      bindings !== undefined &&
      ts.isNamespaceImport(bindings) &&
      statement.moduleSpecifier.text.startsWith('@a2a-js/sdk')
    ) {
      namespaces.add(bindings.name.text)
    }
  }
  const reads: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      namespaces.has(node.expression.text)
    ) {
      reads.push(node.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return reads
}

describe('@a2a-js/sdk namespace imports', () => {
  it.each(sources)('%s reads no member straight off a namespace import', (name) => {
    expect(directNamespaceReads(readFileSync(`${a2aDir}${name}`, 'utf8'))).toStrictEqual([])
  })

  it('finds a direct read, so the guard above can fail', () => {
    const direct = "import * as sdk from '@a2a-js/sdk'\nexport const role = sdk.Role.ROLE_USER"
    const indirect = "import * as ns from '@a2a-js/sdk'\nconst sdk = ns\nexport const role = sdk.Role.ROLE_USER"
    expect(directNamespaceReads(direct)).toStrictEqual(['sdk.Role'])
    expect(directNamespaceReads(indirect)).toStrictEqual([])
  })
})
