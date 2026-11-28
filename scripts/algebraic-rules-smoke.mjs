import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import tsParser from "@typescript-eslint/parser";
import { ESLint } from "eslint";

import { createEslintConfig, createOxlintConfig } from "../src/index.js";

const astBadSource = `
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { DevTools } from "jotai-devtools";

export const devToolsRef = DevTools;

export function checkSecretBad(provided: string, expected: string) {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function checkSubtleSecretBad(bearer: string, env: { SECRET: string }) {
  let valid = false;
  if (bearer.length > 0 && bearer.length === env.SECRET.length) {
    const encoder = new TextEncoder();
    valid = crypto.subtle.timingSafeEqual(
      encoder.encode(bearer),
      encoder.encode(env.SECRET)
    );
  }
  return valid;
}

export async function readConfigSyncInAsync(filePath: string) {
  return readFileSync(filePath, "utf8");
}

let telemetryQueue: Promise<void> = Promise.resolve();
export function enqueueTelemetry(send: () => Promise<void>) {
  telemetryQueue = telemetryQueue.then(send);
}

export async function runTxHazard(
  db: { transaction: (fn: (tx: { query: (sql: string) => Promise<void> }) => Promise<void>) => Promise<void> }
) {
  await db.transaction(async (tx) => {
    await Promise.all([tx.query("SELECT 1"), tx.query("SELECT 2")]);
  });
}

export async function nPlusOneLoop(ids: string[], db: { query: (sql: string, args: unknown[]) => Promise<unknown> }) {
  const rows = [];
  for (const id of ids) {
    rows.push(await db.query("SELECT * FROM items WHERE id = $1", [id]));
  }
  return rows;
}

export async function unindexedOrderBy(db: { query: (sql: string) => Promise<Array<{ id: string }>> }) {
  return db.query("SELECT id FROM items ORDER BY COALESCE(updated_at, created_at) DESC");
}

export async function jsFilterAfterLimit(db: { query: (sql: string) => Promise<Array<{ active: boolean }>> }) {
  const rows = await db.query("SELECT active FROM items LIMIT 20");
  return rows.filter((row) => row.active);
}

const payloadSchema = z.object({ id: z.string() });
export function conflatedParse(raw: string) {
  try {
    return payloadSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export const ingressRequestSchema = z.object({ name: z.string() });

export const erasedTable = { a: 1 } satisfies Record<"a", unknown>;

export function loadProject(id: string) {
  return id;
}
export function loadProjectV2(id: string) {
  return id;
}

export function redundantFallthrough(flag: boolean) {
  if (flag) {
    return null;
  }
  return null;
}

export function useLoadingEmpty(query: { isLoading: boolean; data: string[] }) {
  if (query.isLoading) {
    return [];
  }
  return query.data;
}

export function UserCard({ user }: { user: { id: string; name: string } }) {
  return <DetailChip user={user} userName={user.name} />;
}

function DetailChip({ user, userName }: { user: { id: string; name: string }; userName: string }) {
  return <span>{user.id}{userName}</span>;
}

export async function unthreadedAbortFetch(url: string, signal: AbortSignal) {
  return fetch(url, { method: "GET" });
}
`;

const astGoodSource = `
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { DevToolsProps } from "jotai-devtools";
import { z } from "zod";

export type DevToolsConfig = DevToolsProps;

export function checkSecretGood(provided: string, expected: string) {
  const left = createHash("sha256").update(provided).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

export async function readConfigAsyncGood(filePath: string) {
  return readFile(filePath, "utf8");
}

export async function indexedOrderByGood(db: { query: (sql: string) => Promise<Array<{ id: string }>> }) {
  return db.query("SELECT id FROM items ORDER BY updated_at DESC NULLS LAST LIMIT 20");
}

const strictPayloadSchema = z.strictObject({ id: z.string() });
export function isolatedParseGood(raw: string) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (cause) {
    throw new Error("Invalid JSON", { cause });
  }
  const parsed = strictPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error("Invalid payload");
  }
  return parsed.data;
}

export const concreteLookup = { alpha: 1, beta: 2 } satisfies Record<string, number>;

export function ListView({ items }: { items: Array<{ id: string }> }) {
  return <VirtualList data={items} data-row-count={items.length} />;
}

function VirtualList({ data }: { data: Array<{ id: string }>; "data-row-count": number }) {
  return <div>{data[0]?.id ?? ""}</div>;
}

export async function threadedAbortFetch(url: string, signal: AbortSignal) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  return fetch(url, { method: "GET", signal: requestSignal });
}
`;

