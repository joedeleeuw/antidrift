import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import {
  HOOK_NAME,
  calleeName,
  findVariable,
  functionNameOf,
  functionReturnsJsx,
  staticPropertyKey,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";
import {
  getResolvedType,
  getTypeServices,
  isBroadResolvedType,
  resolvedPropertyShape,
} from "../shared/type-services.js";
import { lifecycleKeys } from "./query-provenance.js";

const SCOPE_SCHEMA = [
  { type: "object", properties: scopeProperties, additionalProperties: false },
];

const REACTIVE_QUERY_PACKAGES =
  /^(?:@tanstack\/react-query|convex\/react|swr|@apollo\/client|@trpc\/|@reduxjs\/toolkit\/query|urql|@powersync\/react)/u;
const ADAPTER_QUERY_HOOK_NAME =
  /^use(?:Suspense)?(?:Infinite)?(?:Query|Queries|PaginatedQuery|SWR)$/u;
const ENVELOPE_TYPE_NAME_RE =
  /^(?:Use\w*(?:Query|Mutation)Result|QueryObserverResult|DefinedUseQueryResult|SWRResponse|SWRMutationResponse)$/u;
const LOADING_KEY_RE = /^(?:isLoading|isPending|isFetching|loading)$/u;
const ENVELOPE_KEYS = new Set(["data", "results", "error", ...lifecycleKeys]);

function isEnvelopePropertyList(keys) {
  const hasPayload =
    keys.includes("data") ||
    keys.includes("results") ||
    keys.includes("mutate") ||
    keys.includes("mutateAsync");
  return hasPayload && keys.some((key) => lifecycleKeys.has(key));
}

function isQueryEnvelopeLiteral(node) {
  if (node?.type !== "ObjectExpression") return false;
  let hits = 0;
  let hasLifecycleKey = false;
  for (const prop of node.properties) {
    if (prop.type === "Property" && prop.key?.type === "Identifier") {
      const keyName = prop.key.name;
      if (ENVELOPE_KEYS.has(keyName)) hits += 1;
      if (lifecycleKeys.has(keyName)) hasLifecycleKey = true;
    }
  }
  return hasLifecycleKey && hits >= 2 && hits === node.properties.length;
}

function isImportedQueryCallee(call, sourceCode) {
  const callee = unwrapExpression(call.callee);
  let ident = null;
  if (callee?.type === "Identifier") {
    ident = callee;
  } else if (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier"
  ) {
    ident = callee.object;
  }
  const def = ident ? findVariable(sourceCode, ident)?.defs?.[0] : null;
  return (
    def?.type === "ImportBinding" &&
    REACTIVE_QUERY_PACKAGES.test(def.parent?.source?.value ?? "")
  );
}

function isEnvelopeReturningCall(call, sourceCode, convexDirectValueHooks) {
  if (call?.type !== "CallExpression") return false;
  const hookName = calleeName(call);
  if (!HOOK_NAME.test(hookName) || convexDirectValueHooks.has(hookName)) {
    return false;
  }
  const shape = resolvedPropertyShape(call, sourceCode);
  if (shape && shape.all.length > 0 && !isBroadResolvedType(call, sourceCode)) {
    return isEnvelopePropertyList(shape.all);
  }
  return (
    ADAPTER_QUERY_HOOK_NAME.test(hookName) ||
    isImportedQueryCallee(call, sourceCode)
  );
}

function checkReturnedExpr(returned, context, convexDirectValueHooks) {
  const node = unwrapExpression(
    returned.type === "ReturnStatement" ? returned.argument : returned
  );
  if (isQueryEnvelopeLiteral(node)) {
    context.report({
      node: returned,
      message:
        "Custom hook leaks a raw query lifecycle envelope; return narrowed domain data or handle lifecycle states inside the boundary.",
    });
    return;
  }
  const call =
    node?.type === "Identifier"
      ? unwrapExpression(
          findVariable(context.sourceCode, node)?.defs?.[0]?.node?.init
        )
      : node;
  if (
    isEnvelopeReturningCall(call, context.sourceCode, convexDirectValueHooks)
  ) {
    context.report({
      node: returned,
      message:
        "Custom hook returns a raw query result directly; return domain data instead of forwarding the query envelope.",
    });
  }
}

const AST_QUERY_HOOK_RETURN_RE =
  /^use(?:[A-Z]\w*)?(?:Query|Queries|Mutation|SWR|Subscription|Paginated|Infinite|Loader|Data)$/u;

function isExplicitEnvelopeTypeRef(typeNode) {
  return (
    typeNode?.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier" &&
    ENVELOPE_TYPE_NAME_RE.test(typeNode.typeName.name)
  );
}

function hookReturnTypeQueryName(typeNode) {
  if (
    typeNode?.type !== "TSTypeReference" ||
    typeNode.typeName?.type !== "Identifier" ||
    typeNode.typeName.name !== "ReturnType"
  ) {
    return null;
  }
  const inner = typeNode.typeArguments?.params?.[0];
  if (inner?.type !== "TSTypeQuery") return null;
  const exprName =
    inner.exprName?.type === "Identifier"
      ? inner.exprName.name
      : (inner.exprName?.right?.name ?? "");
  return HOOK_NAME.test(exprName) ? exprName : null;
}

function isEnvelopePropType(typeNode, sourceCode, localAliases) {
  if (!typeNode) return false;
  if (isExplicitEnvelopeTypeRef(typeNode)) return true;
  const aliasTarget =
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier"
      ? localAliases.get(typeNode.typeName.name)
      : null;
  if (aliasTarget && isExplicitEnvelopeTypeRef(aliasTarget)) return true;
  const hookQueryName =
    hookReturnTypeQueryName(typeNode) ??
    (aliasTarget ? hookReturnTypeQueryName(aliasTarget) : null);
  if (getTypeServices(sourceCode)) {
    const resolved = getResolvedType(typeNode, sourceCode);
    if (resolved && !isBroadResolvedType(typeNode, sourceCode)) {
      const shape = resolvedPropertyShape(typeNode, sourceCode);
      return Boolean(
        shape &&
        shape.all.length >= 2 &&
        isEnvelopePropertyList(shape.all) &&
        (hookQueryName ||
          (shape.all.length >= 3 && shape.all.includes("error")))
      );
    }
  }
  return Boolean(hookQueryName && AST_QUERY_HOOK_RETURN_RE.test(hookQueryName));
}

function collectComponentPropMembers(firstParam, localAliases) {
  const ann = firstParam?.typeAnnotation?.typeAnnotation;
  if (!ann) return [];
  if (ann.type === "TSTypeLiteral") return ann.members ?? [];
  if (ann.type === "TSTypeReference" && ann.typeName?.type === "Identifier") {
    const decl = localAliases.get(ann.typeName.name);
    if (decl?.type === "TSTypeLiteral") return decl.members ?? [];
    if (decl?.type === "TSInterfaceBody") return decl.body ?? [];
  }
  return [];
}

function checkComponentPropEnvelopes(node, context, localAliases) {
  if (!functionReturnsJsx(node) || node.params.length === 0) return;
  const members = collectComponentPropMembers(node.params[0], localAliases);
  for (const member of members) {
    if (member.type !== "TSPropertySignature") continue;
    const typeNode = member.typeAnnotation?.typeAnnotation;
    if (isEnvelopePropType(typeNode, context.sourceCode, localAliases)) {
      const propName = staticPropertyKey(member) ?? "prop";
      context.report({
        node: member,
        message: `Component prop '${propName}' accepts a raw query/mutation/hook return envelope; pass narrowed domain data and callbacks instead.`,
      });
    }
  }
}

function isEmptyCollectionLiteral(expression) {
  const node = unwrapExpression(expression);
  if (node?.type === "ArrayExpression") return node.elements.length === 0;
  if (node?.type === "ObjectExpression") return node.properties.length === 0;
  return (
    node?.type === "NewExpression" &&
    node.callee?.type === "Identifier" &&
    (node.callee.name === "Map" || node.callee.name === "Set") &&
    node.arguments.length === 0
  );
}

function isLoadingFlagExpr(node) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === "Identifier" && LOADING_KEY_RE.test(expr.name)) {
    return true;
  }
  return (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    LOADING_KEY_RE.test(staticPropertyName(expr))
  );
}

