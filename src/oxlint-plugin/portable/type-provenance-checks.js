import { ruleFilename } from "../shared/rule-scope.js";
import { findVariable } from "../shared/scope.js";
import { resolvedDeclarationFiles } from "../shared/type-services.js";

const JSX_FILE_RE = /\.[cm]?[jt]sx$/u;
const UI_MODULE_RE = /(?:^|\/)(?:components|ui|widgets)\//u;
const TRANSPORT_UTILITY_RE = /^(?:FunctionReturnType|FunctionArgs)$/u;
const STORAGE_ROW_NAME_RE = /^(?:Stored[A-Z]\w*Row|[A-Z]\w*DbRow)$/u;

function typeReferenceName(node) {
  if (node?.type !== "TSTypeReference") return "";
  if (node.typeName?.type === "Identifier") return node.typeName.name;
  return node.typeName?.right?.name ?? "";
}

function resolvesToUiModule(typeNode, sourceCode) {
  const declFiles = resolvedDeclarationFiles(typeNode, sourceCode);
  if (
    declFiles.some((file) => JSX_FILE_RE.test(file) || UI_MODULE_RE.test(file))
  ) {
    return true;
  }
  const ident =
    typeNode?.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier"
      ? typeNode.typeName
      : null;
  if (!ident) return false;
  const def = findVariable(sourceCode, ident)?.defs?.[0];
  const importSource = def?.parent?.source?.value;
  return (
    def?.type === "ImportBinding" &&
    typeof importSource === "string" &&
    (JSX_FILE_RE.test(importSource) || UI_MODULE_RE.test(importSource))
  );
}

const NULLISH_TYPE_NODES = new Set([
  "TSNullKeyword",
  "TSUndefinedKeyword",
  "TSVoidKeyword",
]);

function propertySignatureName(node) {
  if (node.computed) return null;
  if (node.key?.type === "Identifier") return node.key.name;
  return node.key?.type === "Literal" && typeof node.key.value === "string"
    ? node.key.value
    : null;
}

function unionHasAlternativeVariant(unionNode, ownBranch) {
  return (unionNode.types ?? []).some(
    (branch) => branch !== ownBranch && !NULLISH_TYPE_NODES.has(branch.type)
  );
}

function omitTypeOmitsKey(typeNode, propName) {
  if (
    typeNode?.type !== "TSTypeReference" ||
    typeReferenceName(typeNode) !== "Omit"
  ) {
    return false;
  }
  const keyArg = typeNode.typeArguments?.params?.[1];
  const parts = keyArg?.type === "TSUnionType" ? keyArg.types : [keyArg];
  return parts.some(
    (part) =>
      part?.type === "TSLiteralType" &&
      part.literal?.type === "Literal" &&
      part.literal.value === propName
  );
}

function isNegativeOmitProperty(node) {
  const propName = propertySignatureName(node);
  if (!propName || node.parent?.type !== "TSTypeLiteral") return false;
  let cur = node.parent;
  while (cur.parent?.type === "TSParenthesizedType") cur = cur.parent;
  if (cur.parent?.type !== "TSIntersectionType") return false;
  return (cur.parent.types ?? []).some(
    (sibling) => sibling !== cur && omitTypeOmitsKey(sibling, propName)
  );
}

function isInsideMutuallyExclusiveType(node) {
  let prev = node;
  for (let cur = node.parent; cur; prev = cur, cur = cur.parent) {
    if (cur.type === "TSUnionType") {
      return unionHasAlternativeVariant(cur, prev);
    }
    if (cur.type === "TSConditionalType") {
      return cur.trueType === prev || cur.falseType === prev;
    }
    if (
      cur.type !== "TSTypeLiteral" &&
      cur.type !== "TSIntersectionType" &&
      cur.type !== "TSParenthesizedType" &&
      cur.type !== "TSTypeAnnotation" &&
      cur.type !== "TSPropertySignature"
    ) {
      return false;
    }
  }
  return false;
}

