import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import { findVariable, unwrapExpression } from "../shared/scope.js";
import { getPropertyName, isAstNode, isIdentifier } from "./ast.js";
import { rootIdentifier } from "./static-resolution.js";

const isAllowedCompositionSpread = (node) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped || typeof unwrapped.type !== "string") {
    return false;
  }
  if (unwrapped.type === "MemberExpression") {
    const root = rootIdentifier(unwrapped.object);
    return isIdentifier(root) && root.name.endsWith("Keys");
  }
  if (unwrapped.type === "CallExpression") {
    return isAllowedCompositionSpread(unwrapped.callee);
  }
  return false;
};
const hasArrayTypeAnnotation = (identifier) => {
  const annotation = identifier.typeAnnotation?.typeAnnotation;
  return (
    annotation?.type === "TSArrayType" ||
    annotation?.type === "TSTupleType" ||
    (annotation?.type === "TSTypeReference" &&
      annotation.typeName?.type === "Identifier" &&
      (annotation.typeName.name === "Array" ||
        annotation.typeName.name === "ReadonlyArray"))
  );
};
const isArrayInitializer = (node) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped || typeof unwrapped.type !== "string") return false;
  if (unwrapped.type === "ArrayExpression") return true;
  if (
    unwrapped.type === "LogicalExpression" &&
    (unwrapped.operator === "??" || unwrapped.operator === "||")
  ) {
    return isArrayInitializer(unwrapped.right);
  }
  if (unwrapped.type === "ConditionalExpression") {
    return (
      isArrayInitializer(unwrapped.consequent) ||
      isArrayInitializer(unwrapped.alternate)
    );
  }
  return false;
};
const isLeakySpread = (element, sourceCode) => {
  if (!element || element.type !== "SpreadElement") {
    return false;
  }
  const argument = unwrapExpression(element.argument);
  if (argument?.type === "ArrayExpression") return false;
  if (argument?.type === "Identifier") {
    const definition = findVariable(sourceCode, argument)?.defs?.[0];
    if (
      (definition?.name?.parent?.type === "RestElement" &&
        definition.name.parent.parent?.type === "ArrayPattern") ||
      hasArrayTypeAnnotation(definition?.name ?? {}) ||
      isArrayInitializer(definition?.node?.init)
    ) {
      return false;
    }
  }
  return !isAllowedCompositionSpread(element.argument);
};
const isExplicitObjectSpread = (node) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped || typeof unwrapped.type !== "string") {
    return false;
  }
  if (unwrapped.type === "ObjectExpression") {
    if (!Array.isArray(unwrapped.properties)) {
      return false;
    }
    return unwrapped.properties.every((property) => {
      if (property?.type === "SpreadElement") {
        return isExplicitObjectSpread(property.argument);
      }
      return property?.computed !== true;
    });
  }
  if (unwrapped.type === "LogicalExpression" && unwrapped.operator === "&&") {
    return isExplicitObjectSpread(unwrapped.right);
  }
  if (unwrapped.type === "ConditionalExpression") {
    return (
      isExplicitObjectSpread(unwrapped.consequent) &&
      isExplicitObjectSpread(unwrapped.alternate)
    );
  }
  return false;
};
const isLeakyObjectSpread = (property) =>
  property?.type === "SpreadElement" &&
  !isExplicitObjectSpread(property.argument);
