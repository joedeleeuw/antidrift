import {
  isConstantCallArgument,
  isLocalFunctionBinding,
  wrapperCandidate,
} from "./function-boundary-helpers.js";
import { hasComponentBinding } from "../shared/react-component-bindings.js";
import { ruleFilename } from "../shared/rule-scope.js";
import {
  findVariable,
  functionReturnsJsx,
  isFunctionLike,
  isTestFile,
  singleReturnExpression,
  staticPropertyKey,
  staticPropertyName,
  unwrapExpression,
} from "../shared/scope.js";
import {
  getResolvedType,
  getTypeServices,
  resolvedDeclarationFiles,
  resolvedPropertyShape,
} from "../shared/type-services.js";

function collectMemberNames(members, names) {
  for (const member of members) {
    if (
      (member.type === "TSPropertySignature" ||
        member.type === "TSMethodSignature") &&
      member.key?.type === "Identifier"
    ) {
      names.add(member.key.name);
    }
  }
  return names;
}

function extractOmittedKeys(typeNode, keys = new Set()) {
  if (
    typeNode?.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier" &&
    typeNode.typeName.name === "Omit"
  ) {
    const keyArg = typeNode.typeArguments?.params?.[1];
    let parts = [];
    if (keyArg?.type === "TSUnionType") {
      parts = keyArg.types;
    } else if (keyArg) {
      parts = [keyArg];
    }
    for (const part of parts) {
      if (
        part?.type === "TSLiteralType" &&
        part.literal?.type === "Literal" &&
        typeof part.literal.value === "string"
      ) {
        keys.add(part.literal.value);
      }
    }
  }
  return keys;
}

export function collectTypePropertyNames(
  typeNode,
  typeDeclarations,
  names = new Set(),
  seen = new Set()
) {
  if (!typeNode) return names;
  if (typeNode.type === "TSTypeLiteral") {
    return collectMemberNames(typeNode.members, names);
  }
  if (typeNode.type === "TSInterfaceBody") {
    return collectMemberNames(typeNode.body, names);
  }
  if (typeNode.type === "TSIntersectionType") {
    const omittedKeys = new Set();
    for (const part of typeNode.types) {
      extractOmittedKeys(part, omittedKeys);
      collectTypePropertyNames(part, typeDeclarations, names, seen);
    }
    for (const key of omittedKeys) {
      names.delete(key);
    }
    return names;
  }
  if (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier" &&
    !seen.has(typeNode.typeName.name)
  ) {
    seen.add(typeNode.typeName.name);
    collectTypePropertyNames(
      typeDeclarations.get(typeNode.typeName.name),
      typeDeclarations,
      names,
      seen
    );
  }
  return names;
}

export function recordProgramTypeDeclarations(programNode, typeDeclarations) {
  for (const stmt of programNode.body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (decl?.type === "TSInterfaceDeclaration" && decl.id?.name) {
      typeDeclarations.set(decl.id.name, decl.body);
    } else if (decl?.type === "TSTypeAliasDeclaration" && decl.id?.name) {
      typeDeclarations.set(decl.id.name, decl.typeAnnotation);
    }
  }
}

const BAG_TYPE_NAME =
  /(?:Deps|Dependencies|Options|Opts|Params|Parameters|Args|Arguments|Input|Config|Bag|Callbacks|Handlers)$/u;
const CONFIGURATION_TYPE_NAME = /(?:Deps|Dependencies|Options|Opts|Config)$/u;
const CONFIGURATION_PARAMETER_NAME =
  /^(?:deps|dependencies|options|opts|config)$/u;
const SETTER_NAME = /^set([A-Z]\w*)$/u;

function localBagDeclaration(typeNode, typeDeclarations) {
  if (
    typeNode?.type !== "TSTypeReference" ||
    typeNode.typeName?.type !== "Identifier"
  ) {
    return null;
  }
  const name = typeNode.typeName.name;
  const declaration = typeDeclarations.get(name);
  return declaration && BAG_TYPE_NAME.test(name) ? declaration : null;
}

