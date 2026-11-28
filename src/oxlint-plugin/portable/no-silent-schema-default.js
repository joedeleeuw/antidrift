import { isAbsolute, matchesGlob, relative, resolve } from "node:path";

import {
  alwaysThrows,
  callsAddIssue,
  referencesBinding,
} from "../shared/control-flow.js";
import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import { hasRuntimeSchemaProvenance } from "../shared/runtime-schema-libraries.js";
import {
  constInitializer,
  findVariable,
  isFunctionLike,
  isNullishNode,
  isTestFile,
  staticPropertyKey,
  staticPropertyName,
  unwrapAwaitedExpression,
  unwrapExpression,
} from "../shared/scope.js";

const SAFE_PARSE_METHODS = new Set(["safeParse", "safeParseAsync"]);

const NON_FUNCTION_NODE_TYPES = new Set([
  "ArrayExpression",
  "BinaryExpression",
  "ConditionalExpression",
  "Literal",
  "LogicalExpression",
  "NewExpression",
  "ObjectExpression",
  "TemplateLiteral",
  "UnaryExpression",
]);

const FAILURE_CONSTRUCTOR_RE =
  /(?:problem|error|fail|failure|invalid|reject|badRequest|unauth|forbidden|denied)/iu;

const FAILURE_KIND_LITERALS = new Set([
  "denied",
  "error",
  "fail",
  "failed",
  "failure",
  "forbidden",
  "invalid",
  "rejected",
  "unauthorized",
  "unauthenticated",
]);

function isSafeParseCall(node) {
  const unwrapped = unwrapAwaitedExpression(node);
  if (unwrapped?.type !== "CallExpression") return false;
  const callee = unwrapExpression(unwrapped.callee);
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    SAFE_PARSE_METHODS.has(staticPropertyName(callee))
  );
}

function safeParseBinding(identifier, sourceCode) {
  const definition = findVariable(sourceCode, identifier)?.defs?.[0];
  if (
    definition?.type !== "Variable" ||
    definition.node?.type !== "VariableDeclarator" ||
    !isSafeParseCall(definition.node.init)
  ) {
    return null;
  }
  const declarator = definition.node;
  if (declarator.id?.type === "Identifier") {
    return {
      kind: "object",
      bindingName: declarator.id.name,
      errorName: null,
      ownerNode: declarator,
    };
  }
  if (declarator.id?.type === "ObjectPattern") {
    let successName = null;
    let errorName = null;
    for (const property of declarator.id.properties) {
      const key = staticPropertyKey(property);
      const localName =
        property.type === "Property" && property.value?.type === "Identifier"
          ? property.value.name
          : null;
      if (key === "success") successName = localName;
      if (key === "error") errorName = localName;
    }
    if (successName === identifier.name) {
      return {
        kind: "destructured-success",
        bindingName: null,
        errorName,
        ownerNode: declarator,
      };
    }
  }
  return null;
}

function extractSuccessMember(node, sourceCode) {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (unwrapped.type === "Identifier") {
    const binding = safeParseBinding(unwrapped, sourceCode);
    return binding?.kind === "destructured-success"
      ? { ...binding, inverted: false }
      : null;
  }
  if (
    unwrapped.type !== "MemberExpression" ||
    unwrapped.computed ||
    staticPropertyName(unwrapped) !== "success"
  ) {
    return null;
  }
  const receiver = unwrapExpression(unwrapped.object);
  if (isSafeParseCall(receiver)) {
    return {
      kind: "inline",
      bindingName: null,
      errorName: null,
      ownerNode: null,
      inverted: false,
    };
  }
  if (receiver?.type === "Identifier") {
    const binding = safeParseBinding(receiver, sourceCode);
    return binding?.kind === "object" ? { ...binding, inverted: false } : null;
  }
  return null;
}

function extractSafeParseTest(testNode, sourceCode) {
  const unwrapped = unwrapExpression(testNode);
  if (!unwrapped) return null;
  if (unwrapped.type === "UnaryExpression" && unwrapped.operator === "!") {
    const inner = extractSafeParseTest(unwrapped.argument, sourceCode);
    return inner ? { ...inner, inverted: !inner.inverted } : null;
  }
  if (
    unwrapped.type === "BinaryExpression" &&
    (unwrapped.operator === "===" ||
      unwrapped.operator === "!==" ||
      unwrapped.operator === "==" ||
      unwrapped.operator === "!=")
  ) {
    const leftMatch = extractSuccessMember(unwrapped.left, sourceCode);
    const rightMatch = extractSuccessMember(unwrapped.right, sourceCode);
    const matched = leftMatch ?? rightMatch;
    const other = unwrapExpression(
      leftMatch ? unwrapped.right : unwrapped.left
    );
    if (
      matched &&
      other?.type === "Literal" &&
      typeof other.value === "boolean"
    ) {
      const expectsTrue =
        unwrapped.operator === "===" || unwrapped.operator === "=="
          ? other.value
          : !other.value;
      return { ...matched, inverted: !expectsTrue };
    }
  }
  if (unwrapped.type === "LogicalExpression" && unwrapped.operator === "&&") {
    const left = extractSafeParseTest(unwrapped.left, sourceCode);
    if (left && !left.inverted) return left;
    const right = extractSafeParseTest(unwrapped.right, sourceCode);
    if (right && !right.inverted) return right;
  }
  return extractSuccessMember(unwrapped, sourceCode);
}

