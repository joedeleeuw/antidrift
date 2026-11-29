import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import {
  bindingTypeAnnotation,
  constInitializer,
  findVariable,
  functionNameOf,
  isFunctionLike,
  isTestFile,
  nearestFunction,
  staticPropertyName,
  unwrapAwaitedExpression,
  unwrapExpression,
} from "../shared/scope.js";
import { resolvedTypeTexts } from "../shared/type-services.js";
import { findDescendant } from "./ast.js";

const SCOPE_SCHEMA = [
  { type: "object", properties: scopeProperties, additionalProperties: false },
];

const BODY_READ_METHODS = new Set([
  "json",
  "text",
  "arrayBuffer",
  "bytes",
  "formData",
]);
const STREAM_CONSUMER_FNS = new Set(["json", "text", "buffer", "arrayBuffer"]);
const INBOUND_REQUEST_TYPE_RE =
  /^(?:NextRequest|Request|IncomingMessage|Http2ServerRequest|HonoRequest)(?:<|$)/u;
const INBOUND_STREAM_TYPE_RE =
  /^(?:IncomingMessage|Http2ServerRequest)(?:<|$)/u;
const CHILD_PROCESS_TYPE_RE =
  /^ChildProcess(?:ByStdio|WithoutNullStreams)?(?:<|$)/u;
const CHILD_STDIO_PROPERTY_RE = /^(?:stdout|stderr)$/u;
const RESPONSE_TYPE_RE = /^(?:Response|NextResponse|KyResponse|Body)$/u;
const INBOUND_PARAM_NAME_RE = /^(?:req|request|incoming|incomingMessage)$/u;
const SERVER_HANDLER_NAME_RE =
  /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|handle\w*Request|onRequest)$/u;
const ACCUMULATE_METHOD_RE = /^(?:push|write|concat)$/u;

function isInboundRequestReceiver(receiver, sourceCode, filename) {
  const expr = unwrapExpression(receiver);
  if (!expr) return false;
  const typeTexts = resolvedTypeTexts(expr, sourceCode);
  if (typeTexts && typeTexts.length > 0) {
    if (typeTexts.some((text) => RESPONSE_TYPE_RE.test(text))) return false;
    if (typeTexts.some((text) => INBOUND_REQUEST_TYPE_RE.test(text))) {
      return isServerRequestContext(expr, sourceCode, filename);
    }
    return false;
  }
  if (expr.type === "Identifier" && INBOUND_PARAM_NAME_RE.test(expr.name)) {
    const def = findVariable(sourceCode, expr)?.defs?.[0];
    if (def?.type !== "Parameter") return false;
    const ann = def.name?.typeAnnotation?.typeAnnotation;
    if (
      ann?.type === "TSTypeReference" &&
      ann.typeName?.type === "Identifier" &&
      RESPONSE_TYPE_RE.test(ann.typeName.name)
    ) {
      return false;
    }
    return isServerRequestContext(expr, sourceCode, filename);
  }
  return false;
}

function isServerRequestContext(expr, sourceCode, filename) {
  if (expr.type === "Identifier") {
    const def = findVariable(sourceCode, expr)?.defs?.[0];
    if (def?.type === "Parameter") {
      const ann = def.name?.typeAnnotation?.typeAnnotation;
      if (
        ann?.type === "TSTypeReference" &&
        ann.typeName?.type === "Identifier" &&
        /^(?:NextRequest|IncomingMessage|Http2ServerRequest|HonoRequest)$/u.test(
          ann.typeName.name
        )
      ) {
        return true;
      }
      const enclosingFunction = nearestFunction(expr);
      const handlerName = enclosingFunction
        ? functionNameOf(enclosingFunction)
        : "";
      if (SERVER_HANDLER_NAME_RE.test(handlerName)) return true;
      const effectiveFilename =
        filename || (sourceCode.ast?.filePath ?? "").replaceAll("\\", "/");
      if (/(?:^|\/)(?:route|server|handler|api)\b/u.test(effectiveFilename)) {
        return true;
      }
      return INBOUND_PARAM_NAME_RE.test(expr.name);
    }
  }
  return false;
}

