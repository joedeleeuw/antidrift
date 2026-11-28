import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const swallowedFailureBadSource = `
class ExpectedUpstreamError extends Error {}

export function swallowUnreadCatch(runTask: () => string): string | null {
  try {
    return runTask();
  } catch {
    return null;
  }
}

export function swallowFallthroughCatch(runTask: () => number): number {
  try {
    return runTask();
  } catch (caughtFailure) {
    if (caughtFailure instanceof ExpectedUpstreamError) return 503;
    return 502;
  }
}

export function swallowBroadErrorGuard(runTask: () => string): string | null {
  try {
    return runTask();
  } catch (caughtFailure) {
    if (caughtFailure instanceof Error) return null;
    throw caughtFailure;
  }
}

export function swallowTruthyErrorGuard(runTask: () => number): number {
  try {
    return runTask();
  } catch (caughtFailure) {
    if (caughtFailure) return 0;
    throw caughtFailure;
  }
}

export function swallowUnrelatedGuardNoBinding(runTask: () => number): number {
  try {
    return runTask();
  } catch {
    if (Math.random() > 0.5) return 0;
    throw new Error("unrelated guard fell through");
  }
}

export function swallowLoopLogContinue(
  entries: string[],
  parseEntry: (entry: string) => void
) {
  for (const entry of entries) {
    try {
      parseEntry(entry);
    } catch (caughtFailure) {
      console.error("entry rejected", caughtFailure);
      continue;
    }
  }
}

export async function swallowPromiseCatch(
  fetchReply: () => Promise<{ json: () => Promise<unknown> }>
) {
  const reply = await fetchReply();
  return reply.json().catch(() => undefined);
}

const configProfileSchema = z.object({
  profile: z.string(),
  fallbackTag: z.string().optional().catch(undefined),
});

export function directSafeParseField(rawProfile: unknown) {
  return configProfileSchema.safeParse(rawProfile).data;
}

export function conditionalSafeParseFallback(rawProfile: unknown) {
  const parsedProfile = configProfileSchema.safeParse(rawProfile);
  return parsedProfile.success ? parsedProfile.data : { profile: "default" };
}

export function classifyErrorByMessageText(runCommand: () => string): string {
  try {
    return runCommand();
  } catch (caughtFailure) {
    const message =
      caughtFailure instanceof Error ? caughtFailure.message.toLowerCase() : "";
    if (message.includes("not loaded")) return "not-loaded";
    throw caughtFailure;
  }
}

export function classifyStderrByRegex(procOutput: { stderr: string }): boolean {
  return /not a git repository/iu.test(procOutput.stderr);
}
`;

export const swallowedFailureGoodSource = `
class ExpectedMissingError extends Error {}

export async function narrowCatchAndCleanFinally(
  runTask: () => Promise<string>,
  handle: { close: () => Promise<void> }
): Promise<string | null> {
  try {
    return await runTask();
  } catch (caughtFailure) {
    if (caughtFailure instanceof ExpectedMissingError) return null;
    throw caughtFailure;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function guardedRethrowCatch(runTask: () => number): number {
  try {
    return runTask();
  } catch (caughtFailure) {
    if (!(caughtFailure instanceof ExpectedMissingError)) throw caughtFailure;
    return 404;
  }
}

export function enoentCodeOnlyCatch(runTask: () => string): string | null {
  try {
    return runTask();
  } catch (caughtFailure) {
    if (
      typeof caughtFailure === "object" &&
      caughtFailure !== null &&
      "code" in caughtFailure &&
      caughtFailure.code === "ENOENT"
    ) {
      return null;
    }
    throw caughtFailure;
  }
}

export function abortErrorCatch(runTask: () => string): string | null {
  try {
    return runTask();
  } catch (caughtFailure) {
    if (caughtFailure instanceof Error && caughtFailure.name === "AbortError") {
      return null;
    }
    throw caughtFailure;
  }
}

export function wrapAndThrowCatch(runTask: () => string): string {
  try {
    return runTask();
  } catch (caughtFailure) {
    throw new Error("Task execution failed", { cause: caughtFailure });
  }
}

const strictProfileSchema = z.object({ profile: z.string() });

export function strictSafeParseDecode(rawProfile: unknown) {
  const parsedProfile = strictProfileSchema.safeParse(rawProfile);
  if (!parsedProfile.success) {
    throw new Error("Invalid profile payload", { cause: parsedProfile.error });
  }
  return parsedProfile.data;
}
`;

export const swallowedFailureExpectedRules = [
  "antidrift/no-catch-substitute",
  "antidrift/no-silent-schema-default",
  "antidrift/no-error-text-classification",
];

