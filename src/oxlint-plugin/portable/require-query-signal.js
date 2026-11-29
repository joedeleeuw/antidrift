import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import {
  constInitializer,
  findVariable,
  isNullishNode,
} from "../shared/scope.js";
import {
  getImportedName,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isStringLiteral,
} from "./ast.js";
import { isGlobalReference, rootIdentifier } from "./static-resolution.js";

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

const GLOBAL_FETCH_HOSTS = new Set(["globalThis", "self", "window"]);
const isFunctionNode = (node) => FUNCTION_TYPES.has(node?.type);
const unwrapTS = (node) => {
  let current = node;
  while (
    current &&
    (current.type === "TSNonNullExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSInstantiationExpression")
  ) {
    current = current.expression;
  }
  return current;
};
const nearestEnclosingFunction = (node) => {
  let current = node.parent;
  while (current) {
    if (isFunctionNode(current)) {
      return current;
    }
    current = current.parent;
  }
  return null;
};
const skipWrapperAncestors = (node) => {
  let current = node;
  while (
    current?.type === "TSAsExpression" ||
    current?.type === "TSSatisfiesExpression"
  ) {
    current = current.parent;
  }
  return current;
};
const isQueryFnProperty = (property) => {
  if (
    property?.type !== "Property" ||
    getPropertyName(property.key) !== "queryFn"
  ) {
    return false;
  }
  const objectExpression = property.parent;
  if (objectExpression?.type !== "ObjectExpression") {
    return false;
  }
  return objectExpression.properties.some(
    (sibling) =>
      sibling?.type === "Property" &&
      getPropertyName(sibling.key) === "queryKey"
  );
};
const isQueryFnFunction = (queryFunction) => {
  const property = skipWrapperAncestors(queryFunction.parent);
  return isQueryFnProperty(property);
};
const isAbortSignalType = (typeNode) => {
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeReference") {
    return isIdentifier(typeNode.typeName, "AbortSignal");
  }
  if (typeNode.type === "TSUnionType") {
    return typeNode.types.some(isAbortSignalType);
  }
  return false;
};

const extractSignalBinding = (parameter) => {
  const unwrapped =
    parameter?.type === "AssignmentPattern" ? parameter.left : parameter;
  if (!unwrapped) return null;
  if (unwrapped.type === "Identifier") {
    const ann = unwrapped.typeAnnotation?.typeAnnotation;
    return isAbortSignalType(ann) ? unwrapped.name : null;
  }
  if (unwrapped.type !== "ObjectPattern") return null;
  const signalProperty = unwrapped.properties.find(
    (property) =>
      property?.type === "Property" &&
      getPropertyName(property.key) === "signal"
  );
  const expression = unwrapTS(signalProperty?.value);
  if (expression?.type === "Identifier") return expression.name;
  if (expression?.type === "AssignmentPattern") {
    const left = unwrapTS(expression.left);
    return left?.type === "Identifier" ? left.name : null;
  }
  return null;
};

const anySignalParamBinding = (fnNode) => {
  for (const parameter of fnNode?.params ?? []) {
    const name = extractSignalBinding(parameter);
    if (name !== null) return name;
  }
  return null;
};

const fetchInitIsOpaque = (node) => {
  const init = unwrapTS(node.arguments?.at(1));
  if (!init) return false;
  if (init.type !== "ObjectExpression") return true;
  return init.properties.some((prop) => prop.type === "SpreadElement");
};

