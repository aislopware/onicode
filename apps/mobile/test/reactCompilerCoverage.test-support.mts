import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

export interface CompilerLoc {
  readonly start?: { readonly line?: number };
}

export interface CompilerEvent {
  readonly kind: string;
  readonly detail?: {
    readonly options?: {
      readonly category?: string;
      readonly reason?: string;
      readonly loc?: CompilerLoc | null;
      readonly details?: readonly { readonly loc?: CompilerLoc | null }[];
    };
  };
}

export interface CompiledFileReport {
  readonly file: string;
  readonly bailouts: ReadonlyArray<string>;
  readonly cachedCalls?: Readonly<Record<string, ReadonlyArray<boolean>>>;
  readonly allocations?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export const MOBILE_REACT_COMPILER_WORKER_KIND = "mobile-react-compiler-worker" as const;

export type WorkerMessage =
  | { readonly type: "report"; readonly report: CompiledFileReport }
  | {
      readonly type: "error";
      readonly file: string;
      readonly message: string;
      readonly stack?: string;
    }
  | { readonly type: "done" };

export interface WorkerPayload {
  readonly kind: typeof MOBILE_REACT_COMPILER_WORKER_KIND;
  readonly mobileRoot: string;
  readonly files: ReadonlyArray<string>;
  readonly cachedCallTargets: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly allocationFiles: ReadonlyArray<string>;
}

interface AstNode {
  readonly type: string;
  readonly loc?: CompilerLoc | null;
  readonly [key: string]: unknown;
}

// Use Metro's iOS release flags; experiments.reactCompiler enables supportsReactCompiler.
const metroCaller = {
  name: "metro",
  bundler: "metro",
  platform: "ios",
  isDev: false,
  isServer: false,
  isNodeModule: false,
  supportsStaticESM: true,
  supportsReactCompiler: true,
};

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function walkAst(
  value: unknown,
  visit: (node: AstNode, ancestors: readonly AstNode[]) => void,
  ancestors: readonly AstNode[] = [],
) {
  if (typeof value !== "object" || value === null) return;
  const node = isAstNode(value) ? value : null;
  if (node) visit(node, ancestors);
  const childAncestors = node ? [...ancestors, node] : ancestors;
  for (const child of Object.values(value)) walkAst(child, visit, childAncestors);
}

const isFunctionNode = (node: AstNode) =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

const identifierName = (value: unknown) =>
  isAstNode(value) && value.type === "Identifier" && typeof value.name === "string"
    ? value.name
    : null;

const readsCompilerCache = (value: unknown) => JSON.stringify(value).includes('"name":"$"');

function allocationKind(node: AstNode) {
  if (isFunctionNode(node)) return "function";
  if (node.type === "ObjectExpression") return "object";
  if (node.type === "ArrayExpression") return "array";
  if (node.type === "NewExpression") return "new";
  const callee = node.type === "CallExpression" ? identifierName(node.callee) : null;
  return callee === "_jsx" || callee === "_jsxs" ? "element" : null;
}

function isHookCall(node: AstNode) {
  if (node.type !== "CallExpression" || !isAstNode(node.callee)) return false;
  const callee = node.callee.type === "MemberExpression" ? node.callee.property : node.callee;
  return /^use[A-Z]/.test(identifierName(callee) ?? "");
}

// `$[n] !== props` in a guard: the block is rebuilt whenever the parent renders.
function wholePropsGuards(test: unknown, props: string): number {
  if (!isAstNode(test)) return 0;
  if (test.type === "LogicalExpression") {
    return wholePropsGuards(test.left, props) + wholePropsGuards(test.right, props);
  }
  return test.type === "BinaryExpression" && identifierName(test.right) === props ? 1 : 0;
}

// The values a compiled function builds on every render, as `line:kind`. Hook arguments and
// branches the compiler did not write are left out: effects and conditional work are not memo loss.
function renderAllocations(fn: AstNode, name: string): string[] {
  const found: string[] = [];
  const params = Array.isArray(fn.params) ? fn.params : [];
  const props = /^[A-Z]/.test(name) ? identifierName(params[0]) : null;
  const visit = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    if (!isAstNode(value)) {
      for (const child of Object.values(value)) visit(child);
      return;
    }
    if (value.type === "IfStatement") {
      if (!readsCompilerCache(value.test)) return visit(value.test);
      const guards = props === null ? 0 : wholePropsGuards(value.test, props);
      for (let guard = 0; guard < guards; guard++) found.push("whole-props");
      return visit(value.alternate);
    }
    const kind = allocationKind(value);
    if (kind) found.push(`${value.loc?.start?.line ?? "?"}:${kind}`);
    if (isFunctionNode(value)) return;
    if (isHookCall(value)) return visit(value.callee);
    for (const [key, child] of Object.entries(value)) if (key !== "loc") visit(child);
  };
  visit(fn.body);
  return found;
}

