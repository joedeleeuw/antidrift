import { isExposedOutsideProgram } from "../shared/module-exposure.js";
import {
  isMemberDispatchClosed,
  programIndex,
  programReferences,
  rootSymbols,
} from "../shared/program-references.js";
import { isFunctionLike, unwrapExpression } from "../shared/scope.js";
import { getTypeServices, getTypeScript } from "../shared/type-services.js";

const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);
const NEUTRAL_REFERENCE = "neutral";

function wrapperName(callee) {
  if (callee?.type === "Identifier") return callee.name;
  return callee?.type === "MemberExpression" && !callee.computed
    ? callee.property.name
    : null;
}

function declaredFunction(init) {
  const expression = unwrapExpression(init);
  if (isFunctionLike(expression)) return { fn: expression, wrapped: false };
  const [first] = expression?.arguments ?? [];
  return expression?.type === "CallExpression" &&
    COMPONENT_WRAPPERS.has(wrapperName(expression.callee)) &&
    isFunctionLike(first)
    ? { fn: first, wrapped: true }
    : null;
}

function classMethodCandidates(classNode) {
  if (!classNode.id || classNode.superClass || classNode.implements?.length) {
    return [];
  }
  return classNode.body.body
    .filter(
      (member) =>
        member.type === "MethodDefinition" &&
        member.kind === "method" &&
        !member.computed &&
        member.key.type === "Identifier"
    )
    .map((member) => ({
      nameNode: member.key,
      exportNode: classNode.id,
      fn: member.value,
      wrapped: false,
    }));
}

function statementCandidates(statement) {
  const declaration =
    statement.type === "ExportNamedDeclaration"
      ? statement.declaration
      : statement;
  if (declaration?.type === "FunctionDeclaration" && declaration.id) {
    const nameNode = declaration.id;
    return [
      { nameNode, exportNode: nameNode, fn: declaration, wrapped: false },
    ];
  }
  if (declaration?.type === "ClassDeclaration") {
    return classMethodCandidates(declaration);
  }
  if (declaration?.type !== "VariableDeclaration") return [];
  return declaration.declarations.flatMap((declarator) => {
    const declared =
      declarator.id.type === "Identifier" && !declarator.id.typeAnnotation
        ? declaredFunction(declarator.init)
        : null;
    return declared
      ? [{ nameNode: declarator.id, exportNode: declarator.id, ...declared }]
      : [];
  });
}

function moduleExports(tsSourceFile, checker) {
  const moduleSymbol = checker.getSymbolAtLocation(tsSourceFile);
  const named = new Set();
  let defaultExport = null;
  for (const exported of moduleSymbol
    ? checker.getExportsOfModule(moduleSymbol)
    : []) {
    for (const local of rootSymbols(exported, checker)) {
      if (exported.name === "default") defaultExport = local;
      else named.add(local);
    }
  }
  return { named, defaultExport };
}

function jsxAttributeName(ts, nameNode) {
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isJsxNamespacedName(nameNode)) {
    return `${nameNode.namespace.text}:${nameNode.name.text}`;
  }
  return null;
}

function jsxSite(element) {
  const supplied = new Set();
  const attributeValues = new Map();
  const ts = getTypeScript();
  for (const attribute of element.attributes.properties) {
    if (!attribute.name) return null;
    const name = jsxAttributeName(ts, attribute.name);
    if (!name) return null;
    supplied.add(name);
    attributeValues.set(name, attribute.initializer?.expression ?? null);
  }
  const children =
    element.parent?.openingElement === element ? element.parent.children : [];
  if (children.some((child) => !child.containsOnlyTriviaWhiteSpaces)) {
    supplied.add("children");
  }
  return {
    jsx: true,
    supplied,
    attributeValues,
    callArguments: [],
    argumentCount: 0,
    objectArgument: null,
  };
}

function invocationSite(call) {
  const args = [...call.arguments];
  const ts = getTypeScript();
  if (args.some((argument) => ts && ts.isSpreadElement(argument))) {
    return null;
  }
  return {
    jsx: false,
    supplied: null,
    callArguments: args,
    argumentCount: args.length,
  };
}

