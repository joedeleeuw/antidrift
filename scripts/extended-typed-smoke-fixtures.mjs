import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const extendedTypedGoodSource = `
export type RecursiveTree = "leaf" | RecursiveTree[];

export function parseRecursiveTree(wrapper: { tree: RecursiveTree }) {
  return z.array(z.unknown()).parse(wrapper.tree);
}

export function validateNonEmptyScores(batch: { scores: number[] }) {
  return z.array(z.number()).min(1).parse(batch.scores);
}

const NonEmptyUsersSchema = z.array(UserSchema).min(1);

export function validateNamedNonEmptyUsers(batch: { users: readonly User[] }) {
  return NonEmptyUsersSchema.parse(batch.users);
}

interface LocalOptionsBag {
  mode?: number;
}
function runWithLocalInterface(target: string, settings: LocalOptionsBag = {}) {
  const holder: LocalOptionsBag = settings;
  return { target, mode: holder.mode };
}
export const localInterfaceUsage = [
  runWithLocalInterface("a", { mode: 1 }),
  runWithLocalInterface("b"),
];

type SharedBaseSettings = { mode?: number };
type ReadSettings = SharedBaseSettings & { readOnly?: boolean };
type WriteSettings = SharedBaseSettings & { atomic?: boolean };

function readWithSettings(target: string, settings: ReadSettings = {}) {
  return { target, mode: settings.mode, readOnly: settings.readOnly };
}
function writeWithSettings(target: string, settings: WriteSettings = {}) {
  return { target, mode: settings.mode, atomic: settings.atomic };
}
export const sharedSettingsUsage = [
  readWithSettings("a"),
  readWithSettings("b", { readOnly: true }),
  writeWithSettings("c", { mode: 1, atomic: true }),
  writeWithSettings("d"),
];

export const DemoBillingInvoiceSchema = z
  .object({
    invoiceId: z.string(),
    customerId: z.string(),
    amountCents: z.number(),
    currency: z.string(),
  })
  .strict();

export const DemoAccountSubsetSchema = z
  .object({
    accountId: z.string(),
    tenantId: z.string(),
    createdAt: z.number(),
  })
  .strict();
`;

export const extendedTypedBadSource = `
export function decodeMemberUsers(batch: { users: readonly User[] }) {
  return z.array(UserSchema).parse(batch.users);
}

export type WriteRecordOptions = {
  mode?: number;
  expectedDestination?: string;
};

export function writeRecord(
  path: string,
  contents: string,
  options: WriteRecordOptions = {}
) {
  return { path, contents, mode: options.mode, expected: options.expectedDestination };
}

export const writtenRecords = [
  writeRecord("/tmp/a", "one"),
  writeRecord("/tmp/b", "two", { mode: 0o600 }),
];

export interface LocalDemoAccountRecord {
  accountId: string;
  tenantId: string;
  email: string;
  tier: string;
  createdAt: number;
}

export interface DemoAccountSummary {
  accountId: string;
  tenantId: string;
  email: string;
}

export type LocalDemoAccountTier = "free" | "pro" | "enterprise";
`;

export const extendedTypedBadDiagnostics = [
  {
    ruleId: "antidrift/no-redundant-schema-parse",
    message:
      "Expression 'batch.users' is already typed as a decoded schema output; reuse the typed value instead of re-parsing.",
  },
  {
    ruleId: "antidrift/optional-input-earns-optionality",
    message:
      "Optional input 'expectedDestination' is never passed by any of its 2 call sites; delete it.",
  },
  {
    ruleId: "antidrift/no-structural-type-fork",
    message:
      "Type 'LocalDemoAccountRecord' restates the 5-field shape of exported 'DemoAccountRecord' (index.d.ts); import that owner instead of forking a local copy.",
  },
  {
    ruleId: "antidrift/no-structural-type-fork",
    message:
      "Type 'DemoAccountSummary' re-declares 3 of 5 fields already owned by 'DemoAccountRecord' (index.d.ts); derive with `Pick<DemoAccountRecord, ...>` or import `DemoAccountRecord` instead of forking a partial copy.",
  },
  {
    ruleId: "antidrift/no-structural-type-fork",
    message:
      "Type 'LocalDemoAccountTier' restates the 3-member union of exported 'DemoAccountTier' (index.d.ts); import that owner instead of redeclaring its literal values.",
  },
];

export function writeDemoSdkFixture(workDir) {
  mkdirSync(join(workDir, "node_modules/@demo/sdk"), { recursive: true });
  writeFileSync(
    join(workDir, "node_modules/@demo/sdk/package.json"),
    JSON.stringify({
      name: "@demo/sdk",
      version: "1.0.0",
      types: "index.d.ts",
    }),
    "utf8"
  );
  writeFileSync(
    join(workDir, "node_modules/@demo/sdk/index.d.ts"),
    `declare module "@demo/sdk" {
  export type DemoAccountTier = "free" | "pro" | "enterprise";
  export interface DemoAccountRecord {
    accountId: string;
    tenantId: string;
    email: string;
    tier: string;
    createdAt: number;
  }
  export interface DemoBillingInvoice {
    invoiceId: string;
    customerId: string;
    amountCents: number;
    currency: string;
  }
}
`,
    "utf8"
  );
}
