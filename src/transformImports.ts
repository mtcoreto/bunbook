import ts from "typescript";

export interface ModuleReference {
  specifier: string;
  start: number;
  end: number;
  kind: "import" | "export" | "dynamic-import";
}

export function scanModuleReferences(
  code: string,
  filename = "module.ts"
): ModuleReference[] {
  const source = ts.createSourceFile(
    filename,
    code,
    ts.ScriptTarget.Latest,
    true
  );

  const references: ModuleReference[] = [];

  function addReference(
    node: ts.Node,
    kind: ModuleReference["kind"]
  ): void {
    if (
      !ts.isStringLiteral(node) &&
      !ts.isNoSubstitutionTemplateLiteral(node)
    ) {
      return;
    }

    references.push({
      specifier: node.text,
      start: node.getStart(source),
      end: node.getEnd(),
      kind,
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      addReference(node.moduleSpecifier, "import");
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier
    ) {
      addReference(node.moduleSpecifier, "export");
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      addReference(node.arguments[0], "dynamic-import");
    }

    ts.forEachChild(node, visit);
  }

  visit(source);

  return references;
}

export function transformImports(
  code: string,
  resolveImport: (specifier: string) => string,
  filename = "module.ts"
): string {
  const references = scanModuleReferences(code, filename)
    .sort((a, b) => b.start - a.start);

  for (const reference of references) {
    const resolved = resolveImport(reference.specifier);

    if (resolved === reference.specifier) continue;

    code =
      code.slice(0, reference.start) +
      JSON.stringify(resolved) +
      code.slice(reference.end);
  }

  return code;
}