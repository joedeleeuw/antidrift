import { basename } from "node:path";
import { packageOwner } from "./package-owner.js";
import {
  canonicalPropTypeText,
  classifyFileOriginPriority,
  getProgramIndex,
  unwrapOwnedCarrierType,
} from "../shared/program-index.js";
import { ruleFilename } from "../shared/rule-scope.js";
import { resolveSchemaBuilderCall } from "../shared/runtime-schema-libraries.js";
import {
  splitIdentifierWords,
  staticPropertyKey,
  unwrapExpression,
} from "../shared/scope.js";
import {
  getResolvedType,
  getTypeServices,
  resolvedDeclarationFiles,
  resolvedPropertyShape,
} from "../shared/type-services.js";

const ABSENT_TYPE_KINDS = new Set(["TSUndefinedKeyword", "TSNullKeyword"]);
const GENERIC_STEM_WORDS = new Set([
  "schema",
  "type",
  "types",
  "props",
  "options",
  "opts",
  "config",
  "state",
  "result",
  "results",
  "data",
  "item",
  "items",
  "input",
  "output",
  "params",
  "args",
  "error",
  "event",
  "view",
  "model",
  "entry",
  "record",
  "payload",
  "request",
  "response",
  "row",
  "stored",
  "raw",
  "base",
  "local",
  "client",
  "server",
]);

function significantStemWords(identifier) {
  return splitIdentifierWords(identifier)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 4 && !GENERIC_STEM_WORDS.has(word));
}

function sharesDomainStem(leftName, rightName) {
  const left = significantStemWords(leftName);
  const right = new Set(significantStemWords(rightName));
  return left.some((word) => right.has(word));
}

function rarestFieldBucket(fieldNames, ownersByFieldName) {
  let best = null;
  for (const field of fieldNames) {
    const bucket = ownersByFieldName.get(field);
    if (!bucket || bucket.length === 0) return [];
    if (!best || bucket.length < best.length) best = bucket;
  }
  return best ?? [];
}

export function hasExactSamePropertyTypes(
  declaration,
  owner,
  fieldNames,
  context
) {
  const { sourceCode } = context;
  const services = getTypeServices(sourceCode);
  if (!services) return true;
  if (!(owner.propTypes instanceof Map)) {
    return canImport(ruleFilename(context), owner.fileName);
  }
  const typeNode =
    declaration.type === "VariableDeclarator"
      ? declaration.init
      : (declaration.typeNode ?? declaration.id);
  const candType = unwrapOwnedCarrierType(
    getResolvedType(typeNode, sourceCode),
    services.checker
  );
  if (!candType) return false;
  return fieldNames.every((propName) => {
    const ownerText = owner.propTypes.get(propName);
    if (!ownerText) return false;
    const candSym = services.checker.getPropertyOfType(candType, propName);
    const candProp = candSym && services.checker.getTypeOfSymbol?.(candSym);
    const candText = canonicalPropTypeText(candProp, services.checker);
    return Boolean(candText && candText === ownerText);
  });
}

function extractNodeModulesPackageName(fileName) {
  const idx = fileName.lastIndexOf("/node_modules/");
  if (idx < 0) return null;
  const rest = fileName.slice(idx + "/node_modules/".length);
  const parts = rest.split("/");
  if (parts[0]?.startsWith("@")) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] ?? null;
}

function declaredDependencies({
  dependencies,
  devDependencies,
  peerDependencies,
  optionalDependencies,
}) {
  return new Set(
    [
      dependencies,
      devDependencies,
      peerDependencies,
      optionalDependencies,
    ].flatMap((group) => Object.keys(group ?? {}))
  );
}

function canImport(fromFileName, ownerFileName) {
  const from = packageOwner(fromFileName);
  const owner = packageOwner(ownerFileName);
  return (
    !from ||
    !owner ||
    from.directory === owner.directory ||
    declaredDependencies(from.manifest).has(owner.manifest.name)
  );
}

export function isDeclaredNodeModulesOwner(ownerFileName, candidateFileName) {
  const pkgName = extractNodeModulesPackageName(ownerFileName);
  if (!pkgName) return false;
  const ownerPkg = packageOwner(candidateFileName);
  if (!ownerPkg?.manifest) return true;
  const deps = declaredDependencies(ownerPkg.manifest);
  const typesName = pkgName.startsWith("@")
    ? `@types/${pkgName.slice(1).replace("/", "__")}`
    : `@types/${pkgName}`;
  return deps.has(pkgName) || deps.has(typesName);
}

