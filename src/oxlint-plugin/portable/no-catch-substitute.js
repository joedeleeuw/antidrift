import {
  alwaysThrows,
  blockAlwaysThrows,
  callsAddIssue,
  referencesBinding,
  statementExitsNormally,
} from "../shared/control-flow.js";
import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import {
  isFunctionLike,
  isNullishNode,
  isTestFile,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";
import { patternIdentifiers } from "./static-resolution.js";

const LOOP_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

const ITERATION_CALLBACK_METHODS = new Set([
  "addEventListener",
  "addListener",
  "filter",
  "flatMap",
  "forEach",
  "map",
  "on",
]);

const LOGGER_METHODS = new Set([
  "debug",
  "error",
  "fatal",
  "info",
  "log",
  "trace",
  "warn",
]);

const LOGGER_RECEIVER_RE = /^(?:console|log|logger)$|(?:Log|Logger)$/u;
const LOGGER_FN_RE = /^(?:log|warn|debug|trace)[A-Z]/u;

const DISPOSAL_PREFIX_RE =
  /^(?:abort|cancel|clear|close|destroy|dispose|end|kill|release|rm|rmdir|stop|terminate|unlisten|unlink|unsubscribe)(?:$|[A-Z_])/u;

function isInsideFinally(node) {
  for (let current = node; current?.parent; current = current.parent) {
    if (
      current.parent.type === "TryStatement" &&
      current.parent.finalizer === current
    ) {
      return true;
    }
    if (isFunctionLike(current.parent)) return false;
  }
  return false;
}

function isInsideLoopOrIterationCallback(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (LOOP_TYPES.has(current.type)) return true;
    if (!isFunctionLike(current)) continue;
    const callParent = current.parent;
    if (
      callParent?.type === "CallExpression" &&
      callParent.arguments.includes(current)
    ) {
      const method = staticPropertyName(unwrapExpression(callParent.callee));
      return ITERATION_CALLBACK_METHODS.has(method);
    }
    return false;
  }
  return false;
}

function isLoggerCall(expression) {
  let target = unwrapExpression(expression);
  if (target?.type === "AwaitExpression") {
    target = unwrapExpression(target.argument);
  }
  if (target?.type !== "CallExpression") return false;
  const callee = unwrapExpression(target.callee);
  if (callee?.type === "Identifier") return LOGGER_FN_RE.test(callee.name);
  if (callee?.type !== "MemberExpression" || callee.computed) return false;
  const method = staticPropertyName(callee);
  if (!LOGGER_METHODS.has(method)) return false;
  const receiver = unwrapExpression(callee.object);
  const receiverName =
    receiver?.type === "Identifier"
      ? receiver.name
      : staticPropertyName(receiver);
  return LOGGER_RECEIVER_RE.test(receiverName);
}

function isLogAndContinueOnly(statements) {
  if (statements.length === 0) return false;
  let sawLogOrContinue = false;
  for (const statement of statements) {
    if (statement.type === "EmptyStatement") continue;
    if (statement.type === "ContinueStatement") {
      sawLogOrContinue = true;
      continue;
    }
    if (statement.type === "ReturnStatement" && statement.argument === null) {
      continue;
    }
    if (
      statement.type === "ExpressionStatement" &&
      isLoggerCall(statement.expression)
    ) {
      sawLogOrContinue = true;
      continue;
    }
    if (statement.type === "VariableDeclaration") continue;
    return false;
  }
  return sawLogOrContinue;
}

function isPureLogThenReturnConstant(
  statements,
  bindingNames,
  ownerNode,
  sourceCode
) {
  const last = statements.at(-1);
  if (last?.type !== "ReturnStatement" || last.argument === null) return false;
  const prefix = statements.slice(0, -1);
  if (
    prefix.length === 0 ||
    !prefix.every(
      (stmt) =>
        stmt.type === "EmptyStatement" ||
        (stmt.type === "ExpressionStatement" && isLoggerCall(stmt.expression))
    )
  ) {
    return false;
  }
  return !referencesBinding(last.argument, bindingNames, ownerNode, sourceCode);
}