export const swallowedFailureExpectedDiagnostics = [
  {
    ruleId: "antidrift/no-catch-substitute",
    message:
      "Catch block ignores the caught error and does not rethrow on every path; narrow for a specific expected failure and rethrow the rest.",
  },
  {
    ruleId: "antidrift/no-catch-substitute",
    message:
      "Catch block returns on a broad or unrelated condition instead of narrowing to a specific error class or structured error code.",
    count: 4,
  },
  {
    ruleId: "antidrift/no-catch-substitute",
    message:
      "Catch block fallthrough substitutes a fixed value or status for unrecognized errors instead of rethrowing.",
  },
  {
    ruleId: "antidrift/no-catch-substitute",
    message:
      "Catch block inside a loop or stream callback only logs and drops the failure; propagate the error or handle a specific expected failure.",
  },
  {
    ruleId: "antidrift/no-catch-substitute",
    message:
      "Promise `.catch` handler ignores the rejection and substitutes a value; handle a specific expected error and rethrow the rest.",
  },
  {
    ruleId: "antidrift/no-silent-schema-default",
    message:
      "Reading `.data` directly from `safeParse` discards validation failures as `undefined`; use `.parse(...)` or inspect `.success` and throw or report `.error`.",
  },
  {
    ruleId: "antidrift/no-silent-schema-default",
    message:
      "Branching on `safeParse().success` substitutes a fallback value on failure instead of throwing or reporting `.error`.",
  },
  {
    ruleId: "antidrift/no-silent-schema-default",
    message:
      "Schema `.catch(<value>)` silently substitutes a fallback on invalid input; remove `.catch(...)` and reject invalid input at the boundary.",
  },
  {
    ruleId: "antidrift/no-error-text-classification",
    message:
      "Classifying failures via .includes() on error.message is brittle; branch on a typed error class (`instanceof`), structured error code, or process exit status instead.",
  },
  {
    ruleId: "antidrift/no-error-text-classification",
    message:
      "Classifying failures via regex .test() on stderr is brittle; branch on a typed error class (`instanceof`), structured error code, or process exit status instead.",
  },
];

function runOxlintDiagnostics(oxlintBin, configFile, targetRel, cwd) {
  let stdout = "";
  try {
    stdout = execFileSync(
      oxlintBin,
      ["-c", configFile, "--format", "json", targetRel],
      { cwd, encoding: "utf8" }
    );
  } catch (error) {
    stdout = String(error.stdout ?? "");
  }
  return JSON.parse(stdout).diagnostics ?? [];
}

export function runSwallowedFailureOptInSmoke({
  workDir,
  repoRoot,
  oxlintBin,
}) {
  mkdirSync(join(workDir, "packages/shared"), { recursive: true });
  mkdirSync(join(workDir, "apps/client"), { recursive: true });
  const contractRel = "packages/shared/contract-schema.ts";
  const localRel = "apps/client/local-schema.ts";
  const optInSchemaConfigFile = join(workDir, "oxlint-schema-optin.json");
  const schemaWithDefault =
    'import { z } from "zod";\nexport const specSchema = z.object({ features: z.array(z.string()).default([]) });\n';
  writeFileSync(join(workDir, contractRel), schemaWithDefault, "utf8");
  writeFileSync(join(workDir, localRel), schemaWithDefault, "utf8");
  writeFileSync(
    optInSchemaConfigFile,
    JSON.stringify(
      {
        jsPlugins: [resolve(repoRoot, "src/oxlint-plugin/index.js")],
        rules: {
          "antidrift/no-silent-schema-default": [
            "error",
            { disallowDefaultInFiles: ["packages/shared/**"] },
          ],
        },
      },
      null,
      2
    ),
    "utf8"
  );
  const localDiags = runOxlintDiagnostics(
    oxlintBin,
    optInSchemaConfigFile,
    localRel,
    workDir
  );
  assert.equal(
    localDiags.length,
    0,
    "Expected disallowDefaultInFiles to ignore non-matching files"
  );
  const contractDiags = runOxlintDiagnostics(
    oxlintBin,
    optInSchemaConfigFile,
    contractRel,
    workDir
  );
  assert.ok(
    contractDiags.some(
      (diag) =>
        diag.code === "antidrift(no-silent-schema-default)" &&
        diag.message.includes(".default(...)")
    ),
    `Expected disallowDefaultInFiles to flag .default(...) on ${contractRel}, got: ${JSON.stringify(contractDiags)}`
  );
}