export function checkSubsetOrWidenedOwner(context, declaration, fieldNames) {
  const index = getProgramIndex(context.sourceCode);
  if (!index?.ownersByFieldName || fieldNames.length < 2) return false;
  const filename = ruleFilename(context);
  const candidatePriority = classifyFileOriginPriority(filename);
  const bucket = rarestFieldBucket(fieldNames, index.ownersByFieldName);
  function eligibleOwner(candidate) {
    if (candidate.origin === "node_modules") {
      return (
        declaration.type !== "VariableDeclarator" &&
        fieldNames.length >= 3 &&
        isDeclaredNodeModulesOwner(candidate.fileName, filename) &&
        sharesDomainStem(declaration.id.name, candidate.name)
      );
    }
    if (fieldNames.length >= 4) {
      return (
        candidate.kind === "table" || candidate.priority < candidatePriority
      );
    }
    return (
      candidate.priority < candidatePriority &&
      sharesDomainStem(declaration.id.name, candidate.name)
    );
  }
  const owner = bucket.find(
    (candidate) =>
      candidate.fileName !== filename &&
      candidate.fields.length > fieldNames.length &&
      fieldNames.every((field) => candidate.fieldSet.has(field)) &&
      eligibleOwner(candidate) &&
      hasExactSamePropertyTypes(declaration, candidate, fieldNames, context)
  );
  if (!owner) return false;
  const subjectKind =
    declaration.type === "VariableDeclarator" ? "Schema" : "Type";
  const deriveHint =
    declaration.type === "VariableDeclarator"
      ? `derive with \`${owner.name}.pick(...)\` or import \`${owner.name}\``
      : `derive with \`Pick<${owner.name}, ...>\` or import \`${owner.name}\``;
  context.report({
    node: declaration.id,
    message: `${subjectKind} '${declaration.id.name}' re-declares ${fieldNames.length} of ${owner.fields.length} fields already owned by '${owner.name}' (${basename(owner.fileName)}); ${deriveHint} instead of forking a partial copy.`,
  });
  return true;
}

const BARE_STRING_WRAPPER_METHODS = new Set([
  "min",
  "max",
  "trim",
  "optional",
  "nullable",
  "nullish",
  "readonly",
  "describe",
]);

function isBareStringSchemaExpr(expression, sourceCode) {
  let cur = unwrapExpression(expression);
  let sawString = false;
  for (let step = 0; cur && step < 8; step += 1) {
    const builder = resolveSchemaBuilderCall(cur, sourceCode);
    if (!builder) return false;
    if (builder.method === "string") {
      sawString = true;
      return true;
    }
    if (!BARE_STRING_WRAPPER_METHODS.has(builder.method)) return false;
    if (cur.callee?.type !== "MemberExpression") return false;
    cur = unwrapExpression(cur.callee.object);
  }
  return sawString;
}

export function checkWidenedEntityIdSchemaFields(context, shapeNode) {
  const index = getProgramIndex(context.sourceCode);
  if (!index?.scalarIdSchemas || index.scalarIdSchemas.size === 0) return;
  const filename = ruleFilename(context);
  const candidatePriority = classifyFileOriginPriority(filename);
  for (const property of shapeNode.properties ?? []) {
    const fieldName = staticPropertyKey(property);
    if (!fieldName) continue;
    const owner = index.scalarIdSchemas.get(fieldName);
    if (
      !owner ||
      owner.fileName === filename ||
      owner.priority > candidatePriority
    ) {
      continue;
    }
    if (isBareStringSchemaExpr(property.value, context.sourceCode)) {
      context.report({
        node: property,
        message: `Schema field '${fieldName}' widens owned ID schema '${owner.name}' (${basename(owner.fileName)}) to a plain string; reuse '${owner.name}' directly.`,
      });
    }
  }
}

export function checkUnexportedWorkspaceUnionFork(context, target, literals) {
  if (!target?.id || !literals || literals.length < 3) return false;
  const index = getProgramIndex(context.sourceCode);
  const entries = index?.unexportedUnionsByKey?.get(literals.join("|"));
  if (!entries || entries.length < 2) return false;
  const filename = ruleFilename(context);
  const earlier = entries.find(
    (entry) => entry.fileName !== filename && entry.fileName < filename
  );
  if (!earlier) return false;
  context.report({
    node: target.id,
    message: `Literal union '${target.id.name}' duplicates the ${literals.length}-member union in '${basename(earlier.fileName)}'; export and import one canonical union owner.`,
  });
  return true;
}

function extractUnionLiteralValues(types) {
  if (!Array.isArray(types) || types.length < 2) return null;
  const literals = [];
  for (const part of types) {
    if (
      part.type !== "TSLiteralType" ||
      typeof part.literal?.value !== "string"
    ) {
      return null;
    }
    literals.push(part.literal.value);
  }
  const unique = [...new Set(literals)].toSorted();
  return unique.length === literals.length ? unique : null;
}

export function extractOmitClause(nodes) {
  for (const node of nodes ?? []) {
    const refName = node.typeName?.name ?? node.expression?.name;
    const typeArgs = node.typeArguments?.params;
    if (refName !== "Omit" || typeArgs?.length !== 2) continue;
    const [baseType, keysType] = typeArgs;
    let omittedKeys = null;
    if (
      keysType.type === "TSLiteralType" &&
      typeof keysType.literal?.value === "string"
    ) {
      omittedKeys = [keysType.literal.value];
    } else if (keysType.type === "TSUnionType") {
      omittedKeys = extractUnionLiteralValues(keysType.types);
    }
    if (omittedKeys?.length) return { baseType, omittedKeys };
  }
  return null;
}