const startsBefore = (candidate, node) => {
  const candidateStart = candidate?.loc?.start;
  const nodeStart = node?.loc?.start;
  if (
    typeof candidateStart?.line !== "number" ||
    typeof candidateStart.column !== "number" ||
    typeof nodeStart?.line !== "number" ||
    typeof nodeStart.column !== "number"
  ) {
    return true;
  }
  if (candidateStart.line !== nodeStart.line) {
    return candidateStart.line < nodeStart.line;
  }
  return candidateStart.column < nodeStart.column;
};
const findConstInitializer = (scopeNode, identifier) => {
  if (!Array.isArray(scopeNode.body)) {
    return null;
  }
  for (const statement of scopeNode.body) {
    if (!startsBefore(statement, identifier)) {
      continue;
    }
    if (
      statement?.type !== "VariableDeclaration" ||
      statement.kind !== "const"
    ) {
      continue;
    }
    for (const declarator of statement.declarations ?? []) {
      if (isIdentifier(declarator.id, identifier.name)) {
        return declarator.init ?? null;
      }
    }
  }
  return null;
};
const findVisibleConstInitializer = (identifier) => {
  let current = identifier.parent;
  while (current) {
    if (current.type === "BlockStatement" || current.type === "Program") {
      const initializer = findConstInitializer(current, identifier);
      if (initializer !== null) {
        return initializer;
      }
    }
    current = current.parent;
  }
  return null;
};
const parentAfterExpressionWrappers = (node) => {
  let current = node.parent;
  while (
    current?.type === "TSAsExpression" ||
    current?.type === "TSSatisfiesExpression"
  ) {
    current = current.parent;
  }
  return current;
};
const isInsideKeysFactory = (objectExpression) => {
  let current = objectExpression;
  while (current?.type === "ObjectExpression") {
    const owner = parentAfterExpressionWrappers(current);
    if (owner?.type === "VariableDeclarator") {
      const id = owner.id;
      return id?.type === "Identifier" && id.name.endsWith("Keys");
    }
    if (owner?.type !== "Property") {
      return false;
    }
    const parentExpression = owner.parent;
    if (parentExpression?.type !== "ObjectExpression") {
      return false;
    }
    current = parentExpression;
  }
  return false;
};
const isQueryKeyFactoryReturn = (arrayNode) => {
  let current = parentAfterExpressionWrappers(arrayNode);
  if (current?.type === "ConditionalExpression") {
    current = parentAfterExpressionWrappers(current);
  }
  if (current?.type === "ReturnStatement") {
    current = current.parent;
    while (current && current.type === "BlockStatement") {
      current = current.parent;
    }
  }
  if (current?.type !== "ArrowFunctionExpression") {
    return false;
  }
  const property = current.parent;
  if (property?.type !== "Property") {
    return false;
  }
  const objectExpression = property.parent;
  if (objectExpression?.type !== "ObjectExpression") {
    return false;
  }
  return isInsideKeysFactory(objectExpression);
};
class QueryKeySpreadAnalysis {
  constructor(context) {
    this.context = context;
    this.swrKeyHooks = new Set(["useSWR", "useSWRImmutable", "useSWRMutation"]);
  }
  reportLeakySpreads = (node) => {
    const expression = unwrapExpression(node);
    if (!expression || typeof expression.type !== "string") {
      return;
    }
    if (
      expression.type === "LogicalExpression" &&
      expression.operator === "&&"
    ) {
      this.reportLeakySpreads(expression.right);
      return;
    }
    if (expression.type === "ConditionalExpression") {
      this.reportLeakySpreads(expression.consequent);
      this.reportLeakySpreads(expression.alternate);
      return;
    }
    if (expression.type === "ArrayExpression") {
      const elements = Array.isArray(expression.elements)
        ? expression.elements
        : [];
      for (const element of elements) {
        if (isLeakySpread(element, this.context.sourceCode)) {
          this.context.report({
            node: element,
            messageId: "spreadInputInQueryKey",
          });
          continue;
        }
        this.reportLeakySpreads(element);
      }
      return;
    }
    if (expression.type !== "ObjectExpression") {
      return;
    }
    this.reportObjectSpreads(expression);
  };

  reportObjectSpreads = (expression) => {
    const properties = Array.isArray(expression.properties)
      ? expression.properties
      : [];
    for (const property of properties) {
      if (isLeakyObjectSpread(property)) {
        this.context.report({
          node: property,
          messageId: "spreadInputInQueryKey",
        });
        continue;
      }
      if (property?.type === "SpreadElement") {
        this.reportLeakySpreads(property.argument);
        continue;
      }
      if (property?.type === "Property") {
        this.reportLeakySpreads(property.value);
      }
    }
  };

  onProperty = (node) => {
    if (getPropertyName(node.key) !== "queryKey") {
      return;
    }
    const expression = unwrapExpression(node.value);
    if (isIdentifier(expression)) {
      this.reportLeakySpreads(findVisibleConstInitializer(expression));
      return;
    }
    this.reportLeakySpreads(expression);
  };

  onArrayExpression = (node) => {
    if (!isQueryKeyFactoryReturn(node)) {
      return;
    }
    this.reportLeakySpreads(node);
  };

  onCallExpression = (node) => {
    const callee = unwrapExpression(node.callee);
    if (!isIdentifier(callee) || !this.swrKeyHooks.has(callee.name)) {
      return;
    }
    const keyArg = unwrapExpression(node.arguments?.at(0));
    if (isIdentifier(keyArg)) {
      this.reportLeakySpreads(findVisibleConstInitializer(keyArg));
      return;
    }
    this.reportLeakySpreads(keyArg);
  };