function isStatusExpr(node) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === "Identifier" && expr.name === "status") return true;
  return (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    staticPropertyName(expr) === "status"
  );
}

function isLoadingStatusLiteral(node) {
  const expr = unwrapExpression(node);
  return (
    expr?.type === "Literal" &&
    (expr.value === "loading" || expr.value === "pending")
  );
}

function isBooleanLiteral(node, expected) {
  const expr = unwrapExpression(node);
  return expr?.type === "Literal" && expr.value === expected;
}

function testChecksLoadingState(testNode) {
  const expr = unwrapExpression(testNode);
  if (!expr) return false;
  if (isLoadingFlagExpr(expr)) return true;
  if (expr.type === "UnaryExpression" && expr.operator === "!") return false;
  if (
    expr.type === "LogicalExpression" &&
    (expr.operator === "||" || expr.operator === "&&")
  ) {
    return (
      testChecksLoadingState(expr.left) || testChecksLoadingState(expr.right)
    );
  }
  if (expr.type === "BinaryExpression") {
    if (expr.operator === "===" || expr.operator === "==") {
      return (
        (isLoadingFlagExpr(expr.left) && isBooleanLiteral(expr.right, true)) ||
        (isLoadingFlagExpr(expr.right) && isBooleanLiteral(expr.left, true)) ||
        (isStatusExpr(expr.left) && isLoadingStatusLiteral(expr.right)) ||
        (isStatusExpr(expr.right) && isLoadingStatusLiteral(expr.left))
      );
    }
    if (expr.operator === "!==" || expr.operator === "!=") {
      return (
        (isLoadingFlagExpr(expr.left) && isBooleanLiteral(expr.right, false)) ||
        (isLoadingFlagExpr(expr.right) && isBooleanLiteral(expr.left, false))
      );
    }
  }
  return false;
}