function isNegativeExclusionMember(member, omittedKeys) {
  const fieldName = staticPropertyKey(member);
  return Boolean(
    fieldName &&
    omittedKeys.includes(fieldName) &&
    member?.optional &&
    member.typeAnnotation?.typeAnnotation?.type === "TSNeverKeyword"
  );
}

function isWidenedTypeMember(member) {
  const ann = member?.typeAnnotation?.typeAnnotation;
  if (ann?.type === "TSNeverKeyword") return false;
  if (member?.optional) return true;
  return (
    ann?.type === "TSUnionType" &&
    ann.types.some((part) => ABSENT_TYPE_KINDS.has(part.type))
  );
}

function localBaseMembers(baseType, typeDeclarations) {
  if (
    baseType?.type !== "TSTypeReference" ||
    baseType.typeName?.type !== "Identifier"
  ) {
    return null;
  }
  const decl = typeDeclarations.get(baseType.typeName.name);
  const members = decl?.body?.body ?? decl?.typeAnnotation?.members;
  return Array.isArray(members) ? members : null;
}

function baseFieldIsStrict(baseMembers, baseShape, fieldName) {
  if (baseMembers) {
    const match = baseMembers.find(
      (member) => staticPropertyKey(member) === fieldName
    );
    return Boolean(match && !isWidenedTypeMember(match));
  }
  return baseShape && baseShape.all.length > 0
    ? baseShape.required.includes(fieldName)
    : false;
}

function isOmitTypeRename(baseMembers, omittedKeys, addedMembers, sourceCode) {
  if (!baseMembers || addedMembers.length !== omittedKeys.length) return false;
  const addedNames = addedMembers.map(staticPropertyKey);
  if (
    !addedNames.every(Boolean) ||
    omittedKeys.some((key) => addedNames.includes(key))
  ) {
    return false;
  }
  const baseTexts = new Map(
    baseMembers.flatMap((member) => {
      const key = staticPropertyKey(member);
      const ann = member.typeAnnotation?.typeAnnotation;
      return key && ann ? [[key, sourceCode.getText(ann).trim()]] : [];
    })
  );
  const addedTexts = new Set(
    addedMembers.flatMap((member) => {
      const ann = member.typeAnnotation?.typeAnnotation;
      return ann ? [sourceCode.getText(ann).trim()] : [];
    })
  );
  return omittedKeys.every(
    (key) => baseTexts.has(key) && addedTexts.has(baseTexts.get(key))
  );
}

function rootBaseTypeNode(baseType) {
  let cur = baseType;
  while (cur?.type === "TSIndexedAccessType") cur = cur.objectType;
  return cur;
}

function isForeignOwnerBase(baseType, context) {
  const filename = ruleFilename(context);
  const candidatePriority = classifyFileOriginPriority(filename);
  const declFiles = resolvedDeclarationFiles(
    rootBaseTypeNode(baseType),
    context.sourceCode
  );
  if (declFiles.length === 0) return false;
  return declFiles.every((file) => {
    const normalized = file.replaceAll("\\", "/");
    return (
      normalized !== filename &&
      classifyFileOriginPriority(normalized) < candidatePriority
    );
  });
}

export function checkOmitTypeFork(
  declaration,
  omitNodes,
  addedMembers,
  state,
  context
) {
  const omitClause = extractOmitClause(omitNodes);
  if (
    !omitClause ||
    !Array.isArray(addedMembers) ||
    addedMembers.length === 0
  ) {
    return;
  }
  const { baseType, omittedKeys } = omitClause;
  const baseMembers = localBaseMembers(baseType, state.typeDeclarations);
  if (
    isOmitTypeRename(baseMembers, omittedKeys, addedMembers, context.sourceCode)
  ) {
    context.report({
      node: declaration.id,
      message:
        "Type omits and renames fields from its base contract; share a base type or transform at the boundary.",
    });
    return;
  }
  const baseShape = baseMembers
    ? null
    : resolvedPropertyShape(baseType, context.sourceCode);
  let reportedWidening = false;
  for (const member of addedMembers) {
    const fieldName = staticPropertyKey(member);
    if (
      fieldName &&
      omittedKeys.includes(fieldName) &&
      isWidenedTypeMember(member) &&
      baseFieldIsStrict(baseMembers, baseShape, fieldName)
    ) {
      reportedWidening = true;
      context.report({
        node: member,
        message: `Type '${declaration.id.name}' omits and widens existing field '${fieldName}' to optional/nullable; keep the canonical contract strict or declare an explicit wire type at the boundary.`,
      });
    }
  }
  if (
    !reportedWidening &&
    !baseMembers &&
    !addedMembers.every((member) =>
      isNegativeExclusionMember(member, omittedKeys)
    ) &&
    isForeignOwnerBase(baseType, context)
  ) {
    context.report({
      node: declaration.id,
      message: `Type '${declaration.id.name}' patches foreign/generated contract via \`Omit<...> & { ... }\`; declare the canonical projection in the owning contract package instead of grafting fields downstream.`,
    });
  }
}
