import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import {
  bindingTypeAnnotation,
  constInitializer,
  findVariable,
  isFunctionLike,
  isTestFile,
  staticPropertyKey,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";

const TEXT_MATCH_METHODS = new Set([
  "endsWith",
  "includes",
  "match",
  "startsWith",
]);

const STRING_NORMALIZER_METHODS = new Set([
  "normalize",
  "replace",
  "replaceAll",
  "slice",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
  "trimEnd",
  "trimStart",
]);

const ERROR_TEXT_HELPERS =
  /^(?:errorText|errorMessage|formatError|getErrorMessage|extractErrorMessage|describeError|stringifyError)$/u;

const ERROR_IDENT_RE =
  /^(?:err|error|cause|ex|exception|caught|failure)$|(?:Error|Cause|Exception)$/u;

const STDERR_IDENT_RE = /^stderr(?:Text|Output|String|Lines?)?$/iu;
const REGEX_NAME_RE = /(?:re|regex|regexp|pattern|matcher)$/iu;
const ASSERTION_RECEIVERS = new Set(["assert", "expect"]);
const MAX_TRACE_DEPTH = 6;

function isPromiseCatchCallback(node) {
  const call = node?.parent;
  return (
    isFunctionLike(node) &&
    call?.type === "CallExpression" &&
    call.arguments[0] === node &&
    staticPropertyName(unwrapExpression(call.callee)) === "catch"
  );
}

function annotationMentionsError(annotation) {
  if (!annotation) return false;
  if (
    annotation.type === "TSTypeReference" &&
    annotation.typeName?.type === "Identifier"
  ) {
    return annotation.typeName.name.endsWith("Error");
  }
  if (annotation.type === "TSUnionType") {
    return annotation.types.some(annotationMentionsError);
  }
  return false;
}

function isErrorObjectExpression(expression, sourceCode) {
  const target = unwrapExpression(expression);
  if (!target) return false;
  if (target.type === "Identifier") {
    if (ERROR_IDENT_RE.test(target.name)) return true;
    const definition = findVariable(sourceCode, target)?.defs?.[0];
    if (definition?.type === "CatchClause") return true;
    if (
      definition?.type === "Parameter" &&
      isPromiseCatchCallback(definition.node) &&
      definition.node.params[0] === definition.name
    ) {
      return true;
    }
    return annotationMentionsError(bindingTypeAnnotation(definition));
  }
  if (target.type === "MemberExpression" && !target.computed) {
    return ERROR_IDENT_RE.test(staticPropertyName(target));
  }
  return false;
}

function isDestructuredErrorProperty(identifier, sourceCode) {
  const definition = findVariable(sourceCode, identifier)?.defs?.[0];
  if (
    definition?.type !== "Variable" ||
    definition.node?.type !== "VariableDeclarator" ||
    definition.node.id?.type !== "ObjectPattern"
  ) {
    return null;
  }
  for (const property of definition.node.id.properties) {
    if (
      property.type !== "Property" ||
      property.value?.type !== "Identifier" ||
      property.value.name !== identifier.name
    ) {
      continue;
    }
    const key = staticPropertyKey(property);
    if (key === "stderr") return "stderr";
    if (
      key === "message" &&
      isErrorObjectExpression(definition.node.init, sourceCode)
    ) {
      return "error.message";
    }
  }
  return null;
}

function classifyCallTextSource(node, sourceCode, seen, depth) {
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "Identifier" && node.arguments.length >= 1) {
    if (callee.name === "String" || ERROR_TEXT_HELPERS.test(callee.name)) {
      if (isErrorObjectExpression(node.arguments[0], sourceCode)) {
        return "error.message";
      }
      return classifyErrorOrStderrText(
        node.arguments[0],
        sourceCode,
        seen,
        depth + 1
      );
    }
    return null;
  }
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    STRING_NORMALIZER_METHODS.has(staticPropertyName(callee))
  ) {
    return classifyErrorOrStderrText(
      callee.object,
      sourceCode,
      seen,
      depth + 1
    );
  }
  return null;
}

function classifyCompositeTextSource(target, sourceCode, seen, depth) {
  if (target.type === "ConditionalExpression") {
    return (
      classifyErrorOrStderrText(
        target.consequent,
        sourceCode,
        seen,
        depth + 1
      ) ??
      classifyErrorOrStderrText(target.alternate, sourceCode, seen, depth + 1)
    );
  }
  if (
    (target.type === "LogicalExpression" &&
      (target.operator === "??" ||
        target.operator === "||" ||
        target.operator === "&&")) ||
    (target.type === "BinaryExpression" && target.operator === "+")
  ) {
    return (
      classifyErrorOrStderrText(target.left, sourceCode, seen, depth + 1) ??
      classifyErrorOrStderrText(target.right, sourceCode, seen, depth + 1)
    );
  }
  if (target.type === "TemplateLiteral") {
    for (const part of target.expressions) {
      const matched = classifyErrorOrStderrText(
        part,
        sourceCode,
        seen,
        depth + 1
      );
      if (matched) return matched;
    }
  }
  return null;
}

