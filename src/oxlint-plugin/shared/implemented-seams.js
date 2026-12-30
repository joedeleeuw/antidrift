export function addSetEntry(map, key, entry) {
  if (!key) return;
  let bucket = map.get(key);
  if (!bucket) {
    bucket = new Set();
    map.set(key, bucket);
  }
  bucket.add(entry);
}

const keysByChecker = new WeakMap();

export function resolveSymbolKey(checker, tsNode) {
  if (!checker || !tsNode) return null;
  const symbol = checker.getSymbolAtLocation?.(tsNode);
  if (!symbol) return null;
  const keys = keysByChecker.getOrInsertComputed(checker, () => new WeakMap());
  return keys.getOrInsertComputed(symbol, (sym) => symbolKey(sym, checker));
}

function symbolKey(symbol, checker) {
  let sym = symbol;
  if ((sym.flags & 2_097_152) !== 0 && checker.getAliasedSymbol) {
    const aliased = checker.getAliasedSymbol(sym);
    if (aliased && aliased.name !== "unknown") sym = aliased;
  }
  const decl = sym.declarations?.[0];
  const declFile = decl?.getSourceFile?.()?.fileName?.replaceAll("\\", "/");
  const ownerPrefix =
    typeof decl?.parent?.name?.text === "string"
      ? `${decl.parent.name.text}.`
      : "";
  return declFile && typeof sym.name === "string"
    ? `${declFile}:${ownerPrefix}${sym.name}`
    : null;
}

function heritageTargetName(heritageType) {
  const expr = heritageType?.expression;
  return typeof expr?.text === "string"
    ? expr.text
    : (expr?.name?.text ?? null);
}

const WRAPPER_TYPE_NAMES = new Set(["Promise", "Array", "ReadonlyArray"]);

function unwrapParens(ts, node) {
  let cur = node;
  while (cur && ts?.isParenthesizedExpression?.(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function unwrappedTypeNameNode(ts, typeNode) {
  let cur = typeNode;
  while (cur) {
    if (ts?.isParenthesizedTypeNode?.(cur) || ts?.isTypeOperatorNode?.(cur)) {
      cur = cur.type;
      continue;
    }
    if (ts?.isArrayTypeNode?.(cur)) {
      cur = cur.elementType;
      continue;
    }
    if (
      WRAPPER_TYPE_NAMES.has(cur.typeName?.text) &&
      Array.isArray(cur.typeArguments) &&
      cur.typeArguments.length === 1
    ) {
      cur = cur.typeArguments[0];
      continue;
    }
    return cur.typeName ?? null;
  }
  return null;
}

function isSeamImplementationNode(ts, tsNode) {
  if (ts?.isSatisfiesExpression?.(tsNode)) return true;
  const init = unwrapParens(ts, tsNode.initializer);
  if (Array.isArray(init?.properties)) return true;
  const expr = unwrapParens(ts, tsNode.expression);
  return !tsNode.parameters && !tsNode.name && Array.isArray(expr?.properties);
}

export function recordImplementedSeams(tsNode, checker, snapshot, ts) {
  if (!tsNode.heritageClauses && !tsNode.type) return;
  const label =
    typeof tsNode.name?.text === "string"
      ? tsNode.name.text
      : String(tsNode.pos ?? 0);
  const implId = `${snapshot.fileName}:${label}`;
  if (Array.isArray(tsNode.heritageClauses)) {
    for (const clause of tsNode.heritageClauses) {
      for (const heritageType of clause.types ?? []) {
        addSetEntry(
          snapshot.implementedSeams,
          heritageTargetName(heritageType),
          implId
        );
        addSetEntry(
          snapshot.implementedSeams,
          resolveSymbolKey(checker, heritageType?.expression),
          implId
        );
      }
    }
  }
  const typeName = isSeamImplementationNode(ts, tsNode)
    ? unwrappedTypeNameNode(ts, tsNode.type)
    : null;
  const typeRefName =
    typeof typeName?.text === "string"
      ? typeName.text
      : (typeName?.right?.text ?? null);
  if (typeRefName) {
    addSetEntry(snapshot.implementedSeams, typeRefName, implId);
    addSetEntry(
      snapshot.implementedSeams,
      resolveSymbolKey(checker, typeName),
      implId
    );
  }
}