function referenceSite(identifier) {
  let expression = identifier;
  while (
    (expression.parent?.name === expression && expression.parent.expression) ||
    expression.parent?.argumentExpression === expression
  ) {
    expression = expression.parent;
  }
  const parent = expression.parent;
  if (parent?.tagName === expression) {
    return parent.attributes ? jsxSite(parent) : NEUTRAL_REFERENCE;
  }
  return parent?.expression === expression && Array.isArray(parent.arguments)
    ? invocationSite(parent)
    : null;
}

function callSites(references) {
  const sites = [];
  for (const identifier of references) {
    const site = referenceSite(identifier);
    if (site === null) return [];
    if (site !== NEUTRAL_REFERENCE) sites.push(site);
  }
  return sites;
}

function suppliedByType(argument, name, checker) {
  const type = checker.getTypeAtLocation(argument);
  const ts = getTypeScript();
  const anyOrUnknown = ts ? ts.TypeFlags.Any | ts.TypeFlags.Unknown : 0;
  if (type.isUnion() || (ts && (type.flags & anyOrUnknown) !== 0)) {
    return undefined;
  }
  const property = checker.getPropertyOfType(type, name);
  const isOptional = Boolean(
    ts && property && (property.flags & ts.SymbolFlags.Optional) !== 0
  );
  return property && !isOptional ? true : undefined;
}

function suppliedExpression(expression, checker) {
  if (!expression) return true;
  const type = checker.getTypeAtLocation(expression);
  const ts = getTypeScript();
  const anyOrUnknown = ts ? ts.TypeFlags.Any | ts.TypeFlags.Unknown : 0;
  return (ts && (type.flags & anyOrUnknown) !== 0) ||
    (type.isUnion() &&
      type.types.some(
        (constituent) => constituent.intrinsicName === "undefined"
      ))
    ? undefined
    : true;
}

function objectLiteralMemberSupplied(objectLiteral, name, checker) {
  const ts = getTypeScript();
  let state = false;
  for (const property of objectLiteral.properties) {
    if (typeof property.name?.text !== "string") {
      state = undefined;
      continue;
    }
    if (property.name.text !== name) continue;
    if (
      ts &&
      (ts.isGetAccessorDeclaration(property) ||
        ts.isSetAccessorDeclaration(property))
    ) {
      state = undefined;
    } else if (ts && ts.isShorthandPropertyAssignment(property)) {
      state = suppliedExpression(property.name, checker);
    } else {
      state = suppliedExpression(property.initializer ?? null, checker);
    }
  }
  return state;
}

function memberSupplied(site, name, checker, parameterIndex) {
  if (site.jsx) {
    return site.supplied.has(name)
      ? suppliedExpression(site.attributeValues.get(name), checker)
      : false;
  }
  const argument = site.callArguments[parameterIndex] ?? null;
  if (!argument) return false;
  if (Array.isArray(argument.properties)) {
    return objectLiteralMemberSupplied(argument, name, checker);
  }
  return suppliedByType(argument, name, checker);
}

function isInside(reference, container) {
  return (
    reference.getSourceFile() === container.getSourceFile() &&
    reference.pos >= container.pos &&
    reference.end <= container.end
  );
}

function isAllowedInternalOptionReference(reference, parameter, ts) {
  for (let cur = reference; cur; cur = cur.parent) {
    if (cur === parameter) return true;
    if (ts.isImportSpecifier(cur)) return true;
    if (
      ts.isParameter(cur) ||
      ts.isExportSpecifier(cur) ||
      ts.isHeritageClause(cur)
    ) {
      return false;
    }
    if (ts.isTypeAliasDeclaration(cur)) {
      return (
        cur.getSourceFile() === parameter.getSourceFile() &&
        !isExportedTypeDeclaration(cur, ts) &&
        Boolean(cur.type && ts.isTypeLiteralNode(cur.type))
      );
    }
    if (ts.isInterfaceDeclaration(cur)) {
      return (
        cur.getSourceFile() === parameter.getSourceFile() &&
        !isExportedTypeDeclaration(cur, ts)
      );
    }
    if (ts.isVariableDeclaration(cur) || ts.isPropertyDeclaration(cur)) {
      return cur.getSourceFile() === parameter.getSourceFile();
    }
  }
  return false;
}

