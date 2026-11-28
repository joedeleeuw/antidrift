import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import {
  calleeName,
  constInitializer,
  findVariable,
  isFunctionLike,
  isTestFile,
  nearestFunction,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";
import { findDescendant } from "./ast.js";

const SCOPE_SCHEMA = [
  { type: "object", properties: scopeProperties, additionalProperties: false },
];

const TX_REGISTRAR_RE =
  /^(?:begin|transaction|\$transaction|withTransaction|writeTransaction|readTransaction|readLock)$/u;
const PROMISE_COMBINATORS = new Set(["all", "allSettled", "race", "any"]);
const EXTERNAL_IO_CALL_RE = /^(?:fetch|spawn|execFile|exec|send)$/u;
const SYNC_IO_PACKAGE_RE =
  /^(?:node:)?(?:fs|child_process|crypto|zlib)(?:\/|$)/u;
const HOT_EVENTS = new Set([
  "resize",
  "move",
  "scroll",
  "wheel",
  "pointermove",
  "mousemove",
  "input",
  "keydown",
  "data",
  "message",
  "request",
  "upgrade",
]);
const CLI_SCRIPT_RE =
  /(?:^|\/)(?:scripts|bin|migrations)\/|\.config\.[cm]?[jt]sx?$/u;
const IO_AWAIT_RECEIVER_RE =
  /^(?:db|database|pool|sql|tx|trx|client|prisma|supabase|redis|s3|http|api|fs|fsPromises|this)$/iu;
const IO_AWAIT_METHOD_RE =
  /^(?:query|execute|exec|all|get|run|rows|first|fetch|send|readFile|writeFile|readdir|stat|unlink|request|post|put|patch|delete)$/u;

function referencesBinding(node, binding, sourceCode) {
  return (
    findDescendant(
      node,
      (cand) =>
        cand.type === "Identifier" && findVariable(sourceCode, cand) === binding
    ) !== null
  );
}

function checkTransactionCallback(callNode, context) {
  const method = staticPropertyName(callNode.callee);
  if (!TX_REGISTRAR_RE.test(method)) return;
  const callback = unwrapExpression(callNode.arguments[0]);
  if (!isFunctionLike(callback) || callback.params[0]?.type !== "Identifier") {
    return;
  }
  const sourceCode = context.sourceCode;
  const txBinding = findVariable(sourceCode, callback.params[0]);
  if (!txBinding) return;
  findDescendant(
    callback.body,
    (candidate) => {
      if (candidate.type === "CallExpression") {
        const callee = unwrapExpression(candidate.callee);
        if (
          callee?.type === "MemberExpression" &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "Promise" &&
          PROMISE_COMBINATORS.has(callee.property?.name) &&
          referencesBinding(candidate.arguments[0], txBinding, sourceCode)
        ) {
          context.report({
            node: candidate,
            message:
              "Do not run `Promise.all`/combinators over a serialized SQL transaction handle; statements on one connection serialize and can deadlock or corrupt ordering—batch in SQL or run sequentially.",
          });
        }
      }
      if (candidate.type === "AwaitExpression") {
        const awaited = unwrapExpression(candidate.argument);
        if (
          awaited?.type === "CallExpression" &&
          EXTERNAL_IO_CALL_RE.test(calleeName(awaited))
        ) {
          context.report({
            node: candidate,
            message:
              "External network/object-store/subprocess I/O inside a SQL transaction pins pool connections across RTTs; move external I/O outside the transaction.",
          });
        }
      }
      return false;
    },
    (candidate) => !isFunctionLike(candidate)
  );
}

function isPromiseChainTarget(left, right, sourceCode) {
  const leftText = sourceCode.getText(left).replaceAll(/\s+/gu, "");
  let cur = unwrapExpression(right);
  let sawThen = false;
  while (
    cur?.type === "CallExpression" &&
    cur.callee?.type === "MemberExpression" &&
    !cur.callee.computed
  ) {
    const method = cur.callee.property?.name;
    if (method === "then" || method === "catch" || method === "finally") {
      sawThen = true;
      cur = unwrapExpression(cur.callee.object);
      continue;
    }
    break;
  }
  if (!sawThen || !cur) return false;
  return sourceCode.getText(cur).replaceAll(/\s+/gu, "") === leftText;
}

function isDirectResolveCall(node, resolveBinding, sourceCode) {
  const expr = unwrapExpression(node);
  return (
    expr?.type === "CallExpression" &&
    expr.callee?.type === "Identifier" &&
    findVariable(sourceCode, expr.callee) === resolveBinding
  );
}

function executorSettlesSynchronously(executor, resolveBinding, sourceCode) {
  const body = executor.body;
  if (!body) return false;
  if (body.type !== "BlockStatement") {
    return isDirectResolveCall(body, resolveBinding, sourceCode);
  }
  return body.body.some((stmt) => {
    if (stmt.type === "ExpressionStatement") {
      return isDirectResolveCall(stmt.expression, resolveBinding, sourceCode);
    }
    if (stmt.type === "ReturnStatement") {
      return isDirectResolveCall(stmt.argument, resolveBinding, sourceCode);
    }
    return false;
  });
}

function isRejectlessPromiseExpr(expr, sourceCode) {
  let node = unwrapExpression(expr);
  if (node?.type === "Identifier") {
    node = unwrapExpression(constInitializer(sourceCode, node));
  }
  if (
    node?.type !== "NewExpression" ||
    node.callee?.type !== "Identifier" ||
    node.callee.name !== "Promise"
  ) {
    return false;
  }
  const executor = unwrapExpression(node.arguments[0]);
  if (!isFunctionLike(executor)) return false;
  const rejectParam = executor.params[1];
  const hasRejectRead =
    rejectParam?.type === "Identifier" &&
    (findVariable(sourceCode, rejectParam)?.references ?? []).some((ref) =>
      ref.isRead()
    );
  if (hasRejectRead) return false;
  const resolveParam = executor.params[0];
  const resolveBinding =
    resolveParam?.type === "Identifier"
      ? findVariable(sourceCode, resolveParam)
      : null;
  if (
    resolveBinding &&
    executorSettlesSynchronously(executor, resolveBinding, sourceCode)
  ) {
    return false;
  }
  const text = sourceCode.getText(executor.body);
  return !/\b(?:setTimeout|requestAnimationFrame|queueMicrotask)\b/u.test(text);
}

function isHotSyncContext(node) {
  const enclosingFunction = nearestFunction(node);
  if (!enclosingFunction) return false;
  if (enclosingFunction.async) return true;
  const parent = enclosingFunction.parent;
  return (
    parent?.type === "CallExpression" &&
    (staticPropertyName(parent.callee) === "on" ||
      staticPropertyName(parent.callee) === "addEventListener") &&
    parent.arguments[0]?.type === "Literal" &&
    HOT_EVENTS.has(parent.arguments[0].value)
  );
}

function isIoAwaitExpression(awaitNode) {
  const expr = unwrapExpression(awaitNode.argument);
  if (expr?.type === "TaggedTemplateExpression") {
    const tag =
      expr.tag?.type === "Identifier"
        ? expr.tag.name
        : staticPropertyName(expr.tag);
    return /^(?:sql|tx|trx|db)$/iu.test(tag);
  }
  if (expr?.type !== "CallExpression") return false;
  const name = calleeName(expr);
  if (name === "fetch") return true;
  if (expr.callee?.type === "MemberExpression" && !expr.callee.computed) {
    const method = expr.callee.property?.name ?? "";
    const objName =
      expr.callee.object?.type === "Identifier"
        ? expr.callee.object.name
        : staticPropertyName(expr.callee.object);
    return (
      IO_AWAIT_METHOD_RE.test(method) &&
      (IO_AWAIT_RECEIVER_RE.test(objName) ||
        /^(?:sql|db|store)$/iu.test(objName))
    );
  }
  return false;
}

function isExemptSequentialLoop(loopNode, sourceCode) {
  if (
    loopNode.type === "WhileStatement" &&
    /\.(?:shift|pop)\s*\(/u.test(sourceCode.getText(loopNode.test))
  ) {
    return true;
  }
  const hasTryCatchReturn =
    findDescendant(
      loopNode.body,
      (cand) => cand.type === "TryStatement" && Boolean(cand.handler),
      (cand) => !isFunctionLike(cand)
    ) !== null;
  if (hasTryCatchReturn) return true;
  const bodyText = sourceCode.getText(loopNode.body);
  return /\b(?:cursor|nextCursor|pageToken|offset|continuation)\s*=/u.test(
    bodyText
  );
}

function enclosingTransactionBinding(loopNode, sourceCode) {
  const enclosingFn = nearestFunction(loopNode);
  if (!enclosingFn || enclosingFn.params[0]?.type !== "Identifier") return null;
  const call = enclosingFn.parent;
  if (
    call?.type !== "CallExpression" ||
    unwrapExpression(call.arguments[0]) !== enclosingFn ||
    !TX_REGISTRAR_RE.test(staticPropertyName(call.callee))
  ) {
    return null;
  }
  return findVariable(sourceCode, enclosingFn.params[0]);
}

function hasLoopCarriedDependency(loopNode, ioAwait, sourceCode) {
  const bodyRange = loopNode.body?.range;
  if (!bodyRange) return false;
  const carriedBindings = new Set();
  findDescendant(
    loopNode.body,
    (cand) => {
      if (
        cand.type === "AssignmentExpression" &&
        cand.left?.type === "Identifier"
      ) {
        const binding = findVariable(sourceCode, cand.left);
        const defRange = binding?.defs?.[0]?.name?.range;
        if (
          binding &&
          (!defRange ||
            defRange[0] < bodyRange[0] ||
            defRange[1] > bodyRange[1])
        ) {
          carriedBindings.add(binding);
        }
      }
      return false;
    },
    (cand) => !isFunctionLike(cand)
  );
  for (const binding of carriedBindings) {
    if (referencesBinding(ioAwait, binding, sourceCode)) return true;
  }
  return false;
}

function checkAwaitInIoLoop(loopNode, context) {
  if (loopNode.type === "ForOfStatement" && loopNode.await) return;
  const sourceCode = context.sourceCode;
  if (isExemptSequentialLoop(loopNode, sourceCode)) return;
  const ioAwait = findDescendant(
    loopNode.body,
    (cand) => cand.type === "AwaitExpression" && isIoAwaitExpression(cand),
    (cand) => !isFunctionLike(cand)
  );
  if (!ioAwait) return;
  const txBinding = enclosingTransactionBinding(loopNode, sourceCode);
  if (txBinding && referencesBinding(ioAwait, txBinding, sourceCode)) return;
  if (hasLoopCarriedDependency(loopNode, ioAwait, sourceCode)) return;
  context.report({
    node: ioAwait,
    message:
      "Sequential `await` on I/O inside a loop creates an N+1 waterfall; batch the query/operation (SQL `ANY(...)`/bulk `VALUES`) or use bounded concurrency.",
  });
}

function recordSyncIoImport(node, syncIoImports, syncIoNamespaces) {
  const src = node.source?.value;
  if (typeof src !== "string" || !SYNC_IO_PACKAGE_RE.test(src)) return;
  for (const spec of node.specifiers ?? []) {
    if (
      spec.type === "ImportSpecifier" &&
      spec.imported?.name?.endsWith("Sync")
    ) {
      syncIoImports.add(spec.local.name);
    } else if (
      spec.type === "ImportNamespaceSpecifier" ||
      spec.type === "ImportDefaultSpecifier"
    ) {
      syncIoNamespaces.add(spec.local.name);
    }
  }
}

function checkRejectlessPromiseAll(node, sourceCode, context) {
  const callee = unwrapExpression(node.callee);
  if (
    callee?.type !== "MemberExpression" ||
    callee.computed ||
    callee.object?.type !== "Identifier" ||
    callee.object.name !== "Promise" ||
    callee.property?.name !== "all" ||
    node.arguments[0]?.type !== "ArrayExpression"
  ) {
    return;
  }
  for (const elem of node.arguments[0].elements) {
    if (isRejectlessPromiseExpr(elem, sourceCode)) {
      context.report({
        node: elem,
        message:
          "`Promise.all` contains a `new Promise` whose `reject` callback is never used; an error or teardown can deadlock the combinator forever.",
      });
    }
  }
}

function isBlockingSyncIoCall(node, syncIoImports, syncIoNamespaces) {
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "Identifier") return syncIoImports.has(callee.name);
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    syncIoNamespaces.has(callee.object.name) &&
    Boolean(callee.property?.name?.endsWith("Sync"))
  );
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow async I/O hazards: concurrent `Promise.all` or external I/O inside SQL transactions, N+1 `await` in I/O loops, blocking `*Sync` calls in async/hot event paths, unbounded promise-chain accumulation, and reject-less `new Promise` legs in `Promise.all`.",
    },
    schema: SCOPE_SCHEMA,
  },
  create(context) {
    const filename = ruleFilename(context);
    if (!isRuleFile(context) || isTestFile(filename)) return {};
    const sourceCode = context.sourceCode;
    const isScript = CLI_SCRIPT_RE.test(filename);
    const syncIoImports = new Set();
    const syncIoNamespaces = new Set();

    return {
      ImportDeclaration(node) {
        recordSyncIoImport(node, syncIoImports, syncIoNamespaces);
      },
      CallExpression(node) {
        checkTransactionCallback(node, context);
        checkRejectlessPromiseAll(node, sourceCode, context);
        if (
          !isScript &&
          isHotSyncContext(node) &&
          isBlockingSyncIoCall(node, syncIoImports, syncIoNamespaces)
        ) {
          context.report({
            node,
            message:
              "Blocking synchronous I/O call (`*Sync`) inside an async or high-frequency event path stalls the event loop; use the async API instead.",
          });
        }
      },
      AssignmentExpression(node) {
        if (node.operator !== "=") return;
        const isOuterTarget =
          node.left.type === "MemberExpression" ||
          (node.left.type === "Identifier" &&
            findVariable(sourceCode, node.left)?.scope !==
              sourceCode.getScope(node));
        if (
          isOuterTarget &&
          isPromiseChainTarget(node.left, node.right, sourceCode)
        ) {
          context.report({
            node,
            message:
              "Reassigning an outer promise chain (`queue = queue.then(...)`) retains settled chain links and can leak memory/failures; use an explicit bounded queue or reset on drain.",
          });
        }
      },
      ForStatement: (node) => checkAwaitInIoLoop(node, context),
      ForOfStatement: (node) => checkAwaitInIoLoop(node, context),
      WhileStatement: (node) => checkAwaitInIoLoop(node, context),
      DoWhileStatement: (node) => checkAwaitInIoLoop(node, context),
    };
  },
};