function objectPatternNames(pattern) {
  return pattern.properties
    .filter(
      (prop) => prop.type === "Property" && prop.key?.type === "Identifier"
    )
    .map((prop) => prop.key.name);
}

function isBagReference(typeNode, sourceCode) {
  if (
    typeNode?.type !== "TSTypeReference" ||
    typeNode.typeName?.type !== "Identifier" ||
    !BAG_TYPE_NAME.test(typeNode.typeName.name)
  ) {
    return false;
  }
  const files = sourceCode
    ? resolvedDeclarationFiles(typeNode, sourceCode)
    : [];
  return (
    files.length > 0 && files.every((file) => !file.includes("node_modules"))
  );
}

function configurationWidth(parameter, typeDeclarations, sourceCode) {
  const annotation = parameter.typeAnnotation?.typeAnnotation;
  const configuration =
    annotation?.type === "TSTypeReference"
      ? annotation.typeName.type === "Identifier" &&
        CONFIGURATION_TYPE_NAME.test(annotation.typeName.name)
      : annotation?.type === "TSTypeLiteral" &&
        parameter.type === "Identifier" &&
        CONFIGURATION_PARAMETER_NAME.test(parameter.name);
  if (!configuration) return 0;

  const localDeclaration = localBagDeclaration(annotation, typeDeclarations);
  const resolvedBag =
    !localDeclaration && isBagReference(annotation, sourceCode)
      ? resolvedPropertyShape(annotation, sourceCode)
      : null;
  if (resolvedBag) return resolvedBag.all.length;
  return collectTypePropertyNames(annotation, typeDeclarations).size;
}

function collectDestructuredKeys(pattern, keys) {
  for (const property of pattern.properties) {
    const key = staticPropertyKey(property);
    if (key === null) return false;
    keys.add(key);
  }
  return true;
}

function localConfigurationParameter(call, identifier, sourceCode) {
  if (
    call?.type !== "CallExpression" ||
    call.callee.type !== "Identifier" ||
    call.arguments.length !== 1 ||
    call.arguments[0] !== identifier
  ) {
    return null;
  }
  const binding = findVariable(sourceCode, call.callee);
  if (
    binding?.defs.length !== 1 ||
    binding.defs[0].type !== "FunctionName" ||
    binding.defs[0].node.type !== "FunctionDeclaration" ||
    binding.references.some((reference) => reference.isWrite())
  ) {
    return null;
  }
  return binding.defs[0].node.params[0] ?? null;
}

function collectConfigurationKeys(
  parameter,
  sourceCode,
  keys,
  followLocalCall
) {
  const ownerScope = sourceCode.getScope(parameter.parent);
  if (ownerScope?.set.get("arguments")?.references.length) return false;
  if (parameter.type === "ObjectPattern") {
    return collectDestructuredKeys(parameter, keys);
  }
  const binding = findVariable(sourceCode, parameter);
  if (!binding) return false;
  for (const { identifier } of binding.references) {
    const parent = identifier.parent;
    if (parent?.type === "MemberExpression" && parent.object === identifier) {
      const key = staticPropertyName(parent);
      let member = parent;
      while (unwrapExpression(member.parent) === parent) member = member.parent;
      const invocation = member.parent;
      if (!key || invocation?.callee === member || invocation?.tag === member) {
        return false;
      }
      keys.add(key);
      continue;
    }
    if (
      parent?.type === "VariableDeclarator" &&
      parent.init === identifier &&
      parent.id.type === "ObjectPattern"
    ) {
      if (!collectDestructuredKeys(parent.id, keys)) return false;
      continue;
    }
    const target = followLocalCall
      ? localConfigurationParameter(parent, identifier, sourceCode)
      : null;
    if (!target || !collectConfigurationKeys(target, sourceCode, keys, false)) {
      return false;
    }
  }
  return true;
}

function memberList(typeNode) {
  if (typeNode?.type === "TSTypeLiteral") return typeNode.members;
  return typeNode?.type === "TSInterfaceBody" ? typeNode.body : null;
}