function referencesAnyName(rootNode, names) {
  return (
    findDescendant(
      rootNode,
      (cand) => cand.type === "Identifier" && names.has(cand.name),
      (cand) => !isFunctionLike(cand)
    ) !== null
  );
}

function collectAccumulatedCounterNames(bodyNode) {
  const names = new Set();
  findDescendant(
    bodyNode,
    (cand) => {
      if (
        cand.type === "AssignmentExpression" &&
        cand.left?.type === "Identifier"
      ) {
        if (cand.operator === "+=") {
          names.add(cand.left.name);
        } else if (
          cand.operator === "=" &&
          cand.right?.type === "BinaryExpression" &&
          cand.right.operator === "+" &&
          referencesAnyName(cand.right, new Set([cand.left.name]))
        ) {
          names.add(cand.left.name);
        }
      }
      return false;
    },
    (cand) => !isFunctionLike(cand)
  );
  return names;
}

function isUpperBoundComparison(node, accumulatedNames) {
  if (node.type !== "BinaryExpression") return false;
  if (node.operator === ">" || node.operator === ">=") {
    return referencesAnyName(node.left, accumulatedNames);
  }
  if (node.operator === "<" || node.operator === "<=") {
    return referencesAnyName(node.right, accumulatedNames);
  }
  return false;
}

function isLowerBoundLoopCondition(node, accumulatedNames) {
  if (node.type !== "BinaryExpression") return false;
  if (node.operator === "<" || node.operator === "<=") {
    return referencesAnyName(node.left, accumulatedNames);
  }
  if (node.operator === ">" || node.operator === ">=") {
    return referencesAnyName(node.right, accumulatedNames);
  }
  return false;
}

function hasByteCapInLoop(loopNode) {
  const body = loopNode.body;
  if (!body) return false;
  const accumulatedNames = collectAccumulatedCounterNames(body);
  if (accumulatedNames.size === 0) return false;
  if (
    loopNode.test &&
    findDescendant(
      loopNode.test,
      (node) => isLowerBoundLoopCondition(node, accumulatedNames),
      (cand) => !isFunctionLike(cand)
    ) !== null
  ) {
    return true;
  }
  return (
    findDescendant(
      body,
      (candidate) => {
        if (candidate.type !== "IfStatement") return false;
        const hasUpperCap =
          findDescendant(
            candidate.test,
            (node) => isUpperBoundComparison(node, accumulatedNames),
            (cand) => !isFunctionLike(cand)
          ) !== null;
        if (!hasUpperCap) return false;
        return (
          findDescendant(
            candidate.consequent,
            (node) =>
              node.type === "ThrowStatement" ||
              node.type === "ReturnStatement" ||
              node.type === "BreakStatement",
            (cand) => !isFunctionLike(cand)
          ) !== null
        );
      },
      (candidate) => !isFunctionLike(candidate)
    ) !== null
  );
}

function loopAccumulatesChunks(loopNode) {
  return (
    findDescendant(
      loopNode.body,
      (candidate) => {
        if (
          candidate.type === "AssignmentExpression" &&
          candidate.operator === "+="
        ) {
          return true;
        }
        return (
          candidate.type === "CallExpression" &&
          ACCUMULATE_METHOD_RE.test(staticPropertyName(candidate.callee))
        );
      },
      (candidate) => !isFunctionLike(candidate)
    ) !== null
  );
}

function isStdioMemberExpression(expr, sourceCode) {
  if (
    !expr.computed &&
    CHILD_STDIO_PROPERTY_RE.test(expr.property?.name ?? "")
  ) {
    return true;
  }
  const streamHost = unwrapExpression(expr.object);
  if (
    streamHost?.type === "MemberExpression" &&
    !streamHost.computed &&
    streamHost.property?.name === "stdio"
  ) {
    return true;
  }
  const hostTypes = resolvedTypeTexts(expr.object, sourceCode);
  return Boolean(hostTypes?.some((text) => CHILD_PROCESS_TYPE_RE.test(text)));
}

