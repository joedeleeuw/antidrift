import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import {
  findVariable,
  staticPropertyKey,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";
import {
  getResolvedType,
  getTypeServices,
  isBroadResolvedType,
} from "../shared/type-services.js";
import { findDescendant, isMemberAccess } from "./ast.js";
import { rootIdentifier } from "./static-resolution.js";

const SCOPE_SCHEMA = [
  { type: "object", properties: scopeProperties, additionalProperties: false },
];

const CONVEX_BUILDER =
  /^(?:query|mutation|action|internal(?:Query|Mutation|Action))$/u;

class ConvexRegistrations {
  constructor(context) {
    this.context = context;
    this.sourceCode = this.context.sourceCode;
    this.convexBindings = new Set();
  }
  resolveRegistration = (argNode) => {
    const expr = unwrapExpression(argNode);
    if (expr?.type === "ObjectExpression") return expr;
    if (expr?.type === "Identifier") {
      const binding = findVariable(this.sourceCode, expr);
      const init = unwrapExpression(binding?.defs?.[0]?.node?.init);
      if (init?.type === "ObjectExpression") return init;
    }
    return null;
  };

  containsVAny = (node) =>
    findDescendant(
      node,
      (candidate) =>
        candidate.type === "CallExpression" &&
        isMemberAccess(candidate.callee, "v", "any")
    ) !== null;

  visitImportDeclaration = (node) => {
    const src = node.source?.value;
    if (typeof src !== "string" || !src.includes("_generated/server")) {
      return;
    }
    for (const spec of node.specifiers ?? []) {
      if (
        spec.type === "ImportSpecifier" &&
        spec.imported?.type === "Identifier" &&
        CONVEX_BUILDER.test(spec.imported.name)
      ) {
        this.convexBindings.add(spec.local.name);
      }
    }
  };

  visitCallExpression = (node) => {
    if (
      node.callee?.type !== "Identifier" ||
      !this.convexBindings.has(node.callee.name)
    ) {
      return;
    }
    const definition = findVariable(this.sourceCode, node.callee)?.defs?.[0];
    if (definition && definition.type !== "ImportBinding") return;
    const config = this.resolveRegistration(node.arguments[0]);
    if (!config) return;
    let effectiveReturns = null;
    let hasUnresolvedSpread = false;
    for (const prop of config.properties) {
      if (prop.type === "SpreadElement") {
        hasUnresolvedSpread = true;
        effectiveReturns = null;
      } else if (staticPropertyKey(prop) === "returns") {
        hasUnresolvedSpread = false;
        effectiveReturns = prop;
      }
    }
    if (!effectiveReturns) {
      if (hasUnresolvedSpread) return;
      this.context.report({
        node,
        message: `Convex ${node.callee.name} registration is missing a 'returns' validator.`,
      });
      return;
    }
    if (this.containsVAny(effectiveReturns.value)) {
      this.context.report({
        node: effectiveReturns.value,
        message:
          "Convex 'returns' validator uses `v.any()`, erasing the return contract; declare the exact validator shape.",
      });
    }
  };
  listeners() {
    return {
      ImportDeclaration: this.visitImportDeclaration,
      CallExpression: this.visitCallExpression,
    };
  }
}

export const requireConvexReturnValidatorRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Convex function registrations (`query`, `mutation`, `action`, `internal*`) to declare an explicit `returns` validator without `v.any()`.",
    },
    schema: SCOPE_SCHEMA,
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    return new ConvexRegistrations(context).listeners();
  },
};

const OWNED_PACKAGES =
  /^(?:convex\/react|@trpc\/|@tanstack\/react-query|swr|@apollo\/client|urql|@reduxjs\/toolkit\/query|kysely|drizzle-orm)/u;
const INFERRED_QUERY_HOOK = /^use(?:Suspense|Infinite)?Query$/u;
const OWNED_HOOK =
  /^use(?:[A-Z]\w*)?(?:Query|Queries|PaginatedQuery|InfiniteQuery|LazyQuery|Mutation|SWR)$/u;
const TRPC_HOOK =
  /^use(?:(?:Suspense|Infinite|Lazy)?Query|Queries|Mutation|Subscription)$/u;
const TRPC_ROOT = /^(?:trpc|api)$/u;

function hasConcreteAstReturnType(fnOrIdent, sourceCode) {
  const expr = unwrapExpression(fnOrIdent);
  const decl =
    expr?.type === "Identifier"
      ? findVariable(sourceCode, expr)?.defs?.[0]?.node
      : expr;
  const ann = decl?.returnType?.typeAnnotation;
  if (!ann) return false;
  return (
    ann.type !== "TSAnyKeyword" &&
    ann.type !== "TSUnknownKeyword" &&
    ann.type !== "TSNeverKeyword"
  );
}