function classifyErrorOrStderrText(
  expression,
  sourceCode,
  seen = new Set(),
  depth = 0
) {
  if (depth > MAX_TRACE_DEPTH) return null;
  const target = unwrapExpression(expression);
  if (!target || seen.has(target)) return null;
  seen.add(target);

  if (target.type === "MemberExpression" && !target.computed) {
    const prop = staticPropertyName(target);
    if (prop === "stderr") return "stderr";
    return prop === "message" &&
      isErrorObjectExpression(target.object, sourceCode)
      ? "error.message"
      : null;
  }
  if (target.type === "Identifier") {
    if (STDERR_IDENT_RE.test(target.name)) return "stderr";
    const destructured = isDestructuredErrorProperty(target, sourceCode);
    if (destructured) return destructured;
    const init = constInitializer(sourceCode, target);
    return init
      ? classifyErrorOrStderrText(init, sourceCode, seen, depth + 1)
      : null;
  }
  if (target.type === "CallExpression") {
    return classifyCallTextSource(target, sourceCode, seen, depth);
  }
  return classifyCompositeTextSource(target, sourceCode, seen, depth);
}

function isRegexArrayCallbackParam(definition, sourceCode, depth) {
  if (
    definition?.type !== "Parameter" ||
    !isFunctionLike(definition.node) ||
    definition.node.parent?.type !== "CallExpression"
  ) {
    return false;
  }
  const arrayReceiver = unwrapExpression(definition.node.parent.callee?.object);
  const resolvedArray =
    arrayReceiver?.type === "Identifier"
      ? unwrapExpression(constInitializer(sourceCode, arrayReceiver))
      : arrayReceiver;
  return (
    resolvedArray?.type === "ArrayExpression" &&
    resolvedArray.elements.some((entry) =>
      isRegexNode(entry, sourceCode, depth + 1)
    )
  );
}

function isRegexNode(expression, sourceCode, depth = 0) {
  if (depth > 3) return false;
  const target = unwrapExpression(expression);
  if (!target) return false;
  if (target.type === "Literal" && Boolean(target.regex)) return true;
  if (
    target.type === "NewExpression" &&
    target.callee?.type === "Identifier" &&
    target.callee.name === "RegExp"
  ) {
    return true;
  }
  if (target.type === "MemberExpression" && !target.computed) {
    return REGEX_NAME_RE.test(staticPropertyName(target));
  }
  if (target.type !== "Identifier") return false;
  if (REGEX_NAME_RE.test(target.name)) return true;
  const init = constInitializer(sourceCode, target);
  if (init) return isRegexNode(init, sourceCode, depth + 1);
  return isRegexArrayCallbackParam(
    findVariable(sourceCode, target)?.defs?.[0],
    sourceCode,
    depth
  );
}

function isInsideAssertionCall(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunctionLike(current)) return false;
    if (current.type !== "CallExpression") continue;
    const callee = unwrapExpression(current.callee);
    if (callee?.type === "Identifier" && ASSERTION_RECEIVERS.has(callee.name)) {
      return true;
    }
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.object?.type === "Identifier" &&
      ASSERTION_RECEIVERS.has(callee.object.name)
    ) {
      return true;
    }
  }
  return false;
}

function isDecisionCall(node) {
  let current = node;
  while (current?.parent) {
    const parent = current.parent;
    if (
      parent.type === "ParenthesizedExpression" ||
      parent.type === "ChainExpression" ||
      (parent.type === "UnaryExpression" && parent.operator === "!") ||
      (parent.type === "LogicalExpression" &&
        (parent.operator === "&&" || parent.operator === "||")) ||
      (parent.type === "BinaryExpression" &&
        (parent.operator === "===" ||
          parent.operator === "!==" ||
          parent.operator === "==" ||
          parent.operator === "!="))
    ) {
      current = parent;
      continue;
    }
    if (
      (parent.type === "IfStatement" ||
        parent.type === "ConditionalExpression" ||
        parent.type === "WhileStatement" ||
        parent.type === "DoWhileStatement" ||
        parent.type === "SwitchCase") &&
      parent.test === current
    ) {
      return true;
    }
    return (
      parent.type === "ReturnStatement" ||
      (isFunctionLike(parent) && parent.body === current) ||
      parent.type === "VariableDeclarator"
    );
  }
  return false;
}

function inspectClassificationCall(node, context) {
  if (isInsideAssertionCall(node)) return;
  const sourceCode = context.sourceCode;
  const callee = unwrapExpression(node.callee);
  if (callee?.type !== "MemberExpression" || callee.computed) return;
  const method = staticPropertyName(callee);

  if (TEXT_MATCH_METHODS.has(method) && node.arguments.length >= 1) {
    if (method === "match" && !isDecisionCall(node)) return;
    const source = classifyErrorOrStderrText(callee.object, sourceCode);
    if (!source) return;
    context.report({
      node,
      messageId: "errorTextClassification",
      data: { source, method: `.${method}()` },
    });
    return;
  }

  if (
    method === "test" &&
    node.arguments.length === 1 &&
    isRegexNode(callee.object, sourceCode)
  ) {
    const source = classifyErrorOrStderrText(node.arguments[0], sourceCode);
    if (!source) return;
    context.report({
      node,
      messageId: "errorTextClassification",
      data: { source, method: "regex .test()" },
    });
  }
}

const noErrorTextClassificationRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow classifying failures by matching substrings or regular expressions against error messages or process stderr text.",
    },
    schema: [
      {
        type: "object",
        properties: scopeProperties,
        additionalProperties: false,
      },
    ],
    messages: {
      errorTextClassification:
        "Classifying failures via {{method}} on {{source}} is brittle; branch on a typed error class (`instanceof`), structured error code, or process exit status instead.",
    },
  },
  create(context) {
    if (!isRuleFile(context) || isTestFile(ruleFilename(context))) return {};
    return {
      CallExpression(node) {
        inspectClassificationCall(node, context);
      },
    };
  },
};

export default noErrorTextClassificationRule;