  listeners() {
    return {
      Property: this.onProperty,
      ArrayExpression: this.onArrayExpression,
      CallExpression: this.onCallExpression,
    };
  }
}

function createSpreadInputInQueryKeyVisitors(context) {
  return new QueryKeySpreadAnalysis(context).listeners();
}

const CACHE_METHODS = new Set([
  "invalidateQueries",
  "setQueryData",
  "removeQueries",
  "cancelQueries",
]);
const POSITIONAL_KEY_METHODS = new Set(["setQueryData"]);
const calleeMethodName = (callee) => {
  const unwrapped = unwrapExpression(callee);
  if (
    !unwrapped ||
    unwrapped.type !== "MemberExpression" ||
    unwrapped.computed !== false
  ) {
    return null;
  }
  return getPropertyName(unwrapped.property);
};
const MODULE_SCOPES = new Set(["global", "module"]);
const constInitializer = (identifier, context) => {
  let scope = context.sourceCode.getScope(identifier);
  while (scope) {
    const bindingSymbol = scope.set.get(identifier.name);
    if (bindingSymbol) {
      if (MODULE_SCOPES.has(scope.type) || bindingSymbol.defs.length !== 1) {
        return null;
      }
      const definition = bindingSymbol.defs.at(0);
      if (
        !isAstNode(definition?.node) ||
        definition.node.type !== "VariableDeclarator" ||
        definition.parent?.kind !== "const"
      ) {
        return null;
      }
      return unwrapExpression(definition.node.init) ?? null;
    }
    scope = scope.upper;
  }
  return null;
};
const literalOf = (node, expected, context) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) {
    return null;
  }
  if (unwrapped.type === expected) {
    return unwrapped;
  }
  if (unwrapped.type !== "Identifier") {
    return null;
  }
  const initializer = constInitializer(unwrapped, context);
  return initializer?.type === expected ? initializer : null;
};
const isQueryKeyReference = (node) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Identifier") {
    return unwrapped.name === "queryKey";
  }
  if (unwrapped.type === "MemberExpression" && unwrapped.computed === false) {
    return getPropertyName(unwrapped.property) === "queryKey";
  }
  return false;
};
const isNumericLiteral = (node) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Literal") {
    return typeof unwrapped.value === "number";
  }
  return (
    unwrapped.type === "UnaryExpression" &&
    unwrapped.operator === "-" &&
    isNumericLiteral(unwrapped.argument)
  );
};
const isKeyPositionRead = (node) => {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped.callee);
    if (
      !callee ||
      callee.type !== "MemberExpression" ||
      callee.computed !== false ||
      getPropertyName(callee.property) !== "at"
    ) {
      return false;
    }
    const args = Array.isArray(unwrapped.arguments) ? unwrapped.arguments : [];
    return (
      args.length === 1 &&
      isNumericLiteral(args.at(0)) &&
      isQueryKeyReference(callee.object)
    );
  }
  if (unwrapped.type === "MemberExpression" && unwrapped.computed === true) {
    return (
      isNumericLiteral(unwrapped.property) &&
      isQueryKeyReference(unwrapped.object)
    );
  }
  return false;
};
const isInsidePredicateOption = (node) => {
  let current = node.parent;
  while (isAstNode(current)) {
    if (
      current.type === "Property" &&
      getPropertyName(current.key) === "predicate"
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
};
const reportInlineOptionKeys = (context, argument) => {
  const options = literalOf(argument, "ObjectExpression", context);
  if (!options) {
    return;
  }
  const properties = Array.isArray(options.properties)
    ? options.properties
    : [];
  for (const property of properties) {
    if (
      property?.type !== "Property" ||
      getPropertyName(property.key) !== "queryKey"
    ) {
      continue;
    }
    const key = literalOf(property.value, "ArrayExpression", context);
    if (!key || property.value.type === "Identifier") {
      continue;
    }
    context.report({ node: key, messageId: "inlineQueryKey" });
  }
};
const NON_DETERMINISTIC_CALLS = new Set(["useId", "useRef"]);
const NON_DETERMINISTIC_MEMBERS = new Set([
  "Math.random",
  "crypto.randomUUID",
  "Date.now",
  "performance.now",
]);

function isNonDeterministicKeyExpr(node, depth = 0) {
  const expr = unwrapExpression(node);
  if (!expr || depth > 4) return false;
  if (
    expr.type === "NewExpression" &&
    expr.callee?.name === "Date" &&
    (expr.arguments?.length ?? 0) === 0
  ) {
    return true;
  }
  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    if (
      callee?.type === "Identifier" &&
      NON_DETERMINISTIC_CALLS.has(callee.name)
    ) {
      return true;
    }
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.object?.type === "Identifier" &&
      callee.property?.type === "Identifier" &&
      NON_DETERMINISTIC_MEMBERS.has(
        `${callee.object.name}.${callee.property.name}`
      )
    ) {
      return true;
    }
  }
  if (expr.type === "Identifier") {
    const init = findVisibleConstInitializer(expr);
    if (init) return isNonDeterministicKeyExpr(init, depth + 1);
  }
  return false;
}

