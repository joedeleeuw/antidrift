import {
  hasRuntimeSchemaProvenance,
  hasZodSchemaProvenance,
  resolveSchemaBuilderCall,
} from "../shared/runtime-schema-libraries.js";
import {
  calleeName,
  isFunctionLike,
  isTestFile,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";
import { getTypeServices } from "../shared/type-services.js";
import { findDescendant } from "./ast.js";
import {
  isPassedToDecoder,
  isRawDeserializeCall,
  resolveTauriIpcMethod,
} from "./boundary-decode-checks.js";

const THROWING_SCHEMA_DECODE = new Set([
  "parse",
  "parseAsync",
  "decodeUnknownSync",
  "decodeSync",
]);
const RAW_SQL_GENERIC_METHODS = new Set([
  "first",
  "all",
  "get",
  "getAll",
  "getOptional",
  "query",
  "execute",
  "raw",
]);
const SQL_RECEIVER_CHAIN_RE =
  /(?:^|\.)(?:db|database|pool|sql|sqlite|d1|tx|trx|conn|connection|client|stmt|statement|prepare|bind)\b/iu;
const PURE_ALLOCATOR_NAMES = new Set([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Array",
  "Promise",
  "Object",
  "Reflect",
  "JSON",
  "useState",
  "useRef",
  "useMemo",
  "useCallback",
  "useReducer",
  "createContext",
  "useContext",
  "forwardRef",
  "memo",
  "from",
  "of",
  "resolve",
  "reject",
  "create",
]);
const BOUNDARY_DECLARATION_RE =
  /\/node_modules\/(?:@powersync\/|@cloudflare\/|@tauri-apps\/|electron|pg|postgres|mysql2|better-sqlite3|@libsql\/|sqlite|axios|ky|got|ofetch|undici|node-fetch|@supabase\/|@trpc\/)|\/(?:d1|sqlite|powersync|database|db|http|ipc|rpc|transport|client)/iu;
const BOUNDARY_RETURN_RE =
  /\b(?:Promise|AsyncIterable|QueryResult|D1Result|RowList|Response)\b/u;
const INGRESS_SCHEMA_NAME_RE =
  /(?:Request|Body|Input|Command|Descriptor|Payload|Params|Args|Ingress)Schema$/u;
const OBJECT_POLICY_CHAIN_RE =
  /^(?:strict|strip|passthrough|catchall|extend|merge|pick|omit|partial)$/u;

function isThrowingSchemaDecodeCall(node, sourceCode) {
  if (node?.type !== "CallExpression" || node.arguments.length !== 1) {
    return false;
  }
  const callee = unwrapExpression(node.callee);
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    THROWING_SCHEMA_DECODE.has(callee.property?.name) &&
    hasRuntimeSchemaProvenance(callee.object, sourceCode)
  );
}

function isNotNestedTryOrFn(node) {
  return !isFunctionLike(node) && node.type !== "TryStatement";
}

export function checkConflatedDeserializeAndDecode(tryNode, context) {
  if (!tryNode.handler) return;
  const sourceCode = context.sourceCode;
  const rawDeserialize = findDescendant(
    tryNode.block,
    (candidate) => isRawDeserializeCall(candidate, sourceCode),
    isNotNestedTryOrFn
  );
  if (!rawDeserialize) return;
  const schemaDecode = findDescendant(
    tryNode.block,
    (candidate) => isThrowingSchemaDecodeCall(candidate, sourceCode),
    isNotNestedTryOrFn
  );
  if (!schemaDecode) return;
  context.report({
    node: schemaDecode,
    message:
      "Do not combine raw deserialization (`JSON.parse`/`.json()`) with throwing schema `.parse()` inside the same `try` block; isolate syntax parsing and decode with `.safeParse()` so syntax and schema failures stay distinct.",
  });
}

function isAstBoundaryGenericCall(node, sourceCode) {
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "Identifier" && callee.name === "useQuery") {
    const firstArg = unwrapExpression(node.arguments[0]);
    return (
      firstArg?.type === "Literal" ||
      firstArg?.type === "TemplateLiteral" ||
      (firstArg?.type === "BinaryExpression" && firstArg.operator === "+")
    );
  }
  if (callee?.type !== "MemberExpression" || callee.computed) return false;
  const method = staticPropertyName(callee);
  if (method === "json" && node.arguments.length === 0) {
    return true;
  }
  if (!RAW_SQL_GENERIC_METHODS.has(method)) return false;
  const receiverText = sourceCode.getText(callee.object);
  return SQL_RECEIVER_CHAIN_RE.test(receiverText);
}

function containsTypeParamName(ts, node, paramName) {
  if (!node || typeof node !== "object") return false;
  if (ts.isIdentifier(node) && node.text === paramName) return true;
  let found = false;
  node.forEachChild?.((child) => {
    if (!found && containsTypeParamName(ts, child, paramName)) found = true;
  });
  return found;
}