function isExportedTypeDeclaration(owner, ts) {
  return Boolean(
    owner.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
    )
  );
}

function ownedByParameter(member, parameter, services) {
  let owner = member.parent;
  while (owner && owner !== parameter && !owner.name?.escapedText) {
    owner = owner.parent;
  }
  if (owner === parameter) return true;
  if (!owner) return false;
  const ts = services.ts ?? getTypeScript();
  const references = programReferences(owner.name, services);
  if (references === null) return false;
  if (references.every((reference) => isInside(reference, parameter))) {
    return true;
  }
  if (
    !ts ||
    isExposedOutsideProgram(
      owner.name,
      isExportedTypeDeclaration(owner, ts),
      services
    )
  ) {
    return false;
  }
  return references.every(
    (reference) =>
      isInside(reference, parameter) ||
      isAllowedInternalOptionReference(reference, parameter, ts)
  );
}

function isOptionalMember(property, parameter, services) {
  if ((property.flags & services.ts.SymbolFlags.Optional) === 0) return false;
  const declarations = property.declarations ?? [];
  return (
    declarations.length > 0 &&
    declarations.every(
      (member) =>
        member.questionToken &&
        !member.getSourceFile().isDeclarationFile &&
        ownedByParameter(member, parameter, services)
    )
  );
}

function memberInputs(parameter, parameterIndex, services, guardInput = null) {
  const { checker } = services;
  const type = checker.getNonNullableType(checker.getTypeAtLocation(parameter));
  if (type.isUnion()) return [];
  const paramFile = parameter.getSourceFile();
  return checker
    .getPropertiesOfType(type)
    .filter((property) => isOptionalMember(property, parameter, services))
    .map((property) => {
      const decl = property.declarations[0];
      return {
        label: property.name,
        node: decl.getSourceFile() === paramFile ? decl.name : parameter,
        guardInput,
        supplied: (site) =>
          memberSupplied(site, property.name, checker, parameterIndex),
      };
    });
}

function objectParameterInputs(
  callableParameters,
  wrapped,
  paramInputByIndex,
  services
) {
  if (
    callableParameters.length === 1 ||
    (wrapped && callableParameters.length > 0)
  ) {
    return memberInputs(
      callableParameters[0],
      0,
      services,
      paramInputByIndex.get(0) ?? null
    );
  }
  const trailingIndex = callableParameters.length - 1;
  const trailing =
    trailingIndex >= 1 ? callableParameters[trailingIndex] : null;
  if (
    trailing &&
    !trailing.dotDotDotToken &&
    (trailing.questionToken || trailing.initializer)
  ) {
    return memberInputs(
      trailing,
      trailingIndex,
      services,
      paramInputByIndex.get(trailingIndex) ?? null
    );
  }
  return [];
}

function inputCandidates(statement, services) {
  return statementCandidates(statement).flatMap((candidate) => {
    const tsFunction = services.nodeMap.get(candidate.fn);
    const callableParameters = tsFunction.parameters.filter(
      (parameter) =>
        !(
          services.ts.isIdentifier(parameter.name) &&
          parameter.name.text === "this"
        )
    );
    const canHaveInputs =
      callableParameters.length === 1 ||
      (candidate.wrapped && callableParameters.length > 0) ||
      callableParameters.some(
        (parameter) => parameter.questionToken || parameter.initializer
      );
    return canHaveInputs ? [{ ...candidate, callableParameters }] : [];
  });
}