function enclosingDeclaredTypeName(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (
      (cur.type === "TSInterfaceDeclaration" ||
        cur.type === "TSTypeAliasDeclaration") &&
      cur.id?.type === "Identifier"
    ) {
      return cur.id;
    }
    if (
      cur.type !== "TSTypeLiteral" &&
      cur.type !== "TSInterfaceBody" &&
      cur.type !== "TSIntersectionType" &&
      cur.type !== "TSParenthesizedType" &&
      cur.type !== "TSTypeAnnotation" &&
      cur.type !== "TSPropertySignature"
    ) {
      return null;
    }
  }
  return null;
}

function isNamedTypeUsedInUnion(nameNode, sourceCode) {
  if (!nameNode) return false;
  const binding = findVariable(sourceCode, nameNode);
  if (!binding) return false;
  return binding.references.some((ref) => {
    if (ref.identifier === nameNode) return false;
    let prev = ref.identifier;
    for (let cur = ref.identifier.parent; cur; prev = cur, cur = cur.parent) {
      if (cur.type === "TSUnionType") {
        return unionHasAlternativeVariant(cur, prev);
      }
      if (cur.type === "TSConditionalType") {
        return cur.trueType === prev || cur.falseType === prev;
      }
      if (
        cur.type !== "TSTypeReference" &&
        cur.type !== "TSIntersectionType" &&
        cur.type !== "TSParenthesizedType"
      ) {
        return false;
      }
    }
    return false;
  });
}

export function checkOptionalNeverProperty(node, context) {
  if (
    !node.optional ||
    node.typeAnnotation?.typeAnnotation?.type !== "TSNeverKeyword"
  ) {
    return;
  }
  if (isNegativeOmitProperty(node) || isInsideMutuallyExclusiveType(node)) {
    return;
  }
  const ownerId = enclosingDeclaredTypeName(node);
  if (isNamedTypeUsedInUnion(ownerId, context.sourceCode)) return;
  context.report({
    node,
    message:
      "Do not use `prop?: never` tombstone properties on standalone contracts; remove the field, pair with `Omit<Base, ...>`, or model mutually exclusive variants in a union.",
  });
}

export function checkTypeReferenceProvenance(node, context) {
  const filename = ruleFilename(context);
  const name = typeReferenceName(node);
  if (!name) return;

  if (JSX_FILE_RE.test(filename)) {
    if (TRANSPORT_UTILITY_RE.test(name)) {
      context.report({
        node,
        message: `Do not derive view types in JSX via \`${name}<...>\`; import a named domain/view projection from the data owner.`,
      });
      return;
    }
    if (
      name === "Awaited" &&
      typeReferenceName(node.typeArguments?.params?.[0]) === "ReturnType"
    ) {
      context.report({
        node,
        message:
          "Do not derive view types in JSX via `Awaited<ReturnType<...>>`; export a named domain contract from the owning data module.",
      });
      return;
    }
    if (STORAGE_ROW_NAME_RE.test(name)) {
      context.report({
        node,
        message: `View component references storage-row type '${name}' directly; map database rows into a domain view projection before rendering.`,
      });
    }
    return;
  }

  if (
    (name === "Pick" || name === "Omit") &&
    node.typeArguments?.params?.[0] &&
    resolvesToUiModule(node.typeArguments.params[0], context.sourceCode)
  ) {
    context.report({
      node,
      message: `Core non-JSX module derives a contract via \`${name}<...>\` from a UI/TSX module; move the shared domain type into a core/contracts module.`,
    });
  }
}

export function checkIndexedAccessProvenance(node, context) {
  const filename = ruleFilename(context);
  if (JSX_FILE_RE.test(filename)) return;
  if (resolvesToUiModule(node.objectType, context.sourceCode)) {
    context.report({
      node,
      message:
        "Core non-JSX module indexes into a type owned by a UI/TSX module; move the shared domain type into a core/contracts module.",
    });
  }
}
