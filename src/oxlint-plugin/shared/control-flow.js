import { findVariable, staticPropertyName, unwrapExpression } from "./scope.js";

const SKIPPED_KEYS = new Set(["parent", "range", "loc"]);
const NON_REFERENCE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "VariableDeclarator",
  "CatchClause",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
]);

function isIdentifierRead(node) {
  const parent = node.parent;
  if (!parent) return true;
  if (
    parent.type === "MemberExpression" &&
    !parent.computed &&
    parent.property === node
  ) {
    return false;
  }
  if (
    parent.type === "Property" &&
    !parent.computed &&
    !parent.shorthand &&
    parent.key === node
  ) {
    return false;
  }
  if (
    (parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition") &&
    !parent.computed &&
    parent.key === node
  ) {
    return false;
  }
  if (
    NON_REFERENCE_TYPES.has(parent.type) &&
    (parent.id === node || parent.param === node || parent.label === node)
  ) {
    return false;
  }
  return !parent.type.startsWith("TS");
}

function collectNodeChildren(node) {
  const children = [];
  for (const [key, child] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key) || !child || typeof child !== "object") continue;
    if (Array.isArray(child)) {
      for (const entry of child) {
        if (entry && typeof entry.type === "string") children.push(entry);
      }
    } else if (typeof child.type === "string") {
      children.push(child);
    }
  }
  return children;
}

export function blockAlwaysThrows(statements) {
  for (const statement of statements) {
    if (alwaysThrows(statement)) return true;
    if (statementExitsNormally(statement)) return false;
  }
  return false;
}

function switchAlwaysThrows(node) {
  const hasDefault = node.cases.some((switchCase) => switchCase.test === null);
  if (!hasDefault) return false;
  let pendingFallthrough = false;
  for (const switchCase of node.cases) {
    if (switchCase.consequent.length === 0) {
      pendingFallthrough = true;
      continue;
    }
    if (!blockAlwaysThrows(switchCase.consequent)) return false;
    pendingFallthrough = false;
  }
  return !pendingFallthrough;
}

export function statementExitsNormally(node) {
  if (!node) return false;
  if (
    node.type === "ReturnStatement" ||
    node.type === "BreakStatement" ||
    node.type === "ContinueStatement"
  ) {
    return true;
  }
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      if (alwaysThrows(statement)) return false;
      if (statementExitsNormally(statement)) return true;
    }
    return false;
  }
  if (node.type === "IfStatement") {
    return (
      Boolean(node.alternate) &&
      statementExitsNormally(node.consequent) &&
      statementExitsNormally(node.alternate)
    );
  }
  return false;
}

export function alwaysThrows(node) {
  if (!node) return false;
  if (node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") return blockAlwaysThrows(node.body);
  if (node.type === "IfStatement") {
    return (
      Boolean(node.alternate) &&
      alwaysThrows(node.consequent) &&
      alwaysThrows(node.alternate)
    );
  }
  if (node.type === "SwitchStatement") return switchAlwaysThrows(node);
  if (node.type === "TryStatement") {
    if (alwaysThrows(node.finalizer)) return true;
    return (
      alwaysThrows(node.block) &&
      (!node.handler || alwaysThrows(node.handler.body))
    );
  }
  return false;
}

export function callsAddIssue(node) {
  if (!node) return false;
  if (Array.isArray(node)) return node.some(callsAddIssue);
  if (node.type === "BlockStatement") return node.body.some(callsAddIssue);
  return (
    node.type === "ExpressionStatement" &&
    node.expression?.type === "CallExpression" &&
    staticPropertyName(unwrapExpression(node.expression.callee)) === "addIssue"
  );
}

export function referencesBinding(root, names, ownerNode, sourceCode) {
  if (!root || names.size === 0) return false;
  const stack = Array.isArray(root) ? [...root] : [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (
      current.type === "Identifier" &&
      names.has(current.name) &&
      isIdentifierRead(current)
    ) {
      const binding = findVariable(sourceCode, current);
      if (
        !ownerNode ||
        binding?.defs?.some((definition) => definition.node === ownerNode)
      ) {
        return true;
      }
    }
    stack.push(...collectNodeChildren(current));
  }
  return false;
}