function optionalInputs({ callableParameters, wrapped }, services) {
  const { checker } = services;
  const inputs = [];
  const paramInputByIndex = new Map();
  for (const [position, parameter] of callableParameters.entries()) {
    if (parameter.dotDotDotToken) break;
    if (!parameter.questionToken && !parameter.initializer) continue;
    const paramInput = {
      label:
        typeof parameter.name.escapedText === "string"
          ? parameter.name.text
          : `parameter ${position + 1}`,
      node: parameter,
      supplied: (site) => {
        if (site.jsx) return undefined;
        return site.argumentCount > position
          ? suppliedExpression(site.callArguments[position], checker)
          : false;
      },
    };
    inputs.push(paramInput);
    paramInputByIndex.set(position, paramInput);
  }
  return [
    ...inputs,
    ...objectParameterInputs(
      callableParameters,
      wrapped,
      paramInputByIndex,
      services
    ),
  ];
}

function verdict(input, sites) {
  let passed = 0;
  for (const site of sites) {
    const supplied = input.supplied(site);
    if (supplied === undefined) return null;
    if (supplied) passed += 1;
  }
  if (passed === 0) return "neverPassed";
  return passed === sites.length ? "alwaysPassed" : null;
}

function nodeLoc(tsNode, sourceCode) {
  return {
    start: sourceCode.getLocFromIndex(tsNode.getStart()),
    end: sourceCode.getLocFromIndex(tsNode.getEnd()),
  };
}

function exportState(candidate, services, exportsOfModule) {
  const { checker, nodeMap } = services;
  const symbol = checker.getSymbolAtLocation(nodeMap.get(candidate.nameNode));
  if (!symbol || (symbol.declarations?.length ?? 0) > 1) return null;
  const [exportRoot] = rootSymbols(
    checker.getSymbolAtLocation(nodeMap.get(candidate.exportNode)),
    checker
  );
  if (!exportRoot || exportRoot === exportsOfModule.defaultExport) return null;
  const exported = exportsOfModule.named.has(exportRoot);
  if (!exported && candidate.exportNode !== candidate.nameNode) return null;
  return { exported };
}

function reportCandidate(context, candidate, services, exportsOfModule) {
  const { nodeMap } = services;
  const state = exportState(candidate, services, exportsOfModule);
  const exportName = nodeMap.get(candidate.exportNode);
  if (!state || (!state.exported && !programIndex(services).hasJsx)) return;
  if (isExposedOutsideProgram(exportName, state.exported, services)) return;
  const name = nodeMap.get(candidate.nameNode);
  let checkDispatch = candidate.exportNode !== candidate.nameNode;
  const methodInputs = checkDispatch
    ? optionalInputs(candidate, services)
    : null;
  if (methodInputs?.length === 0) return;
  const references = programReferences(name, services);
  const sites = references ? callSites(references) : [];
  if (!sites.length || (!state.exported && !sites.some((site) => site.jsx))) {
    return;
  }
  const neverPassedGuards = new Set();
  for (const input of methodInputs ?? optionalInputs(candidate, services)) {
    if (input.guardInput && neverPassedGuards.has(input.guardInput)) continue;
    const messageId = verdict(input, sites);
    if (!messageId) continue;
    if (checkDispatch) {
      if (!isMemberDispatchClosed(name, exportName, services)) return;
      checkDispatch = false;
    }
    if (messageId === "neverPassed") neverPassedGuards.add(input);
    context.report({
      loc: nodeLoc(input.node, context.sourceCode),
      messageId,
      data: { name: input.label, count: String(sites.length) },
    });
  }
}

export default {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "An optional component prop or exported-function input must be omitted by some caller and passed by another. Needs type information (typed ESLint exposing parserServices.program); without it the rule abstains entirely.",
    },
    messages: {
      neverPassed:
        "Optional input '{{name}}' is never passed by any of its {{count}} call sites; delete it.",
      alwaysPassed:
        "Optional input '{{name}}' is passed by all {{count}} call sites; make it required.",
    },
    schema: [],
  },
  create(context) {
    const services = getTypeServices(context.sourceCode);
    if (!services) return {};
    return {
      Program(program) {
        const candidates = program.body.flatMap((statement) =>
          inputCandidates(statement, services)
        );
        if (!candidates.length) return;
        const tsSourceFile = services.nodeMap.get(program);
        const exportsOfModule = moduleExports(tsSourceFile, services.checker);
        for (const candidate of candidates) {
          reportCandidate(context, candidate, services, exportsOfModule);
        }
      },
    };
  },
};