function callbackArity(member) {
  if (member.key?.type !== "Identifier") return null;
  if (member.type === "TSMethodSignature") return member.params?.length ?? 0;
  const signature = member.typeAnnotation?.typeAnnotation;
  return signature?.type === "TSFunctionType"
    ? (signature.params?.length ?? 0)
    : null;
}

function addResolvedCallbacks(annotation, sourceCode, callbacks) {
  const services = getTypeServices(sourceCode);
  const type = services && getResolvedType(annotation, sourceCode);
  if (!type) return;
  for (const prop of services.checker.getPropertiesOfType(type) ?? []) {
    if (typeof prop?.name !== "string" || prop.name.startsWith("__")) continue;
    const propType = services.checker.getTypeOfSymbol?.(prop);
    const sigs = propType?.getCallSignatures?.() ?? [];
    if (sigs.length > 0) {
      callbacks.set(prop.name, sigs[0].parameters?.length ?? 0);
    }
  }
}

function foreignCallbacks(parameter, typeDeclarations, sourceCode) {
  const annotation = parameter.typeAnnotation?.typeAnnotation;
  const members =
    memberList(annotation) ??
    memberList(localBagDeclaration(annotation, typeDeclarations));
  const callbacks = new Map();
  if (members) {
    for (const member of members) {
      const arity = callbackArity(member);
      if (arity !== null) callbacks.set(member.key.name, arity);
    }
  } else if (isBagReference(annotation, sourceCode)) {
    addResolvedCallbacks(annotation, sourceCode, callbacks);
  } else if (
    parameter.type === "ObjectPattern" &&
    annotation?.type !== "TSTypeReference"
  ) {
    for (const name of objectPatternNames(parameter)) callbacks.set(name, null);
  }
  return callbacks;
}

function getterSetterPair(callbacks) {
  for (const [name, arity] of callbacks) {
    const stem = SETTER_NAME.exec(name)?.[1];
    if (!stem || (arity !== null && arity !== 1)) continue;
    const getter = [
      `get${stem}`,
      `${stem[0].toLowerCase()}${stem.slice(1)}`,
    ].find(
      (candidate) =>
        callbacks.has(candidate) && (callbacks.get(candidate) ?? 0) === 0
    );
    if (getter) return [getter, name];
  }
  return null;
}

function reportForeignCallbacks(parameter, typeDeclarations, context) {
  const callbacks = foreignCallbacks(
    parameter,
    typeDeclarations,
    context.sourceCode
  );
  const names = [...callbacks.keys()];
  const setters = names.filter((name) => /^set[A-Z]/u.test(name));
  const getters = names.filter((name) => /^get[A-Z]/u.test(name));
  if (
    names.length >= 3 &&
    (setters.length >= 3 || (setters.length >= 2 && getters.length >= 1))
  ) {
    const sample = [...setters, ...getters].slice(0, 4).join(", ");
    context.report({
      node: parameter,
      message: `Parameter bag accepts multiple foreign state callbacks (${sample}); return a state transition value or move the logic into the state owner.`,
    });
    return;
  }
  const pair = getterSetterPair(callbacks);
  if (pair) {
    context.report({
      node: parameter,
      message: `Parameter bag passes a foreign getter/setter pair (${pair.join(", ")}); return a state transition value or move the logic into the state owner.`,
    });
  }
}

function isDirectlyForwarded(sourceCode, parameter, call) {
  if (parameter.type !== "Identifier") return false;
  const binding = findVariable(sourceCode, parameter);
  if (!binding || binding.references.length !== 1) return false;
  const identifier = binding.references[0].identifier;
  return identifier?.parent === call && call.arguments.includes(identifier);
}

function unwrapForwardingExpression(expression) {
  const unwrapped = unwrapExpression(expression);
  return unwrapped?.type === "AwaitExpression"
    ? unwrapExpression(unwrapped.argument)
    : unwrapped;
}

