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
import { buffer as consumeBodyBuffer } from "node:stream/consumers";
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

export async function groupedCountSlice(db: { query: (sql: string) => Promise<Array<{ count: number; user_id: string }>> }) {
  const rows = await db.query("SELECT COUNT(*), user_id FROM events GROUP BY user_id");
  return rows.slice(0, 20);
}

export function hangingPromiseAll(emitter: { once: (ev: string, fn: () => void) => void }) {
  return Promise.all([
    new Promise<void>((resolve) => {
      emitter.once("done", resolve);
    }),
  ]);
}

export const badQueryOptions = {
  queryKey: ["items", Date.now()],
  gcTime: 0,
};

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
type ClosedMode = "a" | "b";
export const partialClosedTable = { a: 1 } satisfies Partial<Record<ClosedMode, number>>;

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

export function redundantSwitchGuard(kind: "a" | "b", flag: boolean) {
  switch (kind) {
    case "a":
      if (flag) return "same";
      return "same";
    default:
      return "other";
  }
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

export async function finallyUnsignaledFetch(url: string, signal: AbortSignal) {
  try {
    return await fetch(url, { method: "GET", signal });
  } finally {
    await fetch(url, { method: "DELETE" });
  }
}

export async function normalPathDroppedSignalFetch(
  url: string,
  signal: AbortSignal
) {
  return fetch(url, { method: "GET", signal: AbortSignal.timeout(5000) });
}

export async function POST(stream) {
  return consumeBodyBuffer(stream);
}

export async function readInboundReqBodyStream(req: Request) {
  return consumeBodyBuffer(req.body!);
}
`;

const astGoodSource = `
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { buffer as readChildBuffer } from "node:stream/consumers";
import { useMemo } from "react";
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
export const openPartialLookup = { alpha: 1 } as const satisfies Partial<Record<string, number>>;

export function sideEffectGuard(flush: () => boolean) {
  if (flush()) return "done";
  return "done";
}

export function overloadNarrowingGuard(payload: string | ArrayBuffer) {
  if (typeof payload === "string") {
    return Buffer.from(payload);
  }
  return Buffer.from(payload);
}

export function distinctRawTemplates({ escaped }: { escaped: boolean }) {
  if (escaped) {
    return String.raw\`\\.\`;
  }
  return String.raw\`.\`;
}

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

export async function finallyExplicitSignalFetch(
  url: string,
  signal: AbortSignal
) {
  try {
    return await fetch(url, { method: "GET", signal });
  } finally {
    await fetch(url, {
      method: "DELETE",
      signal: AbortSignal.timeout(5000),
    });
  }
}

export async function readChildProcessStdioGood(child: {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
}) {
  const [stdoutBytes, stderrBytes] = await Promise.all([
    readChildBuffer(child.stdout),
    readChildBuffer(child.stderr),
  ]);
  return { stdoutBytes, stderrBytes };
}

export function distinctWhitespace({
  preserveDoubleSpace,
}: {
  preserveDoubleSpace: boolean;
}) {
  if (preserveDoubleSpace) {
    return "a  b";
  }
  return "a b";
}

export function useLoadedEmpty(query: { isLoading: boolean; data: string[] }) {
  const fallback = useMemo(() => query.data, [query.data]);
  if (!query.isLoading && fallback.length === 0) {
    return [];
  }
  return fallback;
}

export function settledPromiseAll() {
  return Promise.all([
    new Promise<number>((resolve) => resolve(42)),
    Promise.resolve(7),
  ]);
}

export async function txSequentialLoop(
  db: { transaction: (fn: (tx: { query: (sql: string, args: unknown[]) => Promise<void> }) => Promise<void>) => Promise<void> },
  ids: string[]
) {
  await db.transaction(async (tx) => {
    for (const id of ids) {
      await tx.query("INSERT INTO items VALUES ($1)", [id]);
    }
  });
}

export async function dependentPaginationLoop(startUrl: string) {
  let nextUrl: string | null = startUrl;
  const pages: Response[] = [];
  while (nextUrl) {
    const resp = await fetch(nextUrl, { signal: AbortSignal.timeout(5000) });
    pages.push(resp);
    nextUrl = resp.headers.get("next");
  }
  return pages;
}

export async function scalarCount(db: { query: (sql: string) => Promise<Array<{ count: number }>> }) {
  const rows = await db.query("SELECT COUNT(*) FROM events");
  return rows.slice(0, 1);
}

export const goodQueryOptions = {
  queryKey: ["items", "stable"],
  staleTime: 0,
};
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

export function useToggle(): [boolean, () => void] {
  return [false, () => {}];
}

export async function readJson<T>(_url: URL): Promise<T> {
  return {} as T;
}

type PrivateWorkflowState = "open" | "closed" | "archived";
export const privateWorkflowSample: PrivateWorkflowState = "open";
`;

const typedAlgebraicBadSource = `
import type { IncomingMessage } from "node:http";
import { buffer as consumeTypedBuffer } from "node:stream/consumers";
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

interface NullableTombstone {
  id: string;
  obsolete?: never;
}
export type MaybeNullableTombstone = NullableTombstone | undefined;

export async function readPhantomD1(db: FakeD1Database) {
  return db.prepare("SELECT id, title FROM items LIMIT 1").first<{ id: string; title: string }>();
}

export const erasedGeneric = identityBox<Record<string, unknown>>({ ok: true });

export async function unboundedInboundHandler(request: Request) {
  return request.json();
}

export async function unboundedIncomingMessage(req: IncomingMessage) {
  return consumeTypedBuffer(req);
}

export async function unboundedRequestBodyStream(request: Request) {
  return consumeTypedBuffer(request.body!);
}

export async function fakeCapForAwaitLoop(request: Request) {
  const chunks: Uint8Array[] = [];
  if (!request.body) return chunks;
  for await (const chunk of request.body) {
    if (chunk.length < 1) break;
    chunks.push(chunk);
  }
  return chunks;
}

export async function fakeCapInboundLoop(request: Request) {
  const chunks: Uint8Array[] = [];
  const reader = request.body?.getReader();
  if (!reader) return chunks;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length < 1) break;
      chunks.push(value);
    }
    return chunks;
  } finally {
    reader.releaseLock();
  }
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
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { buffer as readTypedBuffer } from "node:stream/consumers";
import { z } from "zod";
import {
  type FakeD1Database,
  type RichDomainEntity,
  projectIdSchema,
  readJson,
  useToggle,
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

export const unknownPayloadPromise = readJson<unknown>(
  new URL("https://example.com")
);

async function emptyList<T>(): Promise<T[]> {
  return [];
}
export const emptyItems = emptyList<{ id: string }>();

export interface IncompatibleSubsetTypes {
  id: number;
  title: boolean;
  subtitle: number;
  status: number;
}

export async function realCapInboundLoop(request: Request) {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = request.body?.getReader();
  if (!reader) return chunks;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 1024) throw new Error("too large");
      chunks.push(value);
    }
    return chunks;
  } finally {
    reader.releaseLock();
  }
}

export async function readSpawnStdioGood(cmd: string) {
  const child = spawn(cmd, [], { stdio: ["ignore", "pipe", "pipe"] });
  const [stdout, stderr] = await Promise.all([
    readTypedBuffer(child.stdout),
    readTypedBuffer(child.stderr),
  ]);
  return { stdout, stderr };
}

export async function readNonIncomingReadableGood(stream: Readable) {
  return readTypedBuffer(stream);
}

export function ToggleLeaf({
  toggle,
}: {
  toggle: ReturnType<typeof useToggle>;
}) {
  return <button onClick={toggle[1]}>{String(toggle[0])}</button>;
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

export type MutuallyExclusiveTarget =
  | { url: string; filePath?: never }
  | { url?: never; filePath: string };

interface CardPaymentVariant {
  cardId: string;
  iban?: never;
}
interface BankPaymentVariant {
  cardId?: never;
  iban: string;
}
export type PaymentVariant = CardPaymentVariant | BankPaymentVariant;

export type RedactedEntity = Omit<RichDomainEntity, "archivedAt"> & {
  archivedAt?: never;
};

export type ConditionalExclusion<Mode extends boolean> = Mode extends true
  ? { waitMs: number; skipLocked?: never }
  : { waitMs?: never; skipLocked: boolean };

export function isCheckedPair(
  raw: unknown
): raw is { id: string; title: string } {
  return (
    typeof raw === "object" &&
    raw !== null &&
    "id" in raw &&
    "title" in raw &&
    typeof raw.id === "string" &&
    typeof raw.title === "string"
  );
}
`;

const expectedAstBadRules = [
  "antidrift/no-timing-safe-equal-length-oracle",
  "antidrift/no-async-io-hazard",
  "antidrift/no-unbounded-or-unindexed-sql",
  "antidrift/unknown-input-must-be-decoded",
  "antidrift/no-appeasement-erasure",
  "antidrift/no-compat-names",
  "antidrift/no-redundant-guard",
  "antidrift/no-query-envelope-leak",
  "antidrift/no-pass-through-parameters",
  "antidrift/require-query-key-factory",
  "antidrift/require-query-signal",
  "antidrift/require-bounded-body-read",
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
  mkdirSync(join(projectDir, "node_modules/@types"), { recursive: true });
  symlinkSync(
    resolve(repoRoot, "node_modules/zod"),
    join(projectDir, "node_modules/zod"),
    "dir"
  );
  symlinkSync(
    resolve(repoRoot, "node_modules/@types/node"),
    join(projectDir, "node_modules/@types/node"),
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
  const privateUnionFile = join(projectDir, "typed-suite/z-private-union.ts");
  writeFileSync(badFile, typedAlgebraicBadSource, "utf8");
  writeFileSync(goodFile, typedAlgebraicGoodSource, "utf8");
  writeFileSync(
    privateUnionFile,
    `type LocalWorkflowState = "open" | "closed" | "archived";\nexport const localWorkflowSample: LocalWorkflowState = "closed";\n`,
    "utf8"
  );
  return { badFile, goodFile, privateUnionFile };
}

function createTypedSmokeEslint(projectDir) {
  return new ESLint({
    cwd: projectDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: {
            projectService: { EXPERIMENTAL_backend: "tsgo" },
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
}

async function runTypedAlgebraicChecks(projectDir, repoRoot) {
  const { badFile, goodFile, privateUnionFile } = writeTypedAlgebraicFiles(
    projectDir,
    repoRoot
  );
  const eslint = createTypedSmokeEslint(projectDir);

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
  const boundedReadHits = badReport.messages.filter(
    (diag) => diag.ruleId === "antidrift/require-bounded-body-read"
  );
  assert.equal(
    boundedReadHits.length,
    5,
    `Expected 5 require-bounded-body-read hits (request.json(), IncomingMessage, Request.body, fakeCapForAwaitLoop, fakeCapInboundLoop), got: ${JSON.stringify(boundedReadHits)}`
  );
  const tombstoneHits = badReport.messages.filter(
    (diag) =>
      diag.ruleId === "antidrift/no-structural-type-fork" &&
      diag.message.includes("tombstone properties")
  );
  assert.equal(
    tombstoneHits.length,
    2,
    `Expected 2 tombstone prop?: never diagnostics (ForbiddenPropShape + NullableTombstone), got: ${JSON.stringify(tombstoneHits)}`
  );

  const [privateUnionReport] = await eslint.lintFiles([privateUnionFile]);
  assert.ok(
    privateUnionReport.messages.some(
      (diag) =>
        diag.ruleId === "antidrift/no-structural-type-fork" &&
        diag.message.includes("duplicates the 3-member union")
    ),
    `Expected loaded-file duplicate private union diagnostic, got: ${JSON.stringify(privateUnionReport.messages)}`
  );
}

function assertAstBadDiagnostics(badDiags) {
  const badCodes = new Set(badDiags.map((diag) => diag.code));
  for (const expected of expectedAstBadRules) {
    const slug = expected.split("/")[1];
    assert.ok(
      badCodes.has(`antidrift(${slug})`) || badCodes.has(expected),
      `Expected Oxlint to report ${expected} on algebraic ast-bad.tsx, got: ${JSON.stringify(badDiags)}`
    );
  }
  const badMessages = badDiags.map((diag) => diag.message ?? "");
  for (const needle of [
    "gcTime: 0",
    "non-deterministic",
    "truncated with `.slice(...)`",
    "`reject` callback is never used",
    "Partial cancels the totality check",
  ]) {
    assert.ok(
      badMessages.some((message) => message.includes(needle)),
      `Expected AST smoke diagnostic containing ${JSON.stringify(needle)}, got: ${JSON.stringify(badMessages)}`
    );
  }
  const redundantGuardHits = badDiags.filter(
    (diag) =>
      diag.code === "antidrift(no-redundant-guard)" ||
      diag.code === "antidrift/no-redundant-guard"
  );
  assert.equal(
    redundantGuardHits.length,
    2,
    `Expected 2 no-redundant-guard diagnostics (block + switch case), got: ${JSON.stringify(redundantGuardHits)}`
  );
  const querySignalHits = badDiags.filter(
    (diag) =>
      diag.code === "antidrift(require-query-signal)" ||
      diag.code === "antidrift/require-query-signal"
  );
  assert.equal(
    querySignalHits.length,
    3,
    `Expected 3 require-query-signal diagnostics (unthreadedAbortFetch, finallyUnsignaledFetch, normalPathDroppedSignalFetch), got: ${JSON.stringify(querySignalHits)}`
  );
  const astBoundedReadHits = badDiags.filter(
    (diag) =>
      diag.code === "antidrift(require-bounded-body-read)" ||
      diag.code === "antidrift/require-bounded-body-read"
  );
  assert.equal(
    astBoundedReadHits.length,
    2,
    `Expected 2 AST require-bounded-body-read diagnostics (POST untyped stream + req.body), got: ${JSON.stringify(astBoundedReadHits)}`
  );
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
  assertAstBadDiagnostics(
    runOxlintJson(oxlintBin, oxlintConfigFile, [astBadFile])
  );

  assertLayerDirectionAndConfine(projectDir, oxlintBin, repoRoot);
  await runTypedAlgebraicChecks(projectDir, repoRoot);
}