const typedSchemaOwnerSource = `
import { z } from "zod";

export const projectIdSchema = z.string().min(1);
export const dbCatalog = {
  items: {
    columns: {
      id: "text",
      title: "text",
      status: "text",
      createdAt: "integer",
      updatedAt: "integer",
    },
  },
} as const;

export interface RichDomainEntity {
  id: string;
  title: string;
  subtitle: string;
  status: string;
  ownerId: string;
  workspaceId: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export interface FakeQueryEnvelope {
  data: RichDomainEntity | undefined;
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
}

export function useRichDomainQuery(): FakeQueryEnvelope {
  return { data: undefined, isLoading: true, isFetching: true, error: null };
}

export function useTranslation(): { t: (key: string) => string } {
  return { t: (key) => key };
}

export interface FakeD1Statement {
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface FakeD1Database {
  prepare(sql: string): FakeD1Statement;
}

export function identityBox<T>(payload: T): T {
  return payload;
}
`;

const typedAlgebraicBadSource = `
import { z } from "zod";
import {
  type FakeD1Database,
  type FakeQueryEnvelope,
  type RichDomainEntity,
  identityBox,
  useRichDomainQuery,
} from "./owners";

export interface ForkedCatalogItem {
  id: string;
  title: string;
  status: string;
  createdAt: number;
}

export const widenedIdFormSchema = z.object({
  projectId: z.string(),
});

export interface ForbiddenPropShape {
  id: string;
  legacyFlag?: never;
}

export async function readPhantomD1(db: FakeD1Database) {
  return db.prepare("SELECT id, title FROM items LIMIT 1").first<{ id: string; title: string }>();
}

export const erasedGeneric = identityBox<Record<string, unknown>>({ ok: true });

export async function unboundedInboundHandler(request: Request) {
  return request.json();
}

export function EnvelopePropLeaf({
  envelope,
  hookBag,
}: {
  envelope: FakeQueryEnvelope;
  hookBag: ReturnType<typeof useRichDomainQuery>;
}) {
  return <div>{envelope.isLoading ? "a" : hookBag.isFetching ? "b" : "c"}</div>;
}

export function OverloadedEntityLeaf({ entity }: { entity: RichDomainEntity }) {
  return <span>{entity.title}</span>;
}
`;

const typedAlgebraicGoodSource = `
import { z } from "zod";
import {
  type FakeD1Database,
  type RichDomainEntity,
  projectIdSchema,
  useTranslation,
} from "./owners";

export const canonicalIdFormSchema = z.strictObject({
  projectId: projectIdSchema,
});

const itemRowSchema = z.strictObject({ id: z.string(), title: z.string() });
export async function readValidatedD1(db: FakeD1Database) {
  const row = await db.prepare("SELECT id, title FROM items LIMIT 1").first();
  return itemRowSchema.parse(row);
}

export async function outboundFetchJson(endpoint: string) {
  const response = await fetch(endpoint);
  return itemRowSchema.parse(await response.json());
}

export function NarrowedTitleLeaf({
  title,
  t,
}: {
  title: RichDomainEntity["title"];
  t: ReturnType<typeof useTranslation>["t"];
}) {
  return <span>{t(title)}</span>;
}
`;