function forwardingBodyExpression(body) {
  if (body.type !== "BlockStatement") return body;
  const [first, second] = body.body;
  if (body.body.length === 1) {
    if (first.type === "ReturnStatement") return first.argument;
    if (first.type === "ExpressionStatement") return first.expression;
  }
  if (
    body.body.length !== 2 ||
    first.type !== "VariableDeclaration" ||
    first.declarations.length !== 1 ||
    second.type !== "ReturnStatement"
  ) {
    return null;
  }
  const [binding] = first.declarations;
  const returned = unwrapForwardingExpression(second.argument);
  return binding.id.type === "Identifier" &&
    returned?.type === "Identifier" &&
    returned.name === binding.id.name
    ? binding.init
    : null;
}

function positionalForwardingCall(owner, sourceCode) {
  const call = unwrapForwardingExpression(forwardingBodyExpression(owner.body));
  if (
    call?.type !== "CallExpression" ||
    call.arguments.length < 2 ||
    call.callee.type !== "Identifier" ||
    !isLocalFunctionBinding(call.callee, sourceCode)
  ) {
    return null;
  }
  const parameterNames = new Set(
    owner.params.flatMap((parameter) => {
      let binding = parameter;
      if (parameter.type === "AssignmentPattern") binding = parameter.left;
      if (parameter.type === "RestElement") binding = parameter.argument;
      return binding.type === "Identifier" ? [binding.name] : [];
    })
  );
  const forwardsArguments = call.arguments.every((argument) => {
    const forwarded = unwrapExpression(
      argument.type === "SpreadElement" ? argument.argument : argument
    );
    return (
      (forwarded?.type === "Identifier" &&
        parameterNames.has(forwarded.name)) ||
      isConstantCallArgument(argument)
    );
  });
  return forwardsArguments ? call : null;
}

function hasRenderedChild(child) {
  if (child.type === "JSXText") {
    return /\S/u.test(child.value) || !/[\r\n]/u.test(child.value);
  }
  return (
    child.type !== "JSXExpressionContainer" ||
    child.expression.type !== "JSXEmptyExpression"
  );
}

function jsxAliasBindings(parameter, sourceCode) {
  const bindings = new Map();
  for (const prop of parameter.properties) {
    const name = staticPropertyKey(prop);
    if (!name || name === "key" || prop.value.type !== "Identifier") {
      return null;
    }
    const binding = findVariable(sourceCode, prop.value);
    if (binding?.references.length !== 1) return null;
    bindings.set(name, {
      node: prop.value,
      reference: binding.references[0].identifier,
    });
  }
  return bindings;
}

function forwardedJsxProps(sourceCode, parameter, owner) {
  if (
    parameter.type !== "ObjectPattern" ||
    owner.params.length !== 1 ||
    owner.async ||
    owner.generator
  ) {
    return [];
  }
  const root = singleReturnExpression(owner.body);
  if (root?.type !== "JSXElement" || !hasComponentBinding(sourceCode, owner)) {
    return [];
  }
  const { name: target, attributes } = root.openingElement;
  if (
    target.type !== "JSXIdentifier" ||
    !isLocalFunctionBinding(target, sourceCode)
  ) {
    return [];
  }

  const bindings = jsxAliasBindings(parameter, sourceCode);
  if (!bindings) return [];
  const hits = [];
  for (const attr of attributes) {
    if (attr.type !== "JSXAttribute" || attr.name.type !== "JSXIdentifier") {
      return [];
    }
    const name = attr.name.name;
    const forwarded = bindings.get(name);
    if (
      !forwarded ||
      attr.value?.type !== "JSXExpressionContainer" ||
      attr.value.expression !== forwarded.reference
    ) {
      return [];
    }
    hits.push({ node: forwarded.node, name, callee: target.name });
    bindings.delete(name);
  }

  const children = root.children.filter(hasRenderedChild);
  if (bindings.size === 0) return children.length === 0 ? hits : [];
  const [child] = children;
  return bindings.size === 1 &&
    children.length === 1 &&
    child.type === "JSXExpressionContainer" &&
    bindings.get("children")?.reference === child.expression
    ? hits
    : [];
}

