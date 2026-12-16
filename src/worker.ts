// Persistent Bun worker that reads code from stdin and evals it.
// Protocol: code is delimited by ___EVAL_START___ and ___EVAL_END___ markers on stdin.
// Output is delimited by ___OUT_START___ / ___OUT_END___ and ___ERR_START___ / ___ERR_END___.
//
// To share state across cells, we rewrite top-level const/let/class declarations
// to var (which persists on globalThis in indirect eval) and use Bun.Transpiler
// to convert TypeScript to JavaScript before eval.

import fs from "node:fs";
import path from "node:path";
import { transformDeclarations, extractVarNames } from "./transformCode.js";
import { transformImports } from "./transformImports.js";

Bun.plugin({
  name: "bunbook-virtual-modules",
  setup(builder) {
    builder.onLoad(
      { filter: /.*/, namespace: "bunbook" },
      ({ path: modulePath }) => {
        console.error("[onLoad]", modulePath);

        const module = virtualModules.get(modulePath);

        if (!module) {
          throw new Error(`Unknown virtual module: ${modulePath}`);
        }

        const source = fs.readFileSync(module.file, "utf8");

        const contents = transformImports(source, specifier => {
          const isLocal =
            specifier.startsWith("./") ||
            specifier.startsWith("../") ||
            path.isAbsolute(specifier);

          if (!isLocal) return specifier;

          const dependency = Bun.resolveSync(specifier, path.dirname(module.file));
          const version = module.dependencies.get(dependency);

          if (version === undefined) return specifier;

          return `bunbook:${dependency}@${version}`;
        }, module.file);

        return { contents, loader: "ts" };
      }
    );
  },
});

const EVAL_START = "___EVAL_START___";
const EVAL_END = "___EVAL_END___";
const DISPLAY_START = "___DISPLAY_OUTPUT___";
const DISPLAY_END = "___END_DISPLAY___";

const PLOTLY_FALLBACK_HTML = `<p style="color:#888;font-size:13px">Plotly chart — install <a href="https://marketplace.visualstudio.com/items?itemName=DavidBuezas.bunbook">BunBook</a> in VS Code to view interactive plots.</p>`;

const transpiler = new Bun.Transpiler({ loader: "ts" });

interface VirtualModule {
  file: string;
  dependencies: Map<string, string>;
}
const virtualModules = new Map<string, VirtualModule>();

// Write a display payload to stdout using the marker protocol.
// payload: { items: [{ mime: string, data: string }] }
function writeDisplay(payload: { items: { mime: string; data: string }[] }) {
  process.stdout.write(DISPLAY_START + JSON.stringify(payload) + DISPLAY_END);
}

// Generic display function with overloads and convenience methods.
function display(dataOrRecord: string | Record<string, string>, mime?: string) {
  if (typeof dataOrRecord === "string") {
    // display("raw string", "text/plain")
    writeDisplay({ items: [{ mime: mime || "text/plain", data: dataOrRecord }] });
  } else {
    // display({ "text/html": "<b>hi</b>", "text/plain": "hi" })
    const items = Object.entries(dataOrRecord).map(([m, d]) => ({ mime: m, data: d }));
    writeDisplay({ items });
  }
}

display.html = (html: string) => {
  writeDisplay({ items: [{ mime: "text/html", data: html }] });
};

display.image = (buffer: Buffer | Uint8Array, mime: string = "image/png") => {
  const b64 = Buffer.from(buffer).toString("base64");
  writeDisplay({ items: [{ mime, data: b64 }] });
};

display.markdown = (md: string) => {
  writeDisplay({ items: [{ mime: "text/markdown", data: md }] });
};

display.json = (obj: any) => {
  writeDisplay({ items: [{ mime: "application/json", data: JSON.stringify(obj, null, 2) }] });
};

display.svg = (svg: string) => {
  writeDisplay({ items: [{ mime: "image/svg+xml", data: svg }] });
};

display.plotly = (data: any[], layout?: any, config?: any) => {
  const json = JSON.stringify({ data, layout, config });
  writeDisplay({
    items: [
      { mime: "application/vnd.bunbook.plotly", data: json },
      { mime: "text/html", data: PLOTLY_FALLBACK_HTML },
    ],
  });
};

(globalThis as any).display = display;

// Provide Plotly.newPlot globally as an alias for display.plotly().
(globalThis as any).Plotly = {
  newPlot: display.plotly,
};

// Resolve a module specifier to an absolute path from the notebook's cwd.
function resolveImportPath(specifier: string): string {
  let resolved: string;

  try {
    resolved = Bun.resolveSync(specifier, process.cwd());
  } catch {
    return specifier;
  }

  const isLocal =
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    path.isAbsolute(specifier);

  if (!isLocal) return resolved;

  return registerModule(resolved);
}