function isDestructuredStdioBinding(expr, sourceCode) {
  const def = findVariable(sourceCode, expr)?.defs?.[0];
  return (
    def?.type === "Variable" &&
    def.name?.parent?.type === "Property" &&
    CHILD_STDIO_PROPERTY_RE.test(def.name.parent.key?.name ?? "")
  );
}

function isChildProcessStdioStream(
  expression,
  sourceCode,
  visited = new Set()
) {
  const expr = unwrapExpression(expression);
  if (!expr) return false;
  if (expr.type === "MemberExpression") {
    return isStdioMemberExpression(expr, sourceCode);
  }
  if (expr.type !== "Identifier" || visited.has(expr.name)) {
    return false;
  }
  if (isDestructuredStdioBinding(expr, sourceCode)) return true;
  const init = constInitializer(sourceCode, expr);
  if (!init) return false;
  visited.add(expr.name);
  return isChildProcessStdioStream(init, sourceCode, visited);
}

function hasUntypedHandlerStreamParam(expr, sourceCode, filename) {
  if (expr.type !== "Identifier") return false;
  const def = findVariable(sourceCode, expr)?.defs?.[0];
  if (def?.type !== "Parameter") return false;
  const ann = bindingTypeAnnotation(def);
  if (ann && ann.type !== "TSAnyKeyword" && ann.type !== "TSUnknownKeyword") {
    return (
      ann.type === "TSTypeReference" &&
      ann.typeName?.type === "Identifier" &&
      INBOUND_STREAM_TYPE_RE.test(ann.typeName.name)
    );
  }
  const enclosingFunction = nearestFunction(expr);
  const handlerName = enclosingFunction
    ? functionNameOf(enclosingFunction)
    : "";
  const effectiveFilename =
    filename || (sourceCode.ast?.filePath ?? "").replaceAll("\\", "/");
  return (
    SERVER_HANDLER_NAME_RE.test(handlerName) ||
    /(?:^|\/)(?:route|server|handler|api)\b/u.test(effectiveFilename)
  );
}

function isRequestLikeStream(
  expression,
  sourceCode,
  filename = "",
  visited = new Set()
) {
  const expr = unwrapExpression(expression);
  if (!expr) return false;
  if (isChildProcessStdioStream(expr, sourceCode)) return false;
  if (isInboundRequestReceiver(expr, sourceCode, filename)) return true;
  if (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    expr.property?.name === "body" &&
    isInboundRequestReceiver(expr.object, sourceCode, filename)
  ) {
    return true;
  }
  if (expr.type === "Identifier" && !visited.has(expr.name)) {
    const init = constInitializer(sourceCode, expr);
    if (init) {
      visited.add(expr.name);
      if (isRequestLikeStream(init, sourceCode, filename, visited)) {
        return true;
      }
    }
  }
  const typeTexts = resolvedTypeTexts(expr, sourceCode);
  const hasConcreteType =
    typeTexts &&
    typeTexts.length > 0 &&
    !typeTexts.every((text) => text === "any" || text === "unknown");
  if (hasConcreteType) {
    return typeTexts.some((text) => INBOUND_STREAM_TYPE_RE.test(text));
  }
  return hasUntypedHandlerStreamParam(expr, sourceCode, filename);
}

function collectStreamConsumers(node, consumers) {
  const src = node.source?.value;
  if (src !== "node:stream/consumers" && src !== "stream/consumers") return;
  for (const spec of node.specifiers ?? []) {
    if (
      spec.type === "ImportSpecifier" &&
      STREAM_CONSUMER_FNS.has(spec.imported?.name)
    ) {
      consumers.direct.add(spec.local.name);
    } else if (
      spec.type === "ImportNamespaceSpecifier" ||
      spec.type === "ImportDefaultSpecifier"
    ) {
      consumers.namespaces.add(spec.local.name);
    }
  }
}

function isStreamConsumerCall(node, consumers) {
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "Identifier" && consumers.direct.has(callee.name)) {
    return true;
  }
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    consumers.namespaces.has(callee.object.name) &&
    STREAM_CONSUMER_FNS.has(callee.property?.name)
  );
}