function derivedErrorNames(statements, bindingNames, ownerNode, sourceCode) {
  const derived = new Set(bindingNames);
  for (const statement of statements) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      if (
        declarator.init &&
        referencesBinding(declarator.init, bindingNames, ownerNode, sourceCode)
      ) {
        for (const ident of patternIdentifiers(declarator.id)) {
          derived.add(ident.name);
        }
      }
    }
  }
  return derived;
}

function isNegatedGuard(testNode) {
  const unwrapped = unwrapExpression(testNode);
  if (!unwrapped) return false;
  if (unwrapped.type === "UnaryExpression" && unwrapped.operator === "!") {
    return true;
  }
  return (
    unwrapped.type === "BinaryExpression" &&
    (unwrapped.operator === "!==" || unwrapped.operator === "!=")
  );
}

function tailSubstitutesReturn(statements) {
  return statements.some(
    (stmt) => stmt.type === "ReturnStatement" && stmt.argument !== null
  );
}

function extractNarrowedFallthrough(statements, allErrorNames, sourceCode) {
  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];
    if (statement.type !== "IfStatement") continue;
    if (!referencesBinding(statement.test, allErrorNames, null, sourceCode)) {
      continue;
    }
    if (alwaysThrows(statement.consequent)) return null;
    if (
      isNegatedGuard(statement.test) &&
      statementExitsNormally(statement.consequent) &&
      referencesBinding(statement.consequent, allErrorNames, null, sourceCode)
    ) {
      return null;
    }
    if (statement.alternate) {
      if (alwaysThrows(statement.alternate)) return null;
      return statement.alternate.type === "BlockStatement"
        ? statement.alternate.body
        : [statement.alternate];
    }
    if (
      statementExitsNormally(statement.consequent) &&
      index < statements.length - 1
    ) {
      const tail = statements.slice(index + 1);
      if (!tail.some((entry) => entry.type === "IfStatement")) return tail;
    }
  }
  return null;
}

function isVoidOrUndefinedHandler(handler) {
  const body = handler.body;
  if (body?.type !== "BlockStatement") {
    const unwrapped = unwrapExpression(body);
    return (
      (unwrapped?.type === "Identifier" && unwrapped.name === "undefined") ||
      (unwrapped?.type === "UnaryExpression" && unwrapped.operator === "void")
    );
  }
  if (body.body.length === 0) return true;
  return (
    body.body.length === 1 &&
    body.body[0].type === "ReturnStatement" &&
    (body.body[0].argument === null ||
      (isNullishNode(body.body[0].argument) &&
        unwrapExpression(body.body[0].argument)?.type === "Identifier"))
  );
}

function isDiscardedExpression(callNode) {
  let current = callNode;
  while (
    current.parent?.type === "AwaitExpression" ||
    current.parent?.type === "ChainExpression" ||
    (current.parent?.type === "UnaryExpression" &&
      current.parent.operator === "void")
  ) {
    current = current.parent;
  }
  if (current.parent?.type === "ExpressionStatement") return true;
  return (
    current.parent?.type === "ArrowFunctionExpression" &&
    current.parent.body === current &&
    current.type === "UnaryExpression" &&
    current.operator === "void"
  );
}

function isDisposalCall(receiver) {
  if (receiver?.type !== "CallExpression") return false;
  const callee = unwrapExpression(receiver.callee);
  const name =
    callee?.type === "Identifier" ? callee.name : staticPropertyName(callee);
  return DISPOSAL_PREFIX_RE.test(name);
}