function memberExtraction(sourceCode, parameter, call) {
  if (parameter.type !== "Identifier" || call?.type !== "CallExpression") {
    return null;
  }
  const references = findVariable(sourceCode, parameter)?.references ?? [];
  if (references.length < 2) return null;
  const members = references.map((reference) => reference.identifier.parent);
  const extracted = members.every(
    (member, index) =>
      member?.type === "MemberExpression" &&
      !member.computed &&
      member.object === references[index].identifier &&
      member.parent === call &&
      call.arguments.includes(member)
  );
  if (
    !extracted ||
    call.callee?.type !== "Identifier" ||
    !isLocalFunctionBinding(call.callee, sourceCode) ||
    findVariable(sourceCode, call.callee)?.defs?.[0]?.type === "Parameter"
  ) {
    return null;
  }
  const properties = new Set(members.map((member) => member.property.name));
  return properties.size >= 2
    ? { callee: call.callee.name, members: [...properties].join(", ") }
    : null;
}

function mutatorClosureTarget(property, sourceCode) {
  const closure = unwrapExpression(property.value);
  if (
    property.type !== "Property" ||
    property.computed ||
    property.key?.type !== "Identifier" ||
    property.key.name === "set" ||
    !isFunctionLike(closure) ||
    closure.params[0]?.type !== "Identifier"
  ) {
    return null;
  }
  const statement =
    closure.body.type === "BlockStatement" && closure.body.body.length === 1
      ? closure.body.body[0]
      : null;
  const assignment = unwrapExpression(
    closure.body.type === "BlockStatement"
      ? statement?.type === "ExpressionStatement" && statement.expression
      : closure.body
  );
  const parameterName = closure.params[0].name;
  if (
    assignment?.type !== "AssignmentExpression" ||
    assignment.operator !== "=" ||
    unwrapExpression(assignment.right)?.type !== "Identifier" ||
    unwrapExpression(assignment.right).name !== parameterName ||
    staticPropertyName(assignment.left) === "current"
  ) {
    return null;
  }
  return isCapturedTarget(assignment.left, closure, sourceCode)
    ? sourceCode.getText(assignment.left)
    : null;
}

function isCapturedTarget(target, closure, sourceCode) {
  const parameterName = closure.params[0].name;
  let root = target;
  while (root?.type === "MemberExpression") root = root.object;
  if (root?.type === "ThisExpression") return target !== root;
  if (root?.type !== "Identifier" || root.name === parameterName) return false;
  const binding = findVariable(sourceCode, root);
  return Boolean(binding) && binding.scope.block !== closure;
}

function checkMutatorClosures(node, context) {
  for (const argument of node.arguments) {
    if (argument.type !== "ObjectExpression") continue;
    for (const property of argument.properties) {
      const target = mutatorClosureTarget(property, context.sourceCode);
      if (!target) continue;
      context.report({
        node: property,
        message: `Call-site closure '${property.key.name}' only writes its argument into captured '${target}'; return the value from the callee or let the state owner subscribe instead.`,
      });
    }
  }
}

function checkParameterBags(node, typeDeclarations, context) {
  if (functionReturnsJsx(node)) return;
  const max = context.options[0]?.max ?? 10;
  const parent = node.parent;
  const inlineCallback =
    parent?.type === "CallExpression" && parent.arguments.includes(node);
  const forwardingCall = inlineCallback
    ? null
    : unwrapForwardingExpression(forwardingBodyExpression(node.body));
  for (const parameter of node.params) {
    const width = configurationWidth(
      parameter,
      typeDeclarations,
      context.sourceCode
    );
    const keys = new Set();
    if (
      width > max &&
      collectConfigurationKeys(parameter, context.sourceCode, keys, true) &&
      keys.size > 0 &&
      keys.size <= max
    ) {
      context.report({
        node: parameter,
        message: `Configuration parameter accepts ${width} properties but uses only ${keys.size} (max ${max}). Narrow the parameter to the fields this function needs.`,
      });
    }
    reportForeignCallbacks(parameter, typeDeclarations, context);
    const extraction = memberExtraction(
      context.sourceCode,
      parameter,
      forwardingCall
    );
    if (extraction) {
      context.report({
        node: parameter,
        messageId: "memberExtraction",
        data: { name: parameter.name, ...extraction },
      });
    }
  }
}