function singleReturnFromBranch(branch) {
  if (branch.type === "ReturnStatement") return branch;
  if (
    branch.type === "BlockStatement" &&
    branch.body.length === 1 &&
    branch.body[0].type === "ReturnStatement"
  ) {
    return branch.body[0];
  }
  return null;
}

function checkBareEmptyOnLoading(fnNode, context) {
  if (fnNode.body?.type !== "BlockStatement") return;
  for (const stmt of fnNode.body.body) {
    if (stmt.type !== "IfStatement" || !testChecksLoadingState(stmt.test)) {
      continue;
    }
    const returnStmt = singleReturnFromBranch(stmt.consequent);
    if (returnStmt && isEmptyCollectionLiteral(returnStmt.argument)) {
      context.report({
        node: returnStmt,
        message:
          "Custom hook returns a bare empty collection while a reactive query is still loading, making loading indistinguishable from an empty result; return an explicit loading state or undefined.",
      });
    }
  }
}

export const noQueryEnvelopeLeakRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow custom `use*` hooks and component props that leak raw query/mutation lifecycle envelopes (`{ data, isLoading, error }`, `UseQueryResult`, `ReturnType<typeof use*>`) or hide loading behind bare empty collections.",
    },
    schema: SCOPE_SCHEMA,
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    const convexDirectValueHooks = new Set();
    const localAliases = new Map();

    function checkFunction(node) {
      checkComponentPropEnvelopes(node, context, localAliases);
      const name = functionNameOf(node);
      if (
        !name ||
        !HOOK_NAME.test(name) ||
        ADAPTER_QUERY_HOOK_NAME.test(name)
      ) {
        return;
      }
      if (node.body?.type !== "BlockStatement") {
        checkReturnedExpr(node.body, context, convexDirectValueHooks);
        return;
      }
      checkBareEmptyOnLoading(node, context);
      for (const stmt of node.body.body) {
        if (stmt.type === "ReturnStatement" && stmt.argument) {
          checkReturnedExpr(stmt, context, convexDirectValueHooks);
        }
      }
    }

    return {
      Program(programNode) {
        for (const stmt of programNode.body) {
          const decl =
            stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
          if (decl?.type === "TSTypeAliasDeclaration" && decl.id?.name) {
            localAliases.set(decl.id.name, decl.typeAnnotation);
          } else if (decl?.type === "TSInterfaceDeclaration" && decl.id?.name) {
            localAliases.set(decl.id.name, decl.body);
          }
        }
      },
      ImportDeclaration(node) {
        if (node.source?.value !== "convex/react") return;
        for (const spec of node.specifiers ?? []) {
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported?.type === "Identifier" &&
            spec.imported.name === "useQuery"
          ) {
            convexDirectValueHooks.add(spec.local.name);
          }
        }
      },
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      ArrowFunctionExpression: checkFunction,
    };
  },
};