const expectedAstBadRules = [
  "antidrift/no-timing-safe-equal-length-oracle",
  "antidrift/no-async-io-hazard",
  "antidrift/no-unbounded-or-unindexed-sql",
  "antidrift/unknown-input-must-be-decoded",
  "antidrift/no-partial-record-satisfies",
  "antidrift/no-compat-names",
  "antidrift/no-branch-tree",
  "antidrift/no-query-envelope-leak",
  "antidrift/no-pass-through-parameters",
  "antidrift/require-query-signal",
  "antidrift/no-static-devtools-import",
];

const expectedTypedBadRules = [
  "antidrift/no-structural-type-fork",
  "antidrift/unknown-input-must-be-decoded",
  "antidrift/no-appeasement-erasure",
  "antidrift/require-bounded-body-read",
  "antidrift/no-query-envelope-leak",
  "antidrift/react-max-component-props",
];

function runOxlintJson(oxlintBin, configPath, targetFiles) {
  let stdout = "";
  try {
    stdout = execFileSync(
      oxlintBin,
      ["-c", configPath, "--format", "json", ...targetFiles],
      { encoding: "utf8" }
    );
  } catch (error) {
    stdout = String(error.stdout ?? "");
  }
  return JSON.parse(stdout || "{}").diagnostics ?? [];
}

function writeLayerFixtureFiles(projectDir) {
  mkdirSync(join(projectDir, "src/lib"), { recursive: true });
  mkdirSync(join(projectDir, "src/components"), { recursive: true });
  mkdirSync(join(projectDir, "src/primitives/utils"), { recursive: true });
  writeFileSync(
    join(projectDir, "src/components/Badge.tsx"),
    "export function Badge() { return <span />; }\n",
    "utf8"
  );
  writeFileSync(
    join(projectDir, "src/primitives/utils/format.ts"),
    "export function formatLabel(text: string) { return text.trim(); }\n",
    "utf8"
  );
  const badCoreFile = join(projectDir, "src/lib/core-inversion.ts");
  writeFileSync(
    badCoreFile,
    `import { Badge } from "../components/Badge";\nexport const badgeRef = Badge;\nexport const corsHeader = { "Access-Control-Allow-Origin": "*" };\n`,
    "utf8"
  );
  const goodCoreFile = join(projectDir, "src/lib/core-ok.ts");
  writeFileSync(
    goodCoreFile,
    `import { formatLabel } from "../primitives/utils/format";\nexport const okLabel = formatLabel("hi");\n`,
    "utf8"
  );
  return { badCoreFile, goodCoreFile };
}

function assertLayerDirectionAndConfine(projectDir, oxlintBin, repoRoot) {
  const { badCoreFile, goodCoreFile } = writeLayerFixtureFiles(projectDir);
  const cfgPath = join(projectDir, "layer-confine.oxlint.json");
  writeFileSync(
    cfgPath,
    JSON.stringify(
      createOxlintConfig({
        pluginSpecifier: resolve(repoRoot, "src/oxlint-plugin/index.js"),
        rules: {
          "antidrift/confine-owner": [
            "error",
            {
              entries: [
                {
                  id: "cors-headers",
                  owner: ["src/lib/cors.ts"],
                  enforcement: {
                    kind: "http-header",
                    names: ["Access-Control-Allow-*"],
                  },
                },
              ],
            },
          ],
        },
      }),
      null,
      2
    ),
    "utf8"
  );
  const badDiags = runOxlintJson(oxlintBin, cfgPath, [badCoreFile]);
  const badCodes = new Set(badDiags.map((diag) => diag.code));
  assert.ok(
    badCodes.has("antidrift(enforce-layer-direction)"),
    `Expected enforce-layer-direction on core->components import, got: ${JSON.stringify(badDiags)}`
  );
  assert.ok(
    badCodes.has("antidrift(confine-owner)"),
    `Expected confine-owner http-header diagnostic, got: ${JSON.stringify(badDiags)}`
  );
  const goodDiags = runOxlintJson(oxlintBin, cfgPath, [goodCoreFile]);
  assert.equal(
    goodDiags.length,
    0,
    `Expected 0 diagnostics on primitives/utils core import, got: ${JSON.stringify(goodDiags)}`
  );
}

