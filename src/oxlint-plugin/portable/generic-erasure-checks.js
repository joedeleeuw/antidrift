import {
  getResolvedType,
  getTypeServices,
  isBroadResolvedType,
} from "../shared/type-services.js";

function isBroadTypeArgument(typeNode) {
  if (!typeNode) return false;
  if (
    typeNode.type === "TSUnknownKeyword" ||
    typeNode.type === "TSAnyKeyword"
  ) {
    return true;
  }
  if (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier" &&
    typeNode.typeName.name === "Record" &&
    typeNode.typeArguments?.params?.length === 2
  ) {
    const valueType = typeNode.typeArguments.params[1];
    return (
      valueType?.type === "TSUnknownKeyword" ||
      valueType?.type === "TSAnyKeyword"
    );
  }
  return false;
}

const KNOWN_GENERIC_CONTAINERS = new Set([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Array",
  "Promise",
  "useState",
  "useRef",
  "createContext",
]);

function calleeSimpleName(callee) {
  if (callee?.type === "Identifier") return callee.name;
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.type === "Identifier"
  ) {
    return callee.property.name;
  }
  return "";
}

export function checkGenericErasureCall(node, context) {
  const typeArgs = node.typeArguments ?? node.typeParameters;
  if (!typeArgs?.params?.length) return;
  const firstArg = typeArgs.params[0];
  if (!isBroadTypeArgument(firstArg)) return;
  const name = calleeSimpleName(node.callee);
  if (!name || KNOWN_GENERIC_CONTAINERS.has(name)) return;
  const services = getTypeServices(context.sourceCode);
  if (!services) return;
  const tsCall = services.nodeMap.get(node);
  const sig = tsCall && services.checker.getResolvedSignature(tsCall);
  const decl = sig?.declaration;
  const typeParam = decl?.typeParameters?.[0];
  if (!typeParam) return;
  const hasConcreteArgument = node.arguments.some((arg) => {
    const argType = getResolvedType(arg, context.sourceCode);
    return (
      argType &&
      !isBroadResolvedType(arg, context.sourceCode) &&
      (argType.flags & (1 | 2)) === 0 &&
      services.checker.getPropertiesOfType(argType).length > 0
    );
  });
  if (!hasConcreteArgument) return;
  context.report({
    node: firstArg,
    message: `Explicit broad type argument \`${context.sourceCode.getText(firstArg)}\` erases the concrete type inferred from '${name}(...)' arguments; omit it or pass the owning type.`,
  });
}