// Replace import.meta references which are not valid in eval context.
function replaceImportMeta(code: string): string {
  return code
    .replace(/\bimport\.meta\.dir\b/g, "process.cwd()")
    .replace(/\bimport\.meta\.file\b/g, "__filename")
    .replace(/\bimport\.meta\.url\b/g, `"file://" + process.cwd() + "/"`)
    .replace(/\bimport\.meta\.path\b/g, "process.cwd()")
    .replace(/\bimport\.meta\b/g, `({ dir: process.cwd(), file: __filename, url: "file://" + process.cwd() + "/", path: process.cwd() })`);
}

let buffer = "";
let processing = false;
const queue: string[] = [];

// Helper: write to stdout/stderr via process (Node-style) and wait for flush.
// All output (markers, user code, Plotly) goes through process.stdout/stderr
// to avoid ordering issues between Bun.write and process.stdout.write.
function writeOut(data: string): Promise<void> {
  return new Promise((r) => { process.stdout.write(data, () => r()); });
}
function writeErr(data: string): Promise<void> {
  return new Promise((r) => { process.stderr.write(data, () => r()); });
}

async function processCode(code: string) {
  await Bun.sleep(0);

  await writeOut("\n___OUT_START___\n");
  await writeErr("\n___ERR_START___\n");

  try {
    // Transpile TS -> JS, then rewrite declarations for persistence
    const js = transpiler.transformSync(code);
    const rewritten = transformDeclarations(js, resolveImportPath);
    // Replace import.meta after AST transform (string-level is fine here)
    const final = replaceImportMeta(rewritten);

    // Use indirect eval for global scope. Wrap in async IIFE to support
    // top-level await and dynamic imports. Var declarations inside the IIFE
    // are captured and assigned to globalThis so they persist across cells.
    const indirectEval = eval;

    // Extract var names to hoist to globalThis after the IIFE runs
    const varNames = extractVarNames(final);
    const hoistCode = varNames
      .map((n) => `globalThis.${n} = ${n};`)
      .join("\n");
    const wrapped = `(async () => {\n${final}\n${hoistCode}\n})()`;
    await indirectEval(wrapped);
  } catch (err: any) {
    const msg = err?.stack ?? err?.message ?? String(err);
    console.error(msg);
  }

  await writeOut("\n___OUT_END___\n");
  await writeErr("\n___ERR_END___\n");
}

async function processQueue() {
  if (processing) return;
  processing = true;
  while (queue.length > 0) {
    const code = queue.shift()!;
    await processCode(code);
  }
  processing = false;
}

function scanDependencies(file: string, visited = new Map<string, string[]>()): Map<string, string[]> {
  if (visited.has(file)) return visited;

  const dependencies: string[] = [];
  visited.set(file, dependencies);

  const source = fs.readFileSync(file, "utf8");

  for (const { path: specifier } of transpiler.scanImports(source)) {
    const isLocal =
      specifier.startsWith("./") ||
      specifier.startsWith("../") ||
      path.isAbsolute(specifier);

    if (!isLocal) continue;

    const resolved = Bun.resolveSync(specifier, path.dirname(file));

    dependencies.push(resolved);
    scanDependencies(resolved, visited);
  }

  return visited;
}

function getReachableModules(file: string, graph: Map<string, string[]>, visited = new Set<string>()): Set<string> {
  if (visited.has(file)) return visited;

  visited.add(file);

  for (const dependency of graph.get(file) ?? []) {
    getReachableModules(dependency, graph, visited);
  }

  return visited;
}

function getModuleVersions(file: string): Map<string, string> {
  const graph = scanDependencies(file);
  const versions = new Map<string, string>();

  const timestamps = new Map(
    [...graph.keys()].map((file) => [
      file,
      fs.statSync(file).mtimeMs,
    ])
  );

  for (const file of graph.keys()) {
    const fingerprint = [...getReachableModules(file, graph)]
      .sort()
      .map((file) => [file, timestamps.get(file)]);

    versions.set(file, Bun.hash(JSON.stringify(fingerprint)).toString(16));
  }

  return versions;
}

function registerModule(file: string): string {
  const versions = getModuleVersions(file);

  for (const [moduleFile, version] of versions) {
    const id = `${moduleFile}@${version}`;

    if (virtualModules.has(id)) continue;

    virtualModules.set(id, {
      file: moduleFile,
      dependencies: versions,
    });
  }

  return `bunbook:${file}@${versions.get(file)}`;
}

process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;

  while (true) {
    const startIdx = buffer.indexOf(EVAL_START);
    const endIdx = buffer.indexOf(EVAL_END);
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) break;

    const code = buffer.slice(startIdx + EVAL_START.length, endIdx);
    buffer = buffer.slice(endIdx + EVAL_END.length);
    queue.push(code);
  }

  processQueue();
});

process.stdout.write("___WORKER_READY___\n");