function inspectCatchClause(node, context) {
  if (isInsideFinally(node)) return;
  const sourceCode = context.sourceCode;
  const statements = node.body?.body ?? [];
  if (blockAlwaysThrows(statements) || callsAddIssue(statements)) return;

  const bindingNames = new Set(
    Array.from(patternIdentifiers(node.param), (ident) => ident.name)
  );
  const readsBinding =
    bindingNames.size > 0 &&
    referencesBinding(node.body, bindingNames, node, sourceCode);

  if (!readsBinding) {
    const messageId =
      isInsideLoopOrIterationCallback(node) && isLogAndContinueOnly(statements)
        ? "loopLogContinue"
        : "unreadCatchSubstitute";
    context.report({ node, messageId });
    return;
  }

  if (
    isInsideLoopOrIterationCallback(node) &&
    isLogAndContinueOnly(statements)
  ) {
    context.report({ node, messageId: "loopLogContinue" });
    return;
  }

  const allErrorNames = derivedErrorNames(
    statements,
    bindingNames,
    node,
    sourceCode
  );
  const fallthrough = extractNarrowedFallthrough(
    statements,
    allErrorNames,
    sourceCode
  );
  if (
    fallthrough &&
    tailSubstitutesReturn(fallthrough) &&
    !blockAlwaysThrows(fallthrough) &&
    !referencesBinding(fallthrough, allErrorNames, null, sourceCode)
  ) {
    context.report({
      node: fallthrough[0],
      messageId: "fallthroughSubstitute",
    });
    return;
  }

  if (isPureLogThenReturnConstant(statements, bindingNames, node, sourceCode)) {
    context.report({
      node: statements.at(-1),
      messageId: "fallthroughSubstitute",
    });
  }
}

function inspectPromiseCatchCall(node, context) {
  const callee = unwrapExpression(node.callee);
  if (
    callee?.type !== "MemberExpression" ||
    callee.computed ||
    staticPropertyName(callee) !== "catch" ||
    node.arguments.length === 0 ||
    isInsideFinally(node)
  ) {
    return;
  }
  const handler = unwrapExpression(node.arguments[0]);
  if (!isFunctionLike(handler)) return;
  if (handler.body?.type === "BlockStatement" && alwaysThrows(handler.body)) {
    return;
  }
  const bindingNames = new Set(
    Array.from(patternIdentifiers(handler.params[0]), (ident) => ident.name)
  );
  const readsBinding =
    bindingNames.size > 0 &&
    referencesBinding(handler.body, bindingNames, handler, context.sourceCode);
  if (readsBinding) return;

  const receiver = unwrapExpression(callee.object);
  if (isVoidOrUndefinedHandler(handler)) {
    if (receiver?.type !== "CallExpression") return;
    if (isDiscardedExpression(node) && isDisposalCall(receiver)) return;
  }
  context.report({ node, messageId: "promiseCatchSubstitute" });
}

const noCatchSubstituteRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow catch clauses and Promise `.catch` handlers that drop the error or substitute a constant/status value instead of rethrowing unrecognized failures.",
    },
    schema: [
      {
        type: "object",
        properties: scopeProperties,
        additionalProperties: false,
      },
    ],
    messages: {
      unreadCatchSubstitute:
        "Catch block ignores the caught error and does not rethrow on every path; narrow for a specific expected failure and rethrow the rest.",
      fallthroughSubstitute:
        "Catch block fallthrough substitutes a fixed value or status for unrecognized errors instead of rethrowing.",
      loopLogContinue:
        "Catch block inside a loop or stream callback only logs and drops the failure; propagate the error or handle a specific expected failure.",
      promiseCatchSubstitute:
        "Promise `.catch` handler ignores the rejection and substitutes a value; handle a specific expected error and rethrow the rest.",
    },
  },
  create(context) {
    if (!isRuleFile(context) || isTestFile(ruleFilename(context))) return {};
    return {
      CatchClause(node) {
        inspectCatchClause(node, context);
      },
      CallExpression(node) {
        inspectPromiseCatchCall(node, context);
      },
    };
  },
};

export default noCatchSubstituteRule;
