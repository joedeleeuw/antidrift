import {
  alwaysThrows,
  blockAlwaysThrows,
  callsAddIssue,
  referencesBinding,
  statementCanExitNormally,
  statementExitsNormally,
} from "../shared/control-flow.js";
import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import {
  constInitializer,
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

const NON_NARROWING_HELPERS = new Set([
  "Boolean",
  "Number",
  "Object",
  "String",
]);
const COMPARISON_OPS = new Set([
  "===",
  "!==",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
]);
const NEGATED_EQUALITY_OPS = new Set(["!==", "!="]);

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

function collectErrorTracking(statements, bindingNames, ownerNode, sourceCode) {
  const allErrorNames = new Set(bindingNames);
  const derivedProps = new Set();
  for (const statement of statements) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      if (
        !declarator.init ||
        !referencesBinding(declarator.init, bindingNames, ownerNode, sourceCode)
      ) {
        continue;
      }
      const init = unwrapExpression(declarator.init);
      const isPlainAlias =
        init?.type === "Identifier" && bindingNames.has(init.name);
      for (const ident of patternIdentifiers(declarator.id)) {
        allErrorNames.add(ident.name);
        if (!isPlainAlias) derivedProps.add(ident.name);
      }
    }
  }
  return { allErrorNames, derivedProps };
}

function isSpecificInstanceofRight(rightNode) {
  const target = unwrapExpression(rightNode);
  if (target?.type === "Identifier") return target.name !== "Error";
  if (target?.type === "MemberExpression" && !target.computed) {
    return staticPropertyName(target) !== "Error";
  }
  return false;
}

function isStructuredErrorPropertyRead(node, tracking, sourceCode) {
  const target = unwrapExpression(node);
  if (!target) return false;
  if (target.type === "MemberExpression") {
    return referencesBinding(
      target.object,
      tracking.allErrorNames,
      null,
      sourceCode
    );
  }
  if (target.type === "CallExpression") {
    const callee = unwrapExpression(target.callee);
    if (
      callee?.type === "Identifier" &&
      NON_NARROWING_HELPERS.has(callee.name)
    ) {
      return false;
    }
    return target.arguments.some((argument) =>
      referencesBinding(argument, tracking.allErrorNames, null, sourceCode)
    );
  }
  return target.type === "Identifier" && tracking.derivedProps.has(target.name);
}

function isPredicateCallOnError(callNode, tracking, sourceCode) {
  const callee = unwrapExpression(callNode.callee);
  if (callee?.type === "Identifier" && NON_NARROWING_HELPERS.has(callee.name)) {
    return false;
  }
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "Array" &&
    staticPropertyName(callee) === "isArray"
  ) {
    return false;
  }
  return callNode.arguments.some((argument) =>
    referencesBinding(argument, tracking.allErrorNames, null, sourceCode)
  );
}

function isSpecificComparison(binaryNode, tracking, sourceCode) {
  if (!COMPARISON_OPS.has(binaryNode.operator)) return false;
  const left = unwrapExpression(binaryNode.left);
  const right = unwrapExpression(binaryNode.right);
  if (
    (left?.type === "UnaryExpression" && left.operator === "typeof") ||
    (right?.type === "UnaryExpression" && right.operator === "typeof")
  ) {
    return false;
  }
  return (
    isStructuredErrorPropertyRead(left, tracking, sourceCode) ||
    isStructuredErrorPropertyRead(right, tracking, sourceCode)
  );
}

function isAbortSignalCheck(node) {
  const target = unwrapExpression(node);
  if (target?.type !== "MemberExpression" || target.computed) return false;
  if (staticPropertyName(target) !== "aborted") return false;
  const receiver = unwrapExpression(target.object);
  const receiverName =
    receiver?.type === "Identifier"
      ? receiver.name
      : staticPropertyName(receiver);
  return /(?:signal|abort|controller|lifecycle)$/iu.test(receiverName);
}

function isSpecificErrorNarrowing(node, tracking, sourceCode, depth = 0) {
  if (depth > 4) return false;
  const target = unwrapExpression(node);
  if (!target) return false;
  if (isAbortSignalCheck(target)) return true;
  if (target.type === "LogicalExpression") {
    if (target.operator === "&&") {
      return (
        isSpecificErrorNarrowing(
          target.left,
          tracking,
          sourceCode,
          depth + 1
        ) ||
        isSpecificErrorNarrowing(target.right, tracking, sourceCode, depth + 1)
      );
    }
    if (target.operator === "||") {
      return (
        isSpecificErrorNarrowing(
          target.left,
          tracking,
          sourceCode,
          depth + 1
        ) &&
        isSpecificErrorNarrowing(target.right, tracking, sourceCode, depth + 1)
      );
    }
  }
  if (target.type === "BinaryExpression") {
    if (target.operator === "instanceof") {
      return (
        referencesBinding(
          target.left,
          tracking.allErrorNames,
          null,
          sourceCode
        ) && isSpecificInstanceofRight(target.right)
      );
    }
    return isSpecificComparison(target, tracking, sourceCode);
  }
  if (target.type === "CallExpression") {
    return isPredicateCallOnError(target, tracking, sourceCode);
  }
  if (target.type === "Identifier") {
    const init = constInitializer(sourceCode, target);
    return init
      ? isSpecificErrorNarrowing(init, tracking, sourceCode, depth + 1)
      : false;
  }
  return false;
}