function checkQueryKeyHygieneProperty(node, context) {
  if (node.computed) return;
  const keyName = getPropertyName(node.key);
  if (keyName === "gcTime" || keyName === "cacheTime") {
    const optionExpr = unwrapExpression(node.value);
    if (optionExpr?.type === "Literal" && optionExpr.value === 0) {
      context.report({ node, messageId: "zeroGcTime" });
    }
    return;
  }
  if (keyName !== "queryKey") return;
  const keyElements = literalOf(node.value, "ArrayExpression", context);
  if (!keyElements) return;
  for (const elem of keyElements.elements ?? []) {
    if (isNonDeterministicKeyExpr(elem)) {
      context.report({ node: elem, messageId: "contaminatedQueryKey" });
    }
  }
}

export default {
  meta: {
    schema: [
      {
        type: "object",
        properties: scopeProperties,
        additionalProperties: false,
      },
    ],

    type: "problem",
    messages: {
      inlineQueryKey:
        "Pass a query-key factory call here, not an inline array. A " +
        "hand-typed key silently stops matching when the factory's shape " +
        "changes (QueryKey is unknown[]), leaving the cache stale.",
      inlinePredicate:
        "Match the key with a named helper exported next to the factory " +
        "(for example `matchesChatThread(query.queryKey, threadRef)`), " +
        "not with inline key-position comparisons that restate the " +
        "factory's layout where nothing checks it.",
      spreadInputInQueryKey:
        "Do not spread a bare input object into a query key. " +
        "Spreading leaks every property of the source into the " +
        "cache identity (spurious refetches, stale reads, unbounded " +
        "cache growth). Spread a `*Keys` composition call " +
        "(`...entitiesKeys.all(ws)`) and list concrete cache-identity " +
        "fields explicitly instead.",
      zeroGcTime:
        "Do not set `gcTime: 0` / `cacheTime: 0` on a query; it defeats cache deduplication and thrashes on remount. Use `staleTime: 0` for revalidation or `useMutation` for imperative side-effects.",
      contaminatedQueryKey:
        "Query key includes a non-deterministic or per-instance value (`useId`, `useRef`, `Math.random`, `crypto.randomUUID`, `Date.now`, `new Date`); cache keys must depend solely on stable resource identity.",
    },
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    const spreadListeners = createSpreadInputInQueryKeyVisitors(context);

    return {
      Property(node) {
        spreadListeners.Property?.(node);
        checkQueryKeyHygieneProperty(node, context);
      },
      ArrayExpression: spreadListeners.ArrayExpression,
      CallExpression(node) {
        spreadListeners.CallExpression?.(node);
        const method = calleeMethodName(node.callee);
        if (method === null || !CACHE_METHODS.has(method)) {
          return;
        }
        const args = Array.isArray(node.arguments) ? node.arguments : [];
        if (POSITIONAL_KEY_METHODS.has(method)) {
          const positionalKey = literalOf(
            args.at(0),
            "ArrayExpression",
            context
          );
          if (positionalKey && args.at(0)?.type !== "Identifier") {
            context.report({
              node: positionalKey,
              messageId: "inlineQueryKey",
            });
          }
        }
        for (const argument of args) {
          reportInlineOptionKeys(context, argument);
        }
      },
      BinaryExpression(node) {
        if (node.operator !== "===" && node.operator !== "!==") {
          return;
        }
        if (!isKeyPositionRead(node.left) && !isKeyPositionRead(node.right)) {
          return;
        }
        if (!isInsidePredicateOption(node)) {
          return;
        }
        context.report({ node, messageId: "inlinePredicate" });
      },
    };
  },
};