const GENERIC_ITEM_PROP_RE = /^(?:value|item|option|row|entry)$/u;
const NON_CONTRACT_JSX_ATTR_RE = /^(?:key|ref|extraData|testID|data-|aria-)/u;
const SCALAR_COLLECTION_METRIC_RE = /^(?:length|size)$/u;

function checkParentAndSliceJsxProps(openingNode, context) {
  const attrs = (openingNode.attributes ?? []).filter(
    (attr) =>
      attr.type === "JSXAttribute" &&
      attr.name?.type === "JSXIdentifier" &&
      !NON_CONTRACT_JSX_ATTR_RE.test(attr.name.name) &&
      attr.value?.type === "JSXExpressionContainer"
  );
  if (attrs.length < 2) return;
  const wholeRefs = new Map();
  for (const attr of attrs) {
    const expr = unwrapExpression(attr.value.expression);
    if (expr?.type === "Identifier") {
      wholeRefs.set(expr.name, attr.name.name);
    }
  }
  if (wholeRefs.size === 0) return;
  for (const attr of attrs) {
    const expr = unwrapExpression(attr.value.expression);
    if (
      expr?.type !== "MemberExpression" ||
      expr.computed ||
      expr.object?.type !== "Identifier" ||
      expr.property?.type !== "Identifier" ||
      SCALAR_COLLECTION_METRIC_RE.test(expr.property.name)
    ) {
      continue;
    }
    const wholeProp = wholeRefs.get(expr.object.name);
    if (!wholeProp) continue;
    if (
      GENERIC_ITEM_PROP_RE.test(wholeProp) &&
      attr.name.name !== expr.property.name
    ) {
      continue;
    }
    context.report({
      node: attr,
      message: `JSX element passes both whole '${expr.object.name}' (as '${wholeProp}') and its slice '${expr.object.name}.${expr.property.name}' (as '${attr.name.name}'); pass either the narrow slice props or the single owner object.`,
    });
  }
}

export function passThroughVisitors(context) {
  const sourceCode = context.sourceCode;
  const typeDeclarations = new Map();
  const isTest = isTestFile(ruleFilename(context));

  function checkFunction(node) {
    const candidate = wrapperCandidate(node, sourceCode);
    const forwardingCall =
      node.params.length >= 4 && (!candidate || candidate.exported)
        ? positionalForwardingCall(node, sourceCode)
        : null;
    if (forwardingCall) {
      for (const parameter of node.params) {
        if (isDirectlyForwarded(sourceCode, parameter, forwardingCall)) {
          context.report({
            node: parameter,
            messageId: "passThrough",
            data: { name: parameter.name, callee: forwardingCall.callee.name },
          });
        }
      }
    }
    if (!isTest) {
      for (const parameter of node.params) {
        for (const jsxForward of forwardedJsxProps(
          sourceCode,
          parameter,
          node
        )) {
          context.report({
            node: jsxForward.node,
            messageId: "passThrough",
            data: { name: jsxForward.name, callee: jsxForward.callee },
          });
        }
      }
      checkParameterBags(node, typeDeclarations, context);
    }
  }

  return {
    Program(node) {
      recordProgramTypeDeclarations(node, typeDeclarations);
    },
    FunctionDeclaration: checkFunction,
    FunctionExpression: checkFunction,
    ArrowFunctionExpression: checkFunction,
    CallExpression(node) {
      if (!isTest) checkMutatorClosures(node, context);
    },
    JSXOpeningElement(node) {
      if (!isTest) checkParentAndSliceJsxProps(node, context);
    },
  };
}
