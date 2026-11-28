import { isIdentifier } from "./ast.js";

const unwrapReadonlyType = (typeNode) => {
  if (
    typeNode?.type === "TSTypeReference" &&
    isIdentifier(typeNode.typeName, "Readonly")
  ) {
    return typeNode.typeArguments?.params?.at(0) ?? null;
  }
  return typeNode;
};

const isBroadEntryType = (typeNode) => {
  const unwrapped = unwrapReadonlyType(typeNode);
  if (!unwrapped) return false;
  if (
    unwrapped.type === "TSUnknownKeyword" ||
    unwrapped.type === "TSAnyKeyword" ||
    unwrapped.type === "TSObjectKeyword"
  ) {
    return true;
  }
  return unwrapped.type === "TSTypeLiteral" && unwrapped.members.length === 0;
};

const isOpenIndexKeyType = (typeNode) => {
  const unwrapped = unwrapReadonlyType(typeNode);
  if (!unwrapped) return false;
  if (
    unwrapped.type === "TSStringKeyword" ||
    unwrapped.type === "TSNumberKeyword" ||
    unwrapped.type === "TSSymbolKeyword"
  ) {
    return true;
  }
  if (
    unwrapped.type === "TSTypeReference" &&
    isIdentifier(unwrapped.typeName, "PropertyKey")
  ) {
    return true;
  }
  return (
    unwrapped.type === "TSUnionType" &&
    unwrapped.types.length > 0 &&
    unwrapped.types.every(isOpenIndexKeyType)
  );
};

const classifyRecordSatisfies = (typeNode) => {
  const outer = unwrapReadonlyType(typeNode);
  if (
    outer?.type === "TSTypeReference" &&
    isIdentifier(outer.typeName, "Partial")
  ) {
    const inner = unwrapReadonlyType(
      outer.typeArguments?.params?.at(0) ?? null
    );
    if (
      inner?.type === "TSTypeReference" &&
      isIdentifier(inner.typeName, "Record")
    ) {
      const typeArguments = inner.typeArguments?.params ?? [];
      if (typeArguments.length === 2 && isBroadEntryType(typeArguments[1])) {
        return "noBroadValueRecordSatisfies";
      }
      if (typeArguments.length === 2 && !isOpenIndexKeyType(typeArguments[0])) {
        return "noPartialRecordSatisfies";
      }
      return null;
    }
  }
  if (
    outer?.type === "TSTypeReference" &&
    isIdentifier(outer.typeName, "Record")
  ) {
    const typeArguments = outer.typeArguments?.params ?? [];
    if (typeArguments.length === 2 && isBroadEntryType(typeArguments[1])) {
      return "noBroadValueRecordSatisfies";
    }
  }
  return null;
};

const isObjectLiteralExpression = (node) => {
  if (node?.type === "ObjectExpression") {
    return true;
  }
  if (
    node?.type === "TSAsExpression" &&
    node.typeAnnotation?.type === "TSTypeReference" &&
    isIdentifier(node.typeAnnotation.typeName, "const")
  ) {
    return isObjectLiteralExpression(node.expression);
  }
  return false;
};

export const recordSatisfiesErasureMessages = {
  noPartialRecordSatisfies:
    "Don't pin an object literal with `satisfies Partial<Record<ClosedKey, V>>` — Partial cancels the totality check `satisfies` would otherwise enforce, so a union member can silently fall through. Make the record total (explicit value or `null` per member) or narrow the key union.",
  noBroadValueRecordSatisfies:
    "Don't pin an object literal with `satisfies Record<K, unknown | any | object | {}>` — an erased value type hides malformed entries; specify the concrete entry contract.",
};

export function checkRecordSatisfiesErasure(node, context) {
  if (!isObjectLiteralExpression(node.expression)) {
    return;
  }
  const messageId = classifyRecordSatisfies(node.typeAnnotation);
  if (!messageId) return;
  context.report({ node, messageId });
}
