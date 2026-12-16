import { describe, expect, test } from "bun:test";
import {
  scanModuleReferences,
  transformImports,
} from "./transformImports";

describe("transformImports", () => {
  const resolve = (specifier: string) =>
    `bunbook:${specifier}@123`;

  test("named import", () => {
    expect(
      transformImports(
        'import { abc } from "./xyz";',
        resolve
      )
    ).toBe(
      'import { abc } from "bunbook:./xyz@123";'
    );
  });

  test("default import", () => {
    expect(
      transformImports(
        'import abc from "./xyz";',
        resolve
      )
    ).toBe(
      'import abc from "bunbook:./xyz@123";'
    );
  });

  test("side-effect import", () => {
    expect(
      transformImports('import "./xyz";', resolve)
    ).toBe('import "bunbook:./xyz@123";');
  });

  test("re-export", () => {
    expect(
      transformImports(
        'export { abc } from "./xyz";',
        resolve
      )
    ).toBe(
      'export { abc } from "bunbook:./xyz@123";'
    );
  });

  test("export all", () => {
    expect(
      transformImports(
        'export * from "./xyz";',
        resolve
      )
    ).toBe(
      'export * from "bunbook:./xyz@123";'
    );
  });

  test("dynamic import", () => {
    expect(
      transformImports(
        'const mod = await import("./xyz");',
        resolve
      )
    ).toBe(
      'const mod = await import("bunbook:./xyz@123");'
    );
  });

  test("ordinary strings remain unchanged", () => {
    const code = 'const filename = "./xyz";';

    expect(transformImports(code, resolve)).toBe(code);
  });

  test("comments remain unchanged", () => {
    const code = '// import { abc } from "./xyz";';

    expect(transformImports(code, resolve)).toBe(code);
  });

  test("TypeScript syntax remains unchanged", () => {
    const code = `
import { abc } from "./xyz";

interface Config {
  name: string;
}

const config: Config = { name: abc };
`;

    expect(transformImports(code, resolve)).toBe(
      code.replace('"./xyz"', '"bunbook:./xyz@123"')
    );
  });

  test("multiple imports", () => {
    expect(
      transformImports(
        'import "./a"; import "./b";',
        resolve
      )
    ).toBe(
      'import "bunbook:./a@123"; import "bunbook:./b@123";'
    );
  });

  test("dependency analysis", () => {
    const references = scanModuleReferences(`
      import { abc } from "./xyz";
      export * from "./config";
      const mod = await import("./dynamic");
      const filename = "./ignored";
    `);

    expect(
      references.map((reference) => reference.specifier)
    ).toEqual([
      "./xyz",
      "./config",
      "./dynamic",
    ]);
  });
});