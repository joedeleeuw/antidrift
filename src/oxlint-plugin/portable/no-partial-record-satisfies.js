import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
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
      return "noPartialRecordSatisfies";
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
      noPartialRecordSatisfies:
        "Don't pin an object literal with `satisfies Partial<Record<...>>` " +
        "— Partial cancels the totality check satisfies would otherwise " +
        "give you, so a union member can silently fall through. Make the " +
        "record total (explicit 'none'/false/null per member), narrow the " +
        "key union, or add an eslint-disable naming what absence means " +
        "for genuinely sparse data.",
      noBroadValueRecordSatisfies:
        "Don't pin an object literal with `satisfies Record<K, unknown | any | object | {}>` — an erased value type hides malformed entries; specify the concrete entry contract.",
    },
  },
  create(context) {
    if (!isRuleFile(context)) return {};

    return {
      TSSatisfiesExpression(node) {
        if (!isObjectLiteralExpression(node.expression)) {
          return;
        }
        const messageId = classifyRecordSatisfies(node.typeAnnotation);
        if (!messageId) return;
        context.report({ node, messageId });
      },
    };
  },
};
