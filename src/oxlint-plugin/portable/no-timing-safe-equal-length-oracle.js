import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import {
  constInitializer,
  findVariable,
  isFunctionLike,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";

const SCOPE_SCHEMA = [
  { type: "object", properties: scopeProperties, additionalProperties: false },
];

const LENGTH_PROPERTY = /^(?:length|byteLength)$/u;
const FIXED_HASH_CALL = /^(?:createHash|createHmac|hash|digest)$/u;

function isTimingSafeEqualCall(node, cryptoBindings) {
  if (node?.type !== "CallExpression" || node.arguments.length < 2) {
    return false;
  }
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "Identifier") {
    return (
      cryptoBindings.direct.has(callee.name) ||
      callee.name === "timingSafeEqual"
    );
  }
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "timingSafeEqual"
  );
}

function isFixedDigestExpr(expression, sourceCode, depth = 0) {
  const node = unwrapExpression(expression);
  if (!node || depth > 5) return false;
  if (node.type === "CallExpression") {
    const method = staticPropertyName(node.callee);
    if (method === "digest") {
      return isFixedDigestExpr(node.callee.object, sourceCode, depth + 1);
    }
    if (
      FIXED_HASH_CALL.test(method) ||
      FIXED_HASH_CALL.test(node.callee?.name ?? "")
    ) {
      return true;
    }
    if (
      node.callee?.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property?.name === "update"
    ) {
      return isFixedDigestExpr(node.callee.object, sourceCode, depth + 1);
    }
    return false;
  }
  if (node.type === "Identifier") {
    const init = constInitializer(sourceCode, node);
    return init ? isFixedDigestExpr(init, sourceCode, depth + 1) : false;
  }
  return false;
}

function operandPathKey(expression) {
  const node = unwrapExpression(expression);
  if (node?.type === "Identifier") return node.name;
  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property?.type === "Identifier"
  ) {
    const parent = operandPathKey(node.object);
    return parent ? `${parent}.${node.property.name}` : null;
  }
  if (
    node?.type === "CallExpression" &&
    node.arguments.length > 0 &&
    node.callee?.type === "MemberExpression" &&
    (node.callee.property?.name === "from" ||
      node.callee.property?.name === "encode")
  ) {
    return operandPathKey(node.arguments[0]);
  }
  return null;
}

function readsLengthRoot(side) {
  const member = unwrapExpression(side);
  if (
    member?.type !== "MemberExpression" ||
    member.computed ||
    !LENGTH_PROPERTY.test(member.property?.name ?? "")
  ) {
    return null;
  }
  return operandPathKey(member.object);
}

function isLengthComparisonOf(test, targetNames) {
  const expr = unwrapExpression(test);
  if (!expr) return false;
  if (expr.type === "LogicalExpression") {
    return (
      isLengthComparisonOf(expr.left, targetNames) ||
      isLengthComparisonOf(expr.right, targetNames)
    );
  }
  if (expr.type !== "BinaryExpression" || !/^[!=]==?$/u.test(expr.operator)) {
    return false;
  }
  const leftRoot = readsLengthRoot(expr.left);
  const rightRoot = readsLengthRoot(expr.right);
  return Boolean(
    leftRoot &&
    rightRoot &&
    (targetNames.has(leftRoot) || targetNames.has(rightRoot))
  );
}

function hasShortCircuitLengthGuard(callNode, targetNames) {
  for (
    let cur = callNode;
    cur?.parent && !isFunctionLike(cur.parent);
    cur = cur.parent
  ) {
    const parent = cur.parent;
    if (
      parent.type === "LogicalExpression" &&
      (parent.operator === "&&" || parent.operator === "||") &&
      parent.right === cur &&
      isLengthComparisonOf(parent.left, targetNames)
    ) {
      return parent;
    }
    if (
      parent.type === "ConditionalExpression" &&
      (parent.consequent === cur || parent.alternate === cur) &&
      isLengthComparisonOf(parent.test, targetNames)
    ) {
      return parent;
    }
  }
  return null;
}

function statementExits(stmt) {
  if (!stmt) return false;
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") {
    return true;
  }
  return (
    stmt.type === "BlockStatement" &&
    stmt.body.length > 0 &&
    statementExits(stmt.body.at(-1))
  );
}

function hasDominatingLengthGuard(callNode, targetNames) {
  for (
    let cur = callNode;
    cur?.parent && !isFunctionLike(cur);
    cur = cur.parent
  ) {
    if (
      cur.parent.type === "IfStatement" &&
      (cur.parent.consequent === cur || cur.parent.alternate === cur) &&
      isLengthComparisonOf(cur.parent.test, targetNames)
    ) {
      return cur.parent;
    }
    if (cur.parent.type !== "BlockStatement") continue;
    const statements = cur.parent.body;
    const index = statements.indexOf(cur);
    for (let pos = 0; pos < index; pos += 1) {
      const stmt = statements[pos];
      if (
        stmt.type === "IfStatement" &&
        statementExits(stmt.consequent) &&
        isLengthComparisonOf(stmt.test, targetNames)
      ) {
        return stmt;
      }
    }
  }
  return null;
}

function collectCryptoBindings(node, cryptoBindings) {
  const src = node.source?.value;
  if (src !== "node:crypto" && src !== "crypto") return;
  for (const spec of node.specifiers ?? []) {
    if (
      spec.type === "ImportSpecifier" &&
      spec.imported?.name === "timingSafeEqual"
    ) {
      cryptoBindings.direct.add(spec.local.name);
    }
  }
}

function targetOperandNames(callNode, sourceCode) {
  const names = new Set();
  for (const arg of callNode.arguments.slice(0, 2)) {
    const direct = operandPathKey(arg);
    if (direct) names.add(direct);
    const expr = unwrapExpression(arg);
    if (expr?.type === "Identifier") {
      const init = constInitializer(sourceCode, expr);
      const nested = operandPathKey(init);
      if (nested) names.add(nested);
      const rawVar = findVariable(sourceCode, expr);
      if (rawVar) names.add(expr.name);
    }
  }
  return names;
}

function reportLengthOracle(context, guardNode, bothDigests) {
  if (bothDigests) {
    context.report({
      node: guardNode,
      message:
        "Redundant length check before `timingSafeEqual` on fixed-width cryptographic digests; compare the digests directly.",
    });
    return;
  }
  context.report({
    node: guardNode,
    message:
      "Length guard before `timingSafeEqual` leaks secret length via a timing side-channel; hash both inputs with a fixed-width digest (e.g. SHA-256) and compare the digests directly.",
  });
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow secret length short-circuit guards paired with `crypto.timingSafeEqual`; hash both inputs with a fixed-width digest before constant-time comparison.",
    },
    schema: SCOPE_SCHEMA,
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    const cryptoBindings = { direct: new Set() };
    const sourceCode = context.sourceCode;
    return {
      ImportDeclaration(node) {
        collectCryptoBindings(node, cryptoBindings);
      },
      CallExpression(node) {
        if (!isTimingSafeEqualCall(node, cryptoBindings)) return;
        const names = targetOperandNames(node, sourceCode);
        if (names.size === 0) return;
        const guard =
          hasShortCircuitLengthGuard(node, names) ??
          hasDominatingLengthGuard(node, names);
        if (!guard) return;
        const bothDigests =
          isFixedDigestExpr(node.arguments[0], sourceCode) &&
          isFixedDigestExpr(node.arguments[1], sourceCode);
        reportLengthOracle(context, guard, bothDigests);
      },
    };
  },
};
