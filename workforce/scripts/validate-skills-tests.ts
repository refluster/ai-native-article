// Negative tests for the J15 config_schema checks in validate-skills.mjs
// (PR #920 finding A2/owen). A validator nobody has seen fail is a validator
// nobody knows works: each J15 id is proven here to reject what it claims to.

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKFORCE_ROOT = join(SCRIPTS_DIR, "..");
const SKILL = "discord-heartbeat"; // smallest real bundle; its meta is the baseline

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Run the real validator against a copy of one real skill with `config_schema` set. */
function run(configSchema: unknown): { code: number; output: string } {
  const root = mkdtempSync(join(tmpdir(), "wf-skills-"));
  temps.push(root);
  cpSync(join(WORKFORCE_ROOT, "scripts"), join(root, "wf", "scripts"), { recursive: true });
  cpSync(join(WORKFORCE_ROOT, "skills", SKILL), join(root, "wf", "skills", SKILL), { recursive: true });
  // The validator imports pr-autopilot's helper modules by relative path.
  cpSync(join(WORKFORCE_ROOT, "skills", "pr-autopilot"), join(root, "wf", "skills", "pr-autopilot"), { recursive: true });
  const metaPath = join(root, "wf", "skills", SKILL, "meta.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  if (configSchema !== undefined) meta.config_schema = configSchema;
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  try {
    const output = execFileSync(process.execPath, [join(root, "wf", "scripts", "validate-skills.mjs")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

describe("validate-skills — J15 config_schema", () => {
  it("accepts a well-formed schema", () => {
    const { code, output } = run({ required: ["a"], properties: { a: { type: "string" } }, additionalProperties: false });
    expect(output).not.toContain("J15");
    expect(code).toBe(0);
  });

  it.each([
    ["J15-config-schema-shape", ["not", "an", "object"]],
    ["J15-config-schema-required", { required: "a" }],
    ["J15-config-schema-required", { required: ["a", 2] }],
    ["J15-config-schema-properties", { properties: [] }],
    ["J15-config-schema-additional", { additionalProperties: "no" }],
    ["J15-config-schema-prop", { properties: { a: "string" } }],
    ["J15-config-schema-prop-type", { properties: { a: { type: "integer" } } }],
    ["J15-config-schema-enum", { properties: { a: { enum: "x" } } }],
    ["J15-config-schema-type-enum", { properties: { a: { type: "string", enum: ["x"] } } }],
  ])("rejects with %s", (id, schema) => {
    const { code, output } = run(schema);
    expect(code).toBe(1);
    expect(output).toContain(id);
  });
});