function fnReturnsConcreteType(fnNode, sourceCode) {
  if (!fnNode) return false;
  const services = getTypeServices(sourceCode);
  const signature = getResolvedType(
    fnNode,
    sourceCode
  )?.getCallSignatures?.()[0];
  if (!services || !signature) {
    return hasConcreteAstReturnType(fnNode, sourceCode);
  }
  if (isBroadResolvedType(fnNode, sourceCode)) {
    return false;
  }
  const returned = services.checker.getReturnTypeOfSignature(signature);
  const awaited = services.checker.getAwaitedType?.(returned) ?? returned;
  const text = services.checker.typeToString(awaited);
  return (
    text !== "any" &&
    text !== "unknown" &&
    text !== "never" &&
    text !== "never[]"
  );
}

function queryFnReturnsConcreteType(options, sourceCode) {
  const queryFn = options?.properties?.find(
    (property) => staticPropertyKey(property) === "queryFn"
  );
  return fnReturnsConcreteType(queryFn?.value, sourceCode);
}

function mutationRegistrationSuppliesType(node, options, sourceCode) {
  const mutationFn = options?.properties?.find(
    (property) => staticPropertyKey(property) === "mutationFn"
  );
  if (
    options?.type !== "ObjectExpression" ||
    !fnReturnsConcreteType(mutationFn?.value, sourceCode)
  ) {
    return false;
  }
  const typeArgs = node.typeArguments ?? node.typeParameters;
  if (typeArgs.params.length < 3) return true;
  const expression = unwrapExpression(mutationFn.value);
  const declaration =
    expression?.type === "Identifier"
      ? findVariable(sourceCode, expression)?.defs?.[0]?.node
      : expression;
  const mutationFunction =
    declaration?.type === "VariableDeclarator"
      ? unwrapExpression(declaration.init)
      : declaration;
  return (mutationFunction?.params ?? []).every(
    (parameter) => parameter.typeAnnotation
  );
}

function isTrpcRoot(identifier, sourceCode) {
  if (!identifier) return false;
  if (TRPC_ROOT.test(identifier.name)) return true;
  const definition = findVariable(sourceCode, identifier)?.defs?.[0];
  const source = definition?.parent?.source?.value;
  const init = unwrapExpression(definition?.node?.init);
  return (
    (typeof source === "string" && /trpc/iu.test(source)) ||
    (init?.type === "CallExpression" &&
      (init.callee?.name ?? "").startsWith("createTRPC"))
  );
}

function ownedApiCallee(node, importedHooks, sourceCode) {
  const callee = node.callee;
  const options = unwrapExpression(node.arguments[0]);
  if (callee?.type === "Identifier" && importedHooks.has(callee.name)) {
    const importedName = importedHooks.get(callee.name);
    if (importedName === "useSWR") {
      return fnReturnsConcreteType(node.arguments[1], sourceCode)
        ? callee.name
        : null;
    }
    if (importedName === "useMutation") {
      return mutationRegistrationSuppliesType(node, options, sourceCode)
        ? callee.name
        : null;
    }
    const inlineQuery =
      INFERRED_QUERY_HOOK.test(importedName) &&
      options?.type === "ObjectExpression";
    return !inlineQuery || queryFnReturnsConcreteType(options, sourceCode)
      ? callee.name
      : null;
  }
  if (
    callee?.type === "Identifier" &&
    OWNED_HOOK.test(callee.name) &&
    queryFnReturnsConcreteType(options, sourceCode)
  ) {
    return callee.name;
  }
  const method = staticPropertyName(callee);
  if (TRPC_HOOK.test(method)) {
    return isTrpcRoot(rootIdentifier(callee), sourceCode) ? method : null;
  }
  return method === "getQueryData" && staticPropertyName(options) === "queryKey"
    ? method
    : null;
}

function importedHookName(spec) {
  if (spec.type === "ImportSpecifier" && spec.imported?.type === "Identifier") {
    return spec.imported.name;
  }
  return spec.type === "ImportDefaultSpecifier" ? spec.local.name : "";
}

export const noExplicitTypeArgumentsOnOwnedApiRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow explicit type arguments `<T>` on typed query/mutation hooks and query-key reads that already infer their contract from the registration.",
    },
    schema: SCOPE_SCHEMA,
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    const importedHooks = new Map();
    return {
      ImportDeclaration(node) {
        const src = node.source?.value;
        if (typeof src !== "string" || !OWNED_PACKAGES.test(src)) return;
        for (const spec of node.specifiers ?? []) {
          const importedName = importedHookName(spec);
          if (OWNED_HOOK.test(importedName)) {
            importedHooks.set(spec.local.name, importedName);
          }
        }
      },
      CallExpression(node) {
        const typeArgs = node.typeArguments ?? node.typeParameters;
        if (!typeArgs?.params?.length) return;
        const name = ownedApiCallee(node, importedHooks, context.sourceCode);
        if (!name) return;
        context.report({
          node: typeArgs,
          message: `Do not pass explicit type arguments to '${name}'; let the owned query/mutation registration supply the type.`,
        });
      },
    };
  },
};