function writeTypedAlgebraicFiles(projectDir, repoRoot) {
  mkdirSync(join(projectDir, "node_modules"), { recursive: true });
  symlinkSync(
    resolve(repoRoot, "node_modules/zod"),
    join(projectDir, "node_modules/zod"),
    "dir"
  );
  writeFileSync(
    join(projectDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "preserve",
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["typed-suite/**/*.ts", "typed-suite/**/*.tsx"],
    }),
    "utf8"
  );
  mkdirSync(join(projectDir, "typed-suite"), { recursive: true });
  writeFileSync(
    join(projectDir, "typed-suite/owners.ts"),
    typedSchemaOwnerSource,
    "utf8"
  );
  const badFile = join(projectDir, "typed-suite/bad.tsx");
  const goodFile = join(projectDir, "typed-suite/good.tsx");
  writeFileSync(badFile, typedAlgebraicBadSource, "utf8");
  writeFileSync(goodFile, typedAlgebraicGoodSource, "utf8");
  return { badFile, goodFile };
}

async function runTypedAlgebraicChecks(projectDir, repoRoot) {
  const { badFile, goodFile } = writeTypedAlgebraicFiles(projectDir, repoRoot);
  const eslint = new ESLint({
    cwd: projectDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: {
            projectService: true,
            tsconfigRootDir: projectDir,
            ecmaFeatures: { jsx: true },
          },
        },
      },
      createEslintConfig({
        files: ["**/*.{ts,tsx}"],
        typedOnly: true,
        rules: {
          "antidrift/optional-input-earns-optionality": "off",
        },
      }),
    ],
  });

  const [goodReport] = await eslint.lintFiles([goodFile]);
  assert.equal(
    goodReport.messages.length,
    0,
    `Expected 0 typed diagnostics on algebraic good.tsx, got: ${JSON.stringify(goodReport.messages)}`
  );

  const [badReport] = await eslint.lintFiles([badFile]);
  const badRuleIds = new Set(
    badReport.messages.map((diagnostic) => diagnostic.ruleId)
  );
  for (const expected of expectedTypedBadRules) {
    assert.ok(
      badRuleIds.has(expected),
      `Expected typed ESLint to report ${expected} on algebraic bad.tsx, got: ${JSON.stringify(badReport.messages)}`
    );
  }
}

export async function runAlgebraicRulesSmoke({
  workDir,
  repoRoot,
  oxlintBin,
  oxlintConfigFile,
}) {
  const projectDir = join(workDir, "algebraic-smoke");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, "package.json"),
    JSON.stringify({
      name: "algebraic-smoke-fixture",
      private: true,
      dependencies: {
        "jotai-devtools": "1.0.0",
        react: "19.0.0",
        zod: "4.0.0",
      },
    }),
    "utf8"
  );
  const astBadFile = join(projectDir, "ast-bad.tsx");
  const astGoodFile = join(projectDir, "ast-good.tsx");
  writeFileSync(astBadFile, astBadSource, "utf8");
  writeFileSync(astGoodFile, astGoodSource, "utf8");

  const goodDiags = runOxlintJson(oxlintBin, oxlintConfigFile, [astGoodFile]);
  assert.equal(
    goodDiags.length,
    0,
    `Expected 0 Oxlint diagnostics on algebraic ast-good.tsx, got: ${JSON.stringify(goodDiags)}`
  );
  const badDiags = runOxlintJson(oxlintBin, oxlintConfigFile, [astBadFile]);
  const badCodes = new Set(badDiags.map((diag) => diag.code));
  for (const expected of expectedAstBadRules) {
    const slug = expected.split("/")[1];
    assert.ok(
      badCodes.has(`antidrift(${slug})`) || badCodes.has(expected),
      `Expected Oxlint to report ${expected} on algebraic ast-bad.tsx, got: ${JSON.stringify(badDiags)}`
    );
  }

  assertLayerDirectionAndConfine(projectDir, oxlintBin, repoRoot);
  await runTypedAlgebraicChecks(projectDir, repoRoot);
}