function isNegatedSpecificNarrowing(node, tracking, sourceCode, depth = 0) {
  if (depth > 4) return false;
  const target = unwrapExpression(node);
  if (!target) return false;
  if (target.type === "UnaryExpression" && target.operator === "!") {
    return isSpecificErrorNarrowing(
      target.argument,
      tracking,
      sourceCode,
      depth + 1
    );
  }
  if (
    target.type === "BinaryExpression" &&
    NEGATED_EQUALITY_OPS.has(target.operator)
  ) {
    return isSpecificComparison(target, tracking, sourceCode);
  }
  if (target.type === "LogicalExpression") {
    if (target.operator === "&&") {
      return (
        isNegatedSpecificNarrowing(
          target.left,
          tracking,
          sourceCode,
          depth + 1
        ) &&
        isNegatedSpecificNarrowing(
          target.right,
          tracking,
          sourceCode,
          depth + 1
        )
      );
    }
    if (target.operator === "||") {
      return (
        isNegatedSpecificNarrowing(
          target.left,
          tracking,
          sourceCode,
          depth + 1
        ) ||
        isNegatedSpecificNarrowing(
          target.right,
          tracking,
          sourceCode,
          depth + 1
        )
      );
    }
  }
  if (target.type === "Identifier") {
    const init = constInitializer(sourceCode, target);
    return init
      ? isNegatedSpecificNarrowing(init, tracking, sourceCode, depth + 1)
      : false;
  }
  return false;
}

function tailSubstitutesReturn(statements) {
  return statements.some(
    (stmt) => stmt.type === "ReturnStatement" && stmt.argument !== null
  );
}

function statementsOfBranch(branch) {
  if (!branch) return [];
  return branch.type === "BlockStatement" ? branch.body : [branch];
}

function collectIfBranches(ifStatement) {
  const branches = [];
  let current = ifStatement;
  while (current?.type === "IfStatement") {
    branches.push({
      node: current,
      test: current.test,
      consequent: current.consequent,
    });
    current = current.alternate;
  }
  return { branches, finalAlternate: current };
}

function directStatementsExitNormally(statements) {
  return statements.some(
    (statement) =>
      statement.type !== "IfStatement" && statementCanExitNormally(statement)
  );
}

function inspectConsequentExit(branch, tracking, sourceCode, context) {
  const consequentStatements = statementsOfBranch(branch.consequent);
  if (
    !directStatementsExitNormally(consequentStatements) &&
    consequentStatements.some((stmt) => stmt.type === "IfStatement")
  ) {
    return inspectNarrowingStructure(
      consequentStatements,
      tracking,
      sourceCode,
      context
    );
  }
  if (
    referencesBinding(
      branch.consequent,
      tracking.allErrorNames,
      null,
      sourceCode
    )
  ) {
    return false;
  }
  context.report({ node: branch.node, messageId: "nonSpecificNarrowing" });
  return true;
}

function inspectIfChain(ifStatement, tracking, sourceCode, context) {
  const { branches, finalAlternate } = collectIfBranches(ifStatement);
  let narrowedByThrowGuard = false;
  for (const branch of branches) {
    if (alwaysThrows(branch.consequent)) {
      if (isNegatedSpecificNarrowing(branch.test, tracking, sourceCode)) {
        narrowedByThrowGuard = true;
      }
      continue;
    }
    if (
      isNegatedSpecificNarrowing(branch.test, tracking, sourceCode) &&
      statementExitsNormally(branch.consequent) &&
      referencesBinding(
        branch.consequent,
        tracking.allErrorNames,
        null,
        sourceCode
      )
    ) {
      narrowedByThrowGuard = true;
      continue;
    }
    if (
      !narrowedByThrowGuard &&
      statementCanExitNormally(branch.consequent) &&
      !isSpecificErrorNarrowing(branch.test, tracking, sourceCode) &&
      inspectConsequentExit(branch, tracking, sourceCode, context)
    ) {
      return { reported: true, narrowedByThrowGuard };
    }
  }
  if (finalAlternate && !alwaysThrows(finalAlternate)) {
    const alternateStatements = statementsOfBranch(finalAlternate);
    if (
      !narrowedByThrowGuard &&
      tailSubstitutesReturn(alternateStatements) &&
      !referencesBinding(
        alternateStatements,
        tracking.allErrorNames,
        null,
        sourceCode
      )
    ) {
      context.report({
        node: alternateStatements[0],
        messageId: "fallthroughSubstitute",
      });
      return { reported: true, narrowedByThrowGuard };
    }
  }
  return { reported: false, narrowedByThrowGuard };
}

function inspectNarrowingStructure(statements, tracking, sourceCode, context) {
  let sawIfGuard = false;
  let lastIfIndex = -1;
  let narrowedByThrowGuard = false;

  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];
    if (statement.type !== "IfStatement") continue;
    sawIfGuard = true;
    lastIfIndex = index;
    const outcome = inspectIfChain(statement, tracking, sourceCode, context);
    if (outcome.reported) return true;
    if (outcome.narrowedByThrowGuard) narrowedByThrowGuard = true;
  }

  if (
    sawIfGuard &&
    !narrowedByThrowGuard &&
    lastIfIndex < statements.length - 1
  ) {
    const tail = statements.slice(lastIfIndex + 1);
    if (
      tailSubstitutesReturn(tail) &&
      !blockAlwaysThrows(tail) &&
      !referencesBinding(tail, tracking.allErrorNames, null, sourceCode)
    ) {
      context.report({ node: tail[0], messageId: "fallthroughSubstitute" });
      return true;
    }
  }
  return false;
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

  const tracking = collectErrorTracking(
    statements,
    bindingNames,
    node,
    sourceCode
  );
  if (inspectNarrowingStructure(statements, tracking, sourceCode, context)) {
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
      nonSpecificNarrowing:
        "Catch block returns on a broad or unrelated condition instead of narrowing to a specific error class or structured error code.",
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