function isRequestStreamReader(expression, sourceCode, filename = "") {
  const expr = unwrapExpression(expression);
  if (!expr) return false;
  if (expr.type === "Identifier") {
    const defInit = unwrapExpression(
      findVariable(sourceCode, expr)?.defs?.[0]?.node?.init
    );
    if (
      defInit?.type === "CallExpression" &&
      staticPropertyName(defInit.callee) === "getReader" &&
      defInit.callee?.type === "MemberExpression" &&
      isRequestLikeStream(defInit.callee.object, sourceCode, filename)
    ) {
      return true;
    }
  }
  const typeTexts = resolvedTypeTexts(expr, sourceCode);
  return Boolean(
    typeTexts?.some((text) =>
      /^ReadableStream(?:Default|BYOB)?Reader\b/u.test(text)
    )
  );
}

function whileReadsRequestStream(loopNode, sourceCode, filename = "") {
  return (
    findDescendant(
      loopNode.body,
      (cand) => {
        if (cand.type !== "AwaitExpression") return false;
        const call = unwrapExpression(cand.argument);
        return (
          call?.type === "CallExpression" &&
          staticPropertyName(call.callee) === "read" &&
          call.callee?.type === "MemberExpression" &&
          isRequestStreamReader(call.callee.object, sourceCode, filename)
        );
      },
      (cand) => !isFunctionLike(cand)
    ) !== null
  );
}

function checkCallExpression({
  node,
  streamConsumers,
  sourceCode,
  filename,
  context,
}) {
  if (
    isStreamConsumerCall(node, streamConsumers) &&
    node.arguments.length >= 1 &&
    isRequestLikeStream(node.arguments[0], sourceCode, filename)
  ) {
    context.report({
      node,
      message:
        "Unbounded `stream/consumers` read on inbound request stream risks OOM DoS; use a bounded body reader with a strict byte cap (413 Payload Too Large).",
    });
    return;
  }
  const callee = unwrapExpression(node.callee);
  if (
    callee?.type !== "MemberExpression" ||
    callee.computed ||
    node.arguments.length !== 0 ||
    !BODY_READ_METHODS.has(callee.property?.name)
  ) {
    return;
  }
  const receiver = unwrapAwaitedExpression(callee.object);
  if (!isInboundRequestReceiver(receiver, sourceCode, filename)) return;
  context.report({
    node,
    message: `Unbounded inbound request read \`.${callee.property.name}()\` has no byte limit; read through a shared bounded body reader that rejects oversized payloads (413).`,
  });
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require bounded byte-limit readers on inbound HTTP request bodies and streams instead of unbounded `request.json()` / `for await` accumulation.",
    },
    schema: SCOPE_SCHEMA,
  },
  create(context) {
    const filename = (context.filename ?? "").replaceAll("\\", "/");
    if (!isRuleFile(context) || isTestFile(filename)) return {};
    const sourceCode = context.sourceCode;
    const streamConsumers = { direct: new Set(), namespaces: new Set() };
    return {
      ImportDeclaration(node) {
        collectStreamConsumers(node, streamConsumers);
      },
      CallExpression(node) {
        checkCallExpression({
          node,
          streamConsumers,
          sourceCode,
          filename,
          context,
        });
      },
      ForOfStatement(node) {
        if (!node.await) return;
        if (!isRequestLikeStream(node.right, sourceCode, filename)) return;
        if (loopAccumulatesChunks(node) && !hasByteCapInLoop(node)) {
          context.report({
            node,
            message:
              "Async stream loop accumulates request chunks without an in-loop byte cap; enforce a maximum byte limit and reject oversized payloads.",
          });
        }
      },
      WhileStatement(node) {
        if (!whileReadsRequestStream(node, sourceCode, filename)) return;
        if (loopAccumulatesChunks(node) && !hasByteCapInLoop(node)) {
          context.report({
            node,
            message:
              "Stream reader loop accumulates request chunks without an in-loop byte cap; enforce a maximum byte limit and reject oversized payloads.",
          });
        }
      },
    };
  },
};
