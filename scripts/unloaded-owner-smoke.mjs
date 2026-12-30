import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createTypedEslint } from "./typed-eslint-smoke.mjs";

const deviceCallSchema = (declaration, payload) => `import { z } from "zod";
${declaration} deviceCallSchema = z.strictObject({
  deviceId: z.string(),
  payload: ${payload},
  attempts: z.number(),
});
`;

const readsCalls = `${deviceCallSchema("const", "z.string()")}
export const readCall = (text: string) => deviceCallSchema.parse(JSON.parse(text));
`;

export async function verifyUnloadedOwnersNeedImport(root) {
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  };
  const writePackage = (directory, dependencies, calls) => {
    const name = directory.split("/").at(-1);
    write(`${directory}/package.json`, JSON.stringify({ name, dependencies }));
    write(
      `${directory}/tsconfig.json`,
      JSON.stringify({ extends: "../../../tsconfig.json", include: ["*.ts"] })
    );
    write(`${directory}/calls.ts`, calls);
    return join(root, directory, "calls.ts");
  };
  write("pnpm-workspace.yaml", "packages: [packages/*, apps/*]");
  writePackage(
    "apps/device",
    { zod: "*" },
    deviceCallSchema("export const", "z.any()")
  );
  const linted = await createTypedEslint(root).lintFiles([
    writePackage("packages/apart", { zod: "*" }, readsCalls),
    writePackage("packages/dependent", { zod: "*", device: "*" }, readsCalls),
  ]);
  assert.deepEqual(
    linted.map(
      ({ messages }) =>
        messages.filter(({ message }) =>
          message.includes("restates the 3-field shape of exported")
        ).length
    ),
    [0, 1],
    "Only a package that depends on the owner can import its schema"
  );
}