const signalBindingName = (queryFunction) => {
  const firstParam = queryFunction.params?.at(0);
  if (firstParam?.type !== "ObjectPattern") {
    return null;
  }
  const signalProperty = firstParam.properties.find(
    (property) =>
      property?.type === "Property" &&
      getPropertyName(property.key) === "signal"
  );
  const expression = unwrapTS(signalProperty?.value);
  if (expression?.type === "Identifier") {
    return expression.name;
  }
  if (expression?.type === "AssignmentPattern") {
    const left = unwrapTS(expression.left);
    return left?.type === "Identifier" ? left.name : null;
  }
  return null;
};
const isFetchCallee = (callee, checkGlobalReference) => {
  const unwrapped = unwrapTS(callee);
  if (isIdentifier(unwrapped, "fetch")) {
    return checkGlobalReference(unwrapped, "fetch");
  }
  if (unwrapped?.type !== "MemberExpression" || unwrapped.computed !== false) {
    return false;
  }
  if (!isIdentifier(unwrapped.property, "fetch")) {
    return false;
  }
  const object = unwrapTS(unwrapped.object);
  return (
    isIdentifier(object) &&
    GLOBAL_FETCH_HOSTS.has(object.name) &&
    checkGlobalReference(object, object.name)
  );
};
const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head"]);
const isEdenApiCallee = (callee, isEdenApiRoot) => {
  const unwrapped = unwrapTS(callee);
  if (unwrapped?.type !== "MemberExpression" || unwrapped.computed !== false) {
    return false;
  }
  const propertyName = getPropertyName(unwrapped.property);
  if (propertyName === null || !HTTP_VERBS.has(propertyName)) {
    return false;
  }
  return isEdenApiRoot(rootIdentifier(unwrapped.object));
};
const containsSignalIdentifier = (
  node,
  bindingName,
  sourceCode = null,
  depth = 0
) => {
  const unwrapped = unwrapTS(node);
  if (!unwrapped || typeof unwrapped.type !== "string" || depth > 4) {
    return false;
  }
  if (isIdentifier(unwrapped, bindingName)) {
    return true;
  }
  if (unwrapped.type === "Identifier" && sourceCode) {
    const init = constInitializer(sourceCode, unwrapped);
    if (init) {
      return containsSignalIdentifier(init, bindingName, sourceCode, depth + 1);
    }
    return false;
  }
  if (unwrapped.type === "MemberExpression" && !unwrapped.computed) {
    return containsSignalIdentifier(
      unwrapped.object,
      bindingName,
      sourceCode,
      depth
    );
  }
  if (unwrapped.type === "Property" && !unwrapped.computed) {
    return containsSignalIdentifier(
      unwrapped.value,
      bindingName,
      sourceCode,
      depth
    );
  }
  return Object.entries(unwrapped).some(([key, expression]) => {
    if (key === "parent") {
      return false;
    }
    if (Array.isArray(expression)) {
      return expression.some((child) =>
        containsSignalIdentifier(child, bindingName, sourceCode, depth)
      );
    }
    return containsSignalIdentifier(expression, bindingName, sourceCode, depth);
  });
};
const objectPropertyExpression = (node, name) => {
  const object = unwrapTS(node);
  if (object?.type !== "ObjectExpression") {
    return null;
  }
  const property = object.properties.find(
    (candidate) =>
      candidate?.type === "Property" && getPropertyName(candidate.key) === name
  );
  return property?.value ?? null;
};
const isInsideFinallyBlock = (node, owner) => {
  let current = node;
  while (current && current !== owner) {
    const parent = current.parent;
    if (parent?.type === "TryStatement" && parent.finalizer === current) {
      return true;
    }
    current = parent;
  }
  return false;
};

const hasExplicitFetchSignal = (node) => {
  const signalExpr = objectPropertyExpression(node.arguments?.at(1), "signal");
  return Boolean(signalExpr && !isNullishNode(signalExpr));
};

const callThreadsSignal = ({ bindingName, kind, node, sourceCode = null }) => {
  const call = isAstNode(node) && node.type === "CallExpression" ? node : null;
  const argumentsList =
    call !== null && Array.isArray(call.arguments) ? call.arguments : [];
  if (kind === "fetch") {
    return containsSignalIdentifier(
      objectPropertyExpression(argumentsList.at(1), "signal"),
      bindingName,
      sourceCode
    );
  }
  return argumentsList.some((argument) =>
    containsSignalIdentifier(
      objectPropertyExpression(
        objectPropertyExpression(argument, "fetch"),
        "signal"
      ),
      bindingName,
      sourceCode
    )
  );
};
class QuerySignalAnalysis {
  constructor(context) {
    this.context = context;
    this.networkCalls = [];
    this.queryFnReferences = [];
    this.resolveVariable = findVariable.bind(null, context.sourceCode);
    this.isGlobalReference = isGlobalReference.bind(null, context.sourceCode);
  }
  isEstreeIdentifier = (node) =>
    isIdentifier(node) && Array.isArray(node.range);

  isEdenApiRoot = (node) => {
    if (!this.isEstreeIdentifier(node)) {
      return false;
    }
    const bindingSymbol = this.resolveVariable(node);
    if (bindingSymbol === null || bindingSymbol.defs.length !== 1) {
      return false;
    }
    const definition = bindingSymbol.defs.at(0);
    return (
      definition?.type === "ImportBinding" &&
      isAstNode(definition.node) &&
      getImportedName(definition.node) === "api" &&
      isAstNode(definition.parent) &&
      definition.parent.type === "ImportDeclaration" &&
      isStringLiteral(definition.parent.source) &&
      definition.parent.source.value === this.context.options[0]?.apiModule
    );
  };

  networkKind = (callee) => {
    if (isFetchCallee(callee, this.isGlobalReference)) {
      return "fetch";
    }
    return isEdenApiCallee(callee, this.isEdenApiRoot) ? "eden" : null;
  };