function isBoundarySignature(decl, paramName) {
  const declFile = (decl.getSourceFile?.()?.fileName ?? "").replaceAll(
    "\\",
    "/"
  );
  if (BOUNDARY_DECLARATION_RE.test(declFile)) return true;
  const returnText = (decl.type.getText?.() ?? "").trim();
  return returnText !== paramName && BOUNDARY_RETURN_RE.test(returnText);
}

function isPhantomReturnOnlyGeneric(node, sourceCode) {
  const services = getTypeServices(sourceCode);
  if (!services) return false;
  const name = calleeName(node);
  if (!name || PURE_ALLOCATOR_NAMES.has(name)) return false;
  const tsCall = services.nodeMap.get(node);
  const decl =
    tsCall && services.checker.getResolvedSignature(tsCall)?.declaration;
  const firstParam = decl?.typeParameters?.[0];
  const paramName = firstParam?.name?.text;
  if (!paramName || !decl.type) return false;
  if (/\bkeyof\b/u.test(firstParam.constraint?.getText?.() ?? "")) return false;
  if (!containsTypeParamName(services.ts, decl.type, paramName)) return false;
  const inAnyParam = (decl.parameters ?? []).some((signatureParam) =>
    containsTypeParamName(services.ts, signatureParam.type, paramName)
  );
  return !inAnyParam && isBoundarySignature(decl, paramName);
}

export function checkUntrustedBoundaryTypeArguments(
  node,
  context,
  isUnknownPreserving,
  isGeneratedIpc
) {
  const sourceCode = context.sourceCode;
  const typeArgs = node.typeArguments ?? node.typeParameters;
  const firstArg = typeArgs?.params?.[0];
  if (
    !firstArg ||
    firstArg.type === "TSVoidKeyword" ||
    firstArg.type === "TSNeverKeyword" ||
    isUnknownPreserving(firstArg) ||
    isPassedToDecoder(node, sourceCode)
  ) {
    return;
  }
  const tauriMethod = resolveTauriIpcMethod(node, sourceCode);
  if (tauriMethod) {
    if (isGeneratedIpc(firstArg, sourceCode)) return;
    context.report({
      node: typeArgs,
      message: `Do not pass an unvalidated type argument to Tauri '${tauriMethod}<...>(...)'; decode the IPC payload at the boundary with a schema validator or use generated bindings.`,
    });
    return;
  }
  if (isTestFile((context.filename ?? "").replaceAll("\\", "/"))) return;
  if (
    isAstBoundaryGenericCall(node, sourceCode) ||
    isPhantomReturnOnlyGeneric(node, sourceCode)
  ) {
    if (isGeneratedIpc(firstArg, sourceCode)) return;
    const targetName = calleeName(node) || "boundary call";
    context.report({
      node: typeArgs,
      message: `Do not pass an unvalidated return-only type argument to '${targetName}<...>(...)'; decode the boundary payload with a schema validator or use a typed schema-backed query.`,
    });
  }
}

function hasExplicitObjectKeyPolicy(node) {
  let cur = node;
  while (cur?.parent) {
    const parent = cur.parent;
    if (
      parent.type === "MemberExpression" &&
      !parent.computed &&
      parent.object === cur
    ) {
      if (OBJECT_POLICY_CHAIN_RE.test(parent.property?.name ?? "")) {
        return true;
      }
      if (parent.parent?.type === "CallExpression") {
        cur = parent.parent;
        continue;
      }
    }
    break;
  }
  return false;
}

function enclosingSchemaName(node) {
  let cur = node;
  while (cur?.parent) {
    const parent = cur.parent;
    if (
      parent.type === "VariableDeclarator" &&
      parent.id?.type === "Identifier"
    ) {
      return parent.id.name;
    }
    if (
      parent.type === "MemberExpression" &&
      parent.parent?.type === "CallExpression"
    ) {
      cur = parent.parent;
      continue;
    }
    break;
  }
  return "";
}

export function checkImplicitStripObjectSchema(
  node,
  context,
  requireExplicitPolicy
) {
  const sourceCode = context.sourceCode;
  const builder = resolveSchemaBuilderCall(node, sourceCode);
  if (
    builder?.method !== "object" ||
    !hasZodSchemaProvenance(node, sourceCode)
  ) {
    return;
  }
  if (hasExplicitObjectKeyPolicy(node)) return;
  const name = enclosingSchemaName(node);
  if (!requireExplicitPolicy && !INGRESS_SCHEMA_NAME_RE.test(name)) return;
  context.report({
    node,
    message: `Ingress schema '${name || "z.object(...)"}' silently strips unknown keys; use \`z.strictObject(...)\` / \`.strict()\` to reject unknown fields, or declare \`.strip()\` / \`z.looseObject(...)\` explicitly when ignoring extra keys is intentional.`,
  });
}