function extractCachedCalls(
  ast: unknown,
  callees: ReadonlyArray<string>,
): Record<string, boolean[]> {
  const wanted = new Set(callees);
  const byCallee: Record<string, boolean[]> = Object.fromEntries(callees.map((name) => [name, []]));
  walkAst(ast, (node, ancestors) => {
    if (node.type !== "CallExpression" || !isAstNode(node.callee)) return;
    if (node.callee.type !== "Identifier" || typeof node.callee.name !== "string") return;
    if (!wanted.has(node.callee.name)) return;
    byCallee[node.callee.name]!.push(
      ancestors.some(
        (ancestor, index) =>
          ancestor.type === "IfStatement" &&
          ancestors[index + 1] === ancestor.consequent &&
          JSON.stringify(ancestor.test).includes('"name":"$"'),
      ),
    );
  });
  return byCallee;
}

function extractFunctionAllocations(ast: unknown): Record<string, string[]> {
  const allocations: Record<string, string[]> = {};
  walkAst(ast, (node, ancestors) => {
    if (!isFunctionNode(node) || !isAstNode(node.body) || !Array.isArray(node.body.body)) return;
    if (!/"name":"_c"/.test(JSON.stringify(node.body.body[0]?.declarations?.[0]?.init?.callee))) {
      return;
    }
    const declarator = ancestors.findLast((ancestor) => ancestor.type === "VariableDeclarator");
    const name = identifierName(node.id) ?? identifierName(declarator?.id);
    if (name !== null) allocations[name] = renderAllocations(node, name);
  });
  return allocations;
}

export function createMobileCompiler(mobileRoot: string) {
  const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));
  const babel: {
    transformFileSync: (file: string, options: Record<string, unknown>) => unknown;
  } = requireFromMobile("@babel/core");
  const babelConfig: {
    readonly plugins?: ReadonlyArray<unknown>;
    readonly presets: ReadonlyArray<[string, Record<string, unknown>]>;
  } = requireFromMobile("./babel.config.js")({ cache: () => {} });
  const resolvedExpoPreset = requireFromMobile.resolve("babel-preset-expo");

  let activeEvents: CompilerEvent[] = [];
  const presets = babelConfig.presets.map(([name, options]) =>
    name === "babel-preset-expo"
      ? [
          resolvedExpoPreset,
          {
            ...options,
            "react-compiler": {
              logger: { logEvent: (_: string, event: CompilerEvent) => activeEvents.push(event) },
            },
          },
        ]
      : [name, options],
  );

  return function analyzeFile(
    file: string,
    options: {
      readonly cachedCallCallees?: ReadonlyArray<string>;
      readonly collectAllocations?: boolean;
    } = {},
  ): CompiledFileReport {
    const needAst =
      Boolean(options.collectAllocations) || (options.cachedCallCallees?.length ?? 0) > 0;
    const events: CompilerEvent[] = [];
    activeEvents = events;
    const result = babel.transformFileSync(NodePath.join(mobileRoot, file), {
      babelrc: false,
      configFile: false,
      cwd: mobileRoot,
      plugins: babelConfig.plugins,
      presets,
      caller: metroCaller,
      code: false,
      ...(needAst ? { ast: true } : {}),
    });
    const bailouts = events
      .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
      .map(
        (event) =>
          `line ${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: ${event.detail?.options?.category ?? event.kind} ${event.detail?.options?.reason ?? ""}`,
      );
    const ast =
      needAst && typeof result === "object" && result !== null && "ast" in result
        ? result.ast
        : undefined;
    return {
      file,
      bailouts,
      ...(options.cachedCallCallees?.length
        ? { cachedCalls: ast ? extractCachedCalls(ast, options.cachedCallCallees) : {} }
        : {}),
      ...(options.collectAllocations
        ? { allocations: ast ? extractFunctionAllocations(ast) : {} }
        : {}),
    };
  };
}

const workerPayload = NodeWorkerThreads.workerData as Partial<WorkerPayload> | null | undefined;
if (
  !NodeWorkerThreads.isMainThread &&
  workerPayload?.kind === MOBILE_REACT_COMPILER_WORKER_KIND &&
  typeof workerPayload.mobileRoot === "string" &&
  Array.isArray(workerPayload.files)
) {
  const payload = workerPayload as WorkerPayload;
  const analyzeFile = createMobileCompiler(payload.mobileRoot);
  const allocationSet = new Set(payload.allocationFiles);
  for (const file of payload.files) {
    try {
      const report = analyzeFile(file, {
        cachedCallCallees: payload.cachedCallTargets[file],
        collectAllocations: allocationSet.has(file),
      });
      const message: WorkerMessage = { type: "report", report };
      NodeWorkerThreads.parentPort?.postMessage(message);
    } catch (error) {
      const message: WorkerMessage = {
        type: "error",
        file,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      };
      NodeWorkerThreads.parentPort?.postMessage(message);
    }
  }
  const done: WorkerMessage = { type: "done" };
  NodeWorkerThreads.parentPort?.postMessage(done);
}
