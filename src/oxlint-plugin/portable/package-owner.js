import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

const packageOwnerByDir = new Map();

function readOwnerManifest(manifestPath, directory) {
  const mtimeMs = statSync(manifestPath).mtimeMs;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    typeof manifest.name === "string" ||
    [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
      "workspaces",
    ].some((key) => manifest[key] !== undefined)
  ) {
    return { directory, manifest, manifestPath, mtimeMs };
  }
  return null;
}

function isFreshCachedOwner(directory, cached) {
  if (!cached) return false;
  if (
    directory !== cached.directory &&
    existsSync(resolve(directory, "package.json"))
  ) {
    return false;
  }
  if (!existsSync(cached.manifestPath)) return false;
  return statSync(cached.manifestPath).mtimeMs === cached.mtimeMs;
}

export function packageOwner(filename) {
  let directory = dirname(resolve(filename));
  const visited = [];
  for (;;) {
    if (packageOwnerByDir.has(directory)) {
      const cached = packageOwnerByDir.get(directory);
      if (isFreshCachedOwner(directory, cached)) {
        for (const seen of visited) packageOwnerByDir.set(seen, cached);
        return cached;
      }
      packageOwnerByDir.delete(directory);
    }
    visited.push(directory);
    const manifestPath = resolve(directory, "package.json");
    if (existsSync(manifestPath)) {
      const owner = readOwnerManifest(manifestPath, directory);
      if (owner) {
        for (const seen of visited) packageOwnerByDir.set(seen, owner);
        return owner;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) {
      for (const seen of visited) packageOwnerByDir.set(seen, null);
      return null;
    }
    directory = parent;
  }
}