function branchReadsParseError(branchNode, testMatch, sourceCode) {
  if (!branchNode) return false;
  if (testMatch.errorName) {
    return referencesBinding(
      branchNode,
      new Set([testMatch.errorName]),
      testMatch.ownerNode,
      sourceCode
    );
  }
  if (!testMatch.bindingName) return false;
  const text = sourceCode.getText(branchNode);
  return (
    text.includes(`${testMatch.bindingName}.error`) ||
    text.includes(`${testMatch.bindingName}?.error`)
  );
}

function isHttpErrorStatusArgument(argNode) {
  const unwrapped = unwrapExpression(argNode);
  if (
    unwrapped?.type === "Literal" &&
    typeof unwrapped.value === "number" &&
    unwrapped.value >= 400 &&
    unwrapped.value < 600
  ) {
    return true;
  }
  if (unwrapped?.type !== "ObjectExpression") return false;
  return unwrapped.properties.some((prop) => {
    if (staticPropertyKey(prop) !== "status") return false;
    const statusNode = unwrapExpression(prop.value);
    return (
      statusNode?.type === "Literal" &&
      typeof statusNode.value === "number" &&
      statusNode.value >= 400 &&
      statusNode.value < 600
    );
  });
}

function isExplicitFailureExpression(expression) {
  const unwrapped = unwrapExpression(expression);
  if (!unwrapped) return false;
  if (unwrapped.type === "JSXElement" || unwrapped.type === "JSXFragment") {
    return true;
  }
  if (unwrapped.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped.callee);
    const calleeText =
      callee?.type === "Identifier" ? callee.name : staticPropertyName(callee);
    if (FAILURE_CONSTRUCTOR_RE.test(calleeText)) return true;
    return unwrapped.arguments.some(isHttpErrorStatusArgument);
  }
  if (unwrapped.type === "ObjectExpression") {
    return unwrapped.properties.some((prop) => {
      const key = staticPropertyKey(prop);
      const propExpr = unwrapExpression(prop.value);
      if (
        (key === "ok" || key === "success") &&
        propExpr?.type === "Literal" &&
        propExpr.value === false
      ) {
        return true;
      }
      if (key === "error" || key === "failure") return true;
      return (
        (key === "kind" || key === "status") &&
        propExpr?.type === "Literal" &&
        typeof propExpr.value === "string" &&
        FAILURE_KIND_LITERALS.has(propExpr.value)
      );
    });
  }
  return false;
}

function isInsideThrowOrErrorConstruction(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "ThrowStatement") return true;
    if (
      current.type === "NewExpression" &&
      current.callee?.type === "Identifier" &&
      current.callee.name.endsWith("Error")
    ) {
      return true;
    }
    if (isFunctionLike(current)) return false;
  }
  return false;
}

function branchReturnsFallback(statement) {
  if (!statement) return false;
  if (statement.type === "ReturnStatement") {
    return (
      statement.argument !== null &&
      !isExplicitFailureExpression(statement.argument)
    );
  }
  if (statement.type === "BlockStatement") {
    return statement.body.some(branchReturnsFallback);
  }
  if (statement.type === "IfStatement") {
    return (
      branchReturnsFallback(statement.consequent) ||
      branchReturnsFallback(statement.alternate)
    );
  }
  return false;
}

function isNonFunctionCatchArgument(argNode, receiverNode, sourceCode) {
  const unwrapped = unwrapExpression(argNode);
  if (!unwrapped || isFunctionLike(unwrapped)) return false;
  if (NON_FUNCTION_NODE_TYPES.has(unwrapped.type) || isNullishNode(unwrapped)) {
    return true;
  }
  if (!hasRuntimeSchemaProvenance(receiverNode, sourceCode)) return false;
  if (unwrapped.type === "Identifier") {
    const definition = findVariable(sourceCode, unwrapped)?.defs?.[0];
    if (
      definition?.type === "FunctionName" ||
      definition?.type === "Parameter"
    ) {
      return false;
    }
    const init = constInitializer(sourceCode, unwrapped);
    return init ? !isFunctionLike(unwrapExpression(init)) : false;
  }
  return false;
}