  hasReassignment = (bindingSymbol) =>
    bindingSymbol.references.some(
      (reference) => reference.init !== true && reference.isWrite?.() === true
    );

  resolveLocalQueryFunction = (identifier, visited = new Set()) => {
    const bindingSymbol = this.resolveVariable(identifier);
    if (
      bindingSymbol === null ||
      bindingSymbol.defs.length !== 1 ||
      visited.has(bindingSymbol) ||
      this.hasReassignment(bindingSymbol)
    ) {
      return null;
    }
    visited.add(bindingSymbol);
    const definition = bindingSymbol.defs.at(0);
    if (
      definition?.type === "FunctionName" &&
      isAstNode(definition.node) &&
      definition.node.type === "FunctionDeclaration"
    ) {
      return definition.node;
    }
    if (
      definition?.type !== "Variable" ||
      !isAstNode(definition.node) ||
      definition.node.type !== "VariableDeclarator" ||
      !isIdentifier(definition.node.id, identifier.name) ||
      !isAstNode(definition.parent) ||
      definition.parent.type !== "VariableDeclaration" ||
      definition.parent.kind !== "const"
    ) {
      return null;
    }
    const initializer = unwrapTS(definition.node.init);
    if (isFunctionNode(initializer)) {
      return initializer;
    }
    return this.isEstreeIdentifier(initializer)
      ? this.resolveLocalQueryFunction(initializer, visited)
      : null;
  };

  onProperty = (node) => {
    if (!isQueryFnProperty(node)) {
      return;
    }
    const expression = unwrapTS(node.value);
    if (this.isEstreeIdentifier(expression)) {
      this.queryFnReferences.push(expression);
    }
  };

  onCallExpression = (node) => {
    const kind = this.networkKind(node.callee);
    if (kind === null) {
      return;
    }
    const owner = nearestEnclosingFunction(node);
    if (!isAstNode(owner)) {
      return;
    }
    if (
      kind === "fetch" &&
      isInsideFinallyBlock(node, owner) &&
      hasExplicitFetchSignal(node)
    ) {
      return;
    }
    if (!isQueryFnFunction(owner)) {
      this.networkCalls.push({ kind, node, owner });
      return;
    }
    const bindingName = signalBindingName(owner);
    if (
      bindingName !== null &&
      callThreadsSignal({
        bindingName,
        kind,
        node,
        sourceCode: this.context.sourceCode,
      })
    ) {
      return;
    }
    this.context.report({ node, messageId: "missingQuerySignal" });
  };

  onProgramExit = () => {
    const queryFunctions = new Set();
    for (const reference of this.queryFnReferences) {
      const queryFunction = this.resolveLocalQueryFunction(reference);
      if (queryFunction !== null) {
        queryFunctions.add(queryFunction);
      }
    }
    for (const { kind, node, owner } of this.networkCalls) {
      if (queryFunctions.has(owner)) {
        const bindingName = signalBindingName(owner);
        if (
          bindingName !== null &&
          callThreadsSignal({
            bindingName,
            kind,
            node,
            sourceCode: this.context.sourceCode,
          })
        ) {
          continue;
        }
        this.context.report({ node, messageId: "missingQuerySignal" });
        continue;
      }
      if (kind !== "fetch" || fetchInitIsOpaque(node)) continue;
      const bindingName = anySignalParamBinding(owner);
      if (
        bindingName !== null &&
        !callThreadsSignal({
          bindingName,
          kind,
          node,
          sourceCode: this.context.sourceCode,
        })
      ) {
        this.context.report({ node, messageId: "unthreadedSignal" });
      }
    }
  };

  listeners() {
    return {
      Property: this.onProperty,
      CallExpression: this.onCallExpression,
      "Program:exit": this.onProgramExit,
    };
  }
}

export default {
  meta: {
    schema: [
      {
        type: "object",
        properties: { ...scopeProperties, apiModule: { type: "string" } },
        additionalProperties: false,
      },
    ],

    type: "problem",
    messages: {
      missingQuerySignal:
        "queryFn makes a network call without threading TanStack Query's " +
        "abort signal: destructure `signal` from the queryFn argument and " +
        "pass it through (`fetch(url, { signal })` or Eden's " +
        "`{ fetch: { signal } }`), or a superseded call can still resolve " +
        "and apply stale data after a newer one wins.",
      unthreadedSignal:
        "Function receives an AbortSignal parameter (`signal`) but calls " +
        "`fetch` without forwarding it (`fetch(url, { signal })`), leaving " +
        "in-flight network requests uncancelable.",
    },
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    return new QuerySignalAnalysis(context).listeners();
  },
};