function matchesAnyGlob(context, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const filename = ruleFilename(context);
  const cwd = context.cwd ?? process.cwd();
  const absolutePath = isAbsolute(filename)
    ? filename
    : resolve(cwd, filename).replaceAll("\\", "/");
  const local = relative(cwd, absolutePath).replaceAll("\\", "/");
  return patterns.some(
    (pattern) =>
      typeof pattern === "string" &&
      (matchesGlob(local, pattern) || matchesGlob(absolutePath, pattern))
  );
}

function checkDirectSafeParseProperty(node, context) {
  if (
    !node.computed &&
    staticPropertyName(node) === "data" &&
    isSafeParseCall(node.object)
  ) {
    context.report({ node, messageId: "directSafeParseData" });
  }
}

function checkSafeParseDestructure(node, context) {
  if (node.id?.type !== "ObjectPattern" || !isSafeParseCall(node.init)) return;
  const keys = new Set(
    node.id.properties.map(staticPropertyKey).filter((key) => key !== null)
  );
  if (keys.has("data") && !keys.has("success") && !keys.has("error")) {
    context.report({ node, messageId: "directSafeParseData" });
  }
}

function checkSafeParseConditional(node, context) {
  if (isInsideThrowOrErrorConstruction(node)) return;
  const sourceCode = context.sourceCode;
  const testMatch = extractSafeParseTest(node.test, sourceCode);
  if (!testMatch) return;
  const failureBranch = testMatch.inverted ? node.consequent : node.alternate;
  if (
    branchReadsParseError(failureBranch, testMatch, sourceCode) ||
    isExplicitFailureExpression(failureBranch)
  ) {
    return;
  }
  context.report({ node, messageId: "safeParseConditionalFallback" });
}

function checkSafeParseIf(node, context) {
  const sourceCode = context.sourceCode;
  const testMatch = extractSafeParseTest(node.test, sourceCode);
  if (!testMatch) return;
  const failureBranch = testMatch.inverted ? node.consequent : node.alternate;
  if (
    !failureBranch ||
    alwaysThrows(failureBranch) ||
    callsAddIssue(failureBranch)
  ) {
    return;
  }
  if (!branchReturnsFallback(failureBranch)) return;
  if (branchReadsParseError(failureBranch, testMatch, sourceCode)) return;
  context.report({
    node: failureBranch,
    messageId: "safeParseConditionalFallback",
  });
}

function checkSchemaMethodCall(node, disallowDefault, context) {
  const callee = unwrapExpression(node.callee);
  if (callee?.type !== "MemberExpression" || callee.computed) return;
  const method = staticPropertyName(callee);
  if (
    method === "catch" &&
    node.arguments.length >= 1 &&
    isNonFunctionCatchArgument(
      node.arguments[0],
      callee.object,
      context.sourceCode
    )
  ) {
    context.report({ node, messageId: "schemaCatchDefault" });
    return;
  }
  if (
    disallowDefault &&
    method === "default" &&
    node.arguments.length >= 1 &&
    hasRuntimeSchemaProvenance(callee.object, context.sourceCode)
  ) {
    context.report({ node, messageId: "schemaDefault" });
  }
}

const noSilentSchemaDefaultRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow silently turning schema validation failures into fallback values via unchecked `.safeParse().data`, non-throwing `.success` fallbacks, schema `.catch(<value>)`, or opt-in `.default(...)` on contract schemas.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ...scopeProperties,
          disallowDefaultInFiles: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      directSafeParseData:
        "Reading `.data` directly from `safeParse` discards validation failures as `undefined`; use `.parse(...)` or inspect `.success` and throw or report `.error`.",
      safeParseConditionalFallback:
        "Branching on `safeParse().success` substitutes a fallback value on failure instead of throwing or reporting `.error`.",
      schemaCatchDefault:
        "Schema `.catch(<value>)` silently substitutes a fallback on invalid input; remove `.catch(...)` and reject invalid input at the boundary.",
      schemaDefault:
        "Contract schema field uses `.default(...)`, which fabricates missing required fields instead of rejecting incomplete payloads.",
    },
  },
  create(context) {
    if (!isRuleFile(context) || isTestFile(ruleFilename(context))) return {};
    const options = context.options[0] ?? {};
    const disallowDefault = matchesAnyGlob(
      context,
      options.disallowDefaultInFiles
    );
    return {
      MemberExpression(node) {
        checkDirectSafeParseProperty(node, context);
      },
      VariableDeclarator(node) {
        checkSafeParseDestructure(node, context);
      },
      ConditionalExpression(node) {
        checkSafeParseConditional(node, context);
      },
      IfStatement(node) {
        checkSafeParseIf(node, context);
      },
      CallExpression(node) {
        checkSchemaMethodCall(node, disallowDefault, context);
      },
    };
  },
};

export default noSilentSchemaDefaultRule;
