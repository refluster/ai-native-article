// Unit tests for shared/agent-config.ts — the ADR-0007 write-time
// validator. Ports the checks that used to live in CI
// (workforce/scripts/validate-agent-json.mjs) plus the blast-radius
// guards, so each rule gets a direct accept/reject pair here.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ConfigSchema } from "./skill.js";
import {
  validateAgentCreate,
  validateBudgetOverride,
  validateConfigSchema,
  validateIdentityCoherence,
  validateIdentityPatch,
  W3_BUDGET_CAP_USD,
  type IdentityPatchContext,
} from "./agent-config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const ctx = (over: Partial<IdentityPatchContext> = {}): IdentityPatchContext => ({
  otherAgentsEffectiveBudgetUsd: 0,
  skillOwners: (name) => (name === "feed-post" ? ["sora", "ren"] : undefined),
  ...over,
});

const rules = (patch: Record<string, unknown>, c = ctx()) =>
  validateIdentityPatch(patch, c).map((x) => x.rule);

const ccrBinding = (over: Record<string, unknown> = {}, trigger: Record<string, unknown> = {}) => ({
  skill: "feed-post",
  executor: "claude-code-routine",
  routine_spec: "workforce/docs/routines/feed-post.md",
  trigger: { scheduler: "eventbridge", cron: "cron(15 3 ? * * *)", ...trigger },
  ...over,
});

describe("validateIdentityPatch — scalar fields", () => {
  it("accepts a well-formed full identity patch", () => {
    expect(
      rules({
        first_name: "Sora",
        last_name: "Aoki",
        residence: "Sapporo, Japan",
        role: "Editorial writer",
        model: "anthropic:claude-sonnet-4-6",
        prompt_version: "1.4.0",
        budget_monthly_usd_default: 20,
        default_project: "agent-workforce",
        streams: ["editorial"],
        bindings: [ccrBinding()],
      }),
    ).toEqual([]);
  });

  it("rejects empty names, malformed residence, empty role", () => {
    expect(rules({ first_name: "" })).toContain("S3-name");
    expect(rules({ residence: "Sapporo" })).toContain("S3-residence");
    expect(rules({ role: "" })).toContain("S4-role");
  });

  it("enforces the model allowlist (provider prefix)", () => {
    expect(rules({ model: "anthropic:claude-sonnet-4-6" })).toEqual([]);
    expect(rules({ model: "openai:gpt-5" })).toContain("S5-model");
    expect(rules({ model: "claude-sonnet-4-6" })).toContain("S5-model");
  });

  it("requires semver prompt_version", () => {
    expect(rules({ prompt_version: "1.4" })).toContain("S7-semver");
    expect(rules({ prompt_version: "1.4.0" })).toEqual([]);
  });

  it("validates system_prompt: non-empty, under the G2 size ceiling", () => {
    expect(rules({ system_prompt: "" })).toContain("S16-system-prompt");
    expect(rules({ system_prompt: "   " })).toContain("S16-system-prompt");
    expect(rules({ system_prompt: "x".repeat(32 * 1024 + 1) })).toContain("G2-prompt-size");
    expect(rules({ system_prompt: "You are Sora, an editorial writer." })).toEqual([]);
  });

  it("validates profile blocks and org edges (ADR-0007 step 6a)", () => {
    expect(rules({ owner_email: 42 })).toContain("S14-owner-email");
    expect(rules({ owner_email: null })).toEqual([]);
    expect(rules({ jd: "not-an-object" })).toContain("S17-profile-block");
    expect(rules({ jd: ["array"] })).toContain("S17-profile-block");
    expect(rules({ jd: null })).toEqual([]);
    expect(rules({ jd: { mission: "x".repeat(17 * 1024) } })).toContain("G3-profile-size");
    expect(rules({ experience: { highlights: [] }, memory: { notes: [] } })).toEqual([]);
    expect(rules({ reports_to: ["maya"], lateral: [] })).toEqual([]);
    expect(rules({ reports_to: ["Maya!"] })).toContain("S18-org-edges");
    expect(rules({ lateral: "maya" })).toContain("S18-org-edges");
  });

  it("requires non-empty allowed streams", () => {
    expect(rules({ streams: [] })).toContain("S11-streams");
    expect(rules({ streams: ["editorial", "bogus"] })).toContain("S11-stream-value");
  });
});

describe("validateIdentityPatch — budget ceilings (W-3)", () => {
  it("rejects non-positive budgets", () => {
    expect(rules({ budget_monthly_usd_default: 0 })).toContain("S8-budget");
    expect(rules({ budget_monthly_usd_default: -5 })).toContain("S8-budget");
  });

  it("rejects a default that pushes the aggregate over the cap", () => {
    const c = ctx({ otherAgentsEffectiveBudgetUsd: W3_BUDGET_CAP_USD - 10 });
    expect(rules({ budget_monthly_usd_default: 10 }, c)).toEqual([]);
    expect(rules({ budget_monthly_usd_default: 11 }, c)).toContain("W3-cap");
  });

  it("applies the same ceiling to the operational override; null clears", () => {
    const c = { otherAgentsEffectiveBudgetUsd: W3_BUDGET_CAP_USD - 10 };
    expect(validateBudgetOverride(10, c)).toEqual([]);
    expect(validateBudgetOverride(11, c).map((x) => x.rule)).toContain("W3-cap");
    expect(validateBudgetOverride(null, c)).toEqual([]);
    expect(validateBudgetOverride("12", c).map((x) => x.rule)).toContain("S8-budget");
  });
});

describe("validateIdentityPatch — bindings", () => {
  it("rejects non-array bindings and non-object entries", () => {
    expect(rules({ bindings: "nope" })).toContain("S9-bindings");
    expect(rules({ bindings: [42] })).toContain("S9-binding-object");
  });

  describe("S9-binding-duplicate — one (skill, project) per agent", () => {
    const bound = (skill: string, project_id: string, cron: string) =>
      ccrBinding({ skill, project_id }, { scheduler: "external", invoked_by: "api", cron });

    it("rejects the live grace shape: the same skill twice on one project", () => {
      // grace, 2026-09-07: daily-research@agent-workforce at cron(20 13 ? * * *)
      // AND at cron(20 0/2 ? * * *) — the second firing 12x a day.
      const violations = validateIdentityPatch(
        {
          bindings: [
            bound("feed-post", "agent-workforce", "cron(20 13 ? * * *)"),
            bound("feed-post", "agent-workforce", "cron(20 0/2 ? * * *)"),
          ],
        },
        ctx(),
      );
      const dup = violations.filter((x) => x.rule === "S9-binding-duplicate");
      expect(dup).toHaveLength(1);
      // Points at the SECOND one — the first is the keeper — and names both.
      expect(dup[0]!.field).toBe("bindings[1]");
      expect(dup[0]!.msg).toContain("bindings[0]");
    });

    it("accepts the same skill on two different projects", () => {
      // ren really does hold issue-implement on both agent-workforce and asp-cloud.
      expect(
        rules({
          bindings: [
            bound("feed-post", "agent-workforce", "cron(20 13 ? * * *)"),
            bound("feed-post", "asp-cloud", "cron(20 13 ? * * *)"),
          ],
        }),
      ).toEqual([]);
    });

    it("accepts two different skills on one project", () => {
      const both = ctx({ skillOwners: (n) => (n === "feed-post" || n === "daily-research" ? ["grace"] : undefined) });
      expect(
        rules(
          {
            bindings: [
              bound("feed-post", "agent-workforce", "cron(20 13 ? * * *)"),
              bound("daily-research", "agent-workforce", "cron(40 13 ? * * *)"),
            ],
          },
          both,
        ),
      ).toEqual([]);
    });

    it("flags each extra occurrence, not just the second", () => {
      const dup = validateIdentityPatch(
        {
          bindings: [
            bound("feed-post", "agent-workforce", "cron(1 1 ? * * *)"),
            bound("feed-post", "agent-workforce", "cron(2 2 ? * * *)"),
            bound("feed-post", "agent-workforce", "cron(3 3 ? * * *)"),
          ],
        },
        ctx(),
      ).filter((x) => x.rule === "S9-binding-duplicate");
      expect(dup.map((x) => x.field)).toEqual(["bindings[1]", "bindings[2]"]);
    });

    it("treats a missing project_id as its own key rather than matching every binding", () => {
      const withNoProject = { skill: "feed-post", executor: "lambda" };
      const dup = validateIdentityPatch(
        { bindings: [withNoProject, { ...withNoProject }] },
        ctx(),
      ).filter((x) => x.rule === "S9-binding-duplicate");
      expect(dup).toHaveLength(1);
    });

    it("does not pile a duplicate violation onto a malformed binding", () => {
      // 42 and {} already have their own violations; they must not also
      // collide with each other on an empty key.
      const dup = validateIdentityPatch({ bindings: [42, {}, {}] }, ctx()).filter(
        (x) => x.rule === "S9-binding-duplicate",
      );
      expect(dup).toEqual([]);
    });

    it("a single binding is never a duplicate", () => {
      expect(rules({ bindings: [ccrBinding()] })).toEqual([]);
    });
  });

  it("cross-checks skill existence against SKILL rows", () => {
    expect(rules({ bindings: [ccrBinding({ skill: "ghost-skill" })] })).toContain(
      "R8-binding-skill-exists",
    );
  });

  it("rejects a NEW binding to an archived skill (ADR-0017 soft delete)", () => {
    const c = ctx({
      skillOwners: (name) => (name === "old-skill" || name === "feed-post" ? ["sora"] : undefined),
      skillStatus: (name) => (name === "old-skill" ? "archived" : "active"),
    });
    expect(rules({ bindings: [ccrBinding({ skill: "old-skill" })] }, c)).toContain(
      "R8-binding-skill-archived",
    );
    // active skills bind fine under the same ctx
    expect(rules({ bindings: [ccrBinding()] }, c)).toEqual([]);
    // callers that don't resolve status (no skillStatus) skip the check
    expect(rules({ bindings: [ccrBinding()] })).toEqual([]);
  });

  it("does NOT gate binding on ownership (adr-0012): a non-owner may bind any existing skill", () => {
    // "maya" is not in feed-post's owners[] (["sora", "ren"]) — still allowed.
    expect(rules({ bindings: [ccrBinding()] })).toEqual([]);
    expect(rules({ bindings: [ccrBinding()] })).not.toContain("R8-binding-skill-owner");
  });

  it("enforces the ADR-0005 executor allowlist", () => {
    expect(rules({ bindings: [ccrBinding({ executor: "lambda" })] })).toContain(
      "S9-binding-executor",
    );
  });

  it("requires cron(...) form for eventbridge triggers", () => {
    expect(
      rules({ bindings: [ccrBinding({}, { cron: "15 3 * * *" })] }),
    ).toContain("S9-binding-cron");
  });

  it("G1 cadence floor: rejects sub-hourly crons", () => {
    expect(rules({ bindings: [ccrBinding({}, { cron: "cron(*/5 * ? * * *)" })] })).toContain(
      "G1-cadence-floor",
    );
    expect(rules({ bindings: [ccrBinding({}, { cron: "cron(* 3 ? * * *)" })] })).toContain(
      "G1-cadence-floor",
    );
    expect(rules({ bindings: [ccrBinding({}, { cron: "cron(0,30 3 ? * * *)" })] })).toContain(
      "G1-cadence-floor",
    );
    expect(rules({ bindings: [ccrBinding()] })).toEqual([]);
  });

  it("requires invoked_by for external scheduler and project_id for CCR-batched bindings", () => {
    expect(
      rules({ bindings: [ccrBinding({}, { scheduler: "external", cron: undefined })] }),
    ).toContain("S9-binding-external-invoked-by");
    expect(
      rules({
        bindings: [ccrBinding({}, { scheduler: "external", invoked_by: "api", cron: undefined })],
      }),
    ).toContain("S9-binding-ccr-batch-project");
    expect(
      rules({
        bindings: [
          ccrBinding(
            { project_id: "agent-workforce" },
            { scheduler: "external", invoked_by: "api", cron: undefined },
          ),
        ],
      }),
    ).toEqual([]);
  });

  it("requires routine_spec for CCR bindings", () => {
    expect(rules({ bindings: [ccrBinding({ routine_spec: undefined })] })).toContain(
      "S9-binding-routine-spec",
    );
  });

  it("#574: accepts a well-formed bound_at, and bindings without one (pre-existing bindings)", () => {
    expect(rules({ bindings: [ccrBinding({ bound_at: "2026-08-12T03:41:30Z" })] })).toEqual([]);
    expect(rules({ bindings: [ccrBinding()] })).toEqual([]);
  });

  it("#574: rejects a bound_at that isn't a parseable ISO instant", () => {
    expect(rules({ bindings: [ccrBinding({ bound_at: "not-a-date" })] })).toContain(
      "S9-binding-bound-at",
    );
    expect(rules({ bindings: [ccrBinding({ bound_at: 12345 })] })).toContain(
      "S9-binding-bound-at",
    );
  });
});

describe("validateIdentityCoherence — S19 role ↔ prompt header title (ML-014)", () => {
  const coherence = (effective: Record<string, unknown>) =>
    validateIdentityCoherence(effective).map((x) => x.rule);

  it("accepts a matching header title and role", () => {
    expect(
      coherence({
        role: "President",
        system_prompt: "# Maya Okonkwo — President — San Francisco, US\n\nBody.",
      }),
    ).toEqual([]);
  });

  it("rejects a header title that disagrees with role (the maya incident)", () => {
    expect(
      coherence({
        role: "President",
        system_prompt: "# Maya Okonkwo — Founder — San Francisco, US\n\nBody.",
      }),
    ).toEqual(["S19-role-prompt-title"]);
  });

  it("does not constrain prompts without the header convention", () => {
    expect(coherence({ role: "President", system_prompt: "You are Maya." })).toEqual([]);
    expect(coherence({ role: "President", system_prompt: "# Maya Okonkwo\n\nBody." })).toEqual([]);
  });

  it("skips when role or prompt is absent (structural rules own those)", () => {
    expect(coherence({ system_prompt: "# A — B — C" })).toEqual([]);
    expect(coherence({ role: "President" })).toEqual([]);
  });

  it("trims whitespace around the title segment", () => {
    expect(
      coherence({
        role: "VP, Finance & Capital Strategy",
        system_prompt: "# Silas Brandt —  VP, Finance & Capital Strategy  — New York, NY, US",
      }),
    ).toEqual([]);
  });

  it("is enforced on create via validateAgentCreate", () => {
    const body = {
      slug: "testa",
      first_name: "Test",
      last_name: "Agent",
      residence: "Osaka, JP",
      role: "Engineer",
      model: "anthropic:claude-sonnet-4-6",
      prompt_version: "0.1.0",
      budget_monthly_usd_default: 1,
      default_project: "agent-workforce",
      streams: ["internal"],
      bindings: [],
      system_prompt: "# Test Agent — Designer — Osaka, JP\n\nBody.",
    };
    expect(validateAgentCreate(body, ctx()).map((x) => x.rule)).toContain(
      "S19-role-prompt-title",
    );
    expect(
      validateAgentCreate(
        { ...body, system_prompt: "# Test Agent — Engineer — Osaka, JP\n\nBody." },
        ctx(),
      ).map((x) => x.rule),
    ).toEqual([]);
  });
});

describe("validateConfigSchema — FU-018 per-skill config schema validation", () => {
  const schema = (over: Partial<ConfigSchema> = {}): ConfigSchema => ({
    required: ["lens_name"],
    properties: {
      lens_name: { type: "string" },
      model_override: { type: "string" },
      tag_count: { type: "number" },
      flags: { type: "array" },
      status: { enum: ["draft", "published"] },
    },
    additionalProperties: false,
    ...over,
  });

  it("accepts a config that satisfies the full schema", () => {
    expect(
      validateConfigSchema(schema(), { lens_name: "weekly", model_override: "anthropic:claude-sonnet-4-6" }, "bindings[0]"),
    ).toEqual([]);
  });

  it("S9-config-required: flags a missing required key", () => {
    const v = validateConfigSchema(schema(), {}, "bindings[0]");
    expect(v.map((x) => x.rule)).toContain("S9-config-required");
    expect(v[0]!.msg).toContain('"lens_name"');
  });

  it("S9-config-type: flags a type mismatch", () => {
    const v = validateConfigSchema(schema(), { lens_name: "ok", tag_count: "five" }, "bindings[0]");
    expect(v.map((x) => x.rule)).toContain("S9-config-type");
    expect(v[0]!.msg).toContain('"number"');
    expect(v[0]!.msg).toContain('"string"');
  });

  it("S9-config-type: accepts array typed as array (not typeof)", () => {
    expect(
      validateConfigSchema(schema(), { lens_name: "ok", flags: ["a", "b"] }, "bindings[0]"),
    ).toEqual([]);
  });

  it("S9-config-type: rejects a plain object when array is expected", () => {
    const v = validateConfigSchema(schema(), { lens_name: "ok", flags: { a: 1 } }, "bindings[0]");
    expect(v.map((x) => x.rule)).toContain("S9-config-type");
  });

  it("S9-config-enum: flags a value not in the allowed list", () => {
    const v = validateConfigSchema(schema(), { lens_name: "ok", status: "pending" }, "bindings[0]");
    expect(v.map((x) => x.rule)).toContain("S9-config-enum");
    expect(v[0]!.msg).toContain("draft, published");
  });

  it("S9-config-enum: accepts a value in the allowed list", () => {
    expect(
      validateConfigSchema(schema(), { lens_name: "ok", status: "draft" }, "bindings[0]"),
    ).toEqual([]);
  });

  it("S9-config-additional: flags extra keys when additionalProperties is false", () => {
    const v = validateConfigSchema(schema(), { lens_name: "ok", unexpected_key: true }, "bindings[0]");
    expect(v.map((x) => x.rule)).toContain("S9-config-additional");
    expect(v[0]!.msg).toContain("unexpected_key");
  });

  it("allows extra keys when additionalProperties is not false", () => {
    const relaxed = schema({ additionalProperties: true });
    expect(
      validateConfigSchema(relaxed, { lens_name: "ok", unexpected_key: true }, "bindings[0]"),
    ).toEqual([]);
  });

  it("optional keys absent from config are not an error", () => {
    expect(
      validateConfigSchema(schema(), { lens_name: "ok" }, "bindings[0]"),
    ).toEqual([]);
  });

  it("empty schema (no required, no properties) accepts any config", () => {
    expect(
      validateConfigSchema({}, { anything: 42 }, "bindings[0]"),
    ).toEqual([]);
  });
});

describe("validateIdentityPatch — config schema integration (FU-018)", () => {
  it("validates binding config against skill schema when skillConfigSchema is provided", () => {
    const c = ctx({
      skillConfigSchema: () => ({
        required: ["lens_name"],
        properties: { lens_name: { type: "string" } },
        additionalProperties: false,
      }),
    });
    // missing required lens_name
    const v = rules({ bindings: [ccrBinding({ config: { other: 1 } })] }, c);
    expect(v).toContain("S9-config-required");
    expect(v).toContain("S9-config-additional");
  });

  it("passes when config satisfies the skill schema", () => {
    const c = ctx({
      skillConfigSchema: () => ({
        required: ["lens_name"],
        properties: { lens_name: { type: "string" } },
      }),
    });
    expect(rules({ bindings: [ccrBinding({ config: { lens_name: "weekly" } })] }, c)).toEqual([]);
  });

  it("backward compat: no violations when skill has no schema", () => {
    expect(rules({ bindings: [ccrBinding({ config: { anything: true } })] })).toEqual([]);
  });

  it("backward compat: no violations when binding has no config", () => {
    const c = ctx({
      skillConfigSchema: () => ({
        required: ["lens_name"],
        properties: { lens_name: { type: "string" } },
      }),
    });
    expect(rules({ bindings: [ccrBinding()] }, c)).toEqual([]);
  });

  it("skillConfigSchema not provided — schema check is skipped entirely", () => {
    const noSchema = ctx({ skillConfigSchema: undefined });
    expect(rules({ bindings: [ccrBinding({ config: { bad: "value" } })] }, noSchema)).toEqual([]);
  });
});

// ─── the per-agent budget is advisory (ADR-0037) ─────────────────────────────
// Between 2026-09-09 and 09-14 an enforced cap switched off the PR router,
// the author lane and the article pipeline (ML-038). The operator's ruling:
// output continuity outranks a planning figure. So bindings whose modelled
// burn exceeds the budget are ACCEPTED here — the audit script says so, the
// ledger stamps the crossing, and nothing refuses the work.
describe("validateIdentityPatch — budget is advisory (ADR-0037)", () => {
  const owned = (skill: string, cron: string, project_id = "agent-workforce") => ({
    skill,
    project_id,
    executor: "claude-code-routine",
    routine_spec: "workforce/docs/routines/agent-runner.md",
    trigger: { scheduler: "external", invoked_by: "api", cron, fired_from: "wf-orchestrator-tick" },
  });
  const owners = (name: string) => (["pr-autopilot", "backlog-reconcile"].includes(name) ? ["nadia"] : undefined);

  it("accepts bindings whose modelled burn outruns the budget in force", () => {
    const c = ctx({ skillOwners: owners });
    const v = rules(
      {
        bindings: [owned("pr-autopilot", "cron(23 0,6,12,18 ? * * *)"), owned("backlog-reconcile", "cron(41 2 ? * * *)")],
        budget_monthly_usd_default: 8,
      },
      c,
    );
    expect(v).toEqual([]);
  });

  it("still holds the aggregate W-3 ceiling on the roster (that one is a ceiling, not a per-agent figure)", () => {
    const c = ctx({ otherAgentsEffectiveBudgetUsd: W3_BUDGET_CAP_USD - 10 });
    expect(rules({ budget_monthly_usd_default: 11 }, c)).toContain("W3-cap");
  });
});

// PR #920 review findings A1/A2 — the shipped pr-autopilot schema must accept
// the live binding configs, and `type` / `enum` / `null` must be checked on
// their own terms.
describe("validateConfigSchema — remediation fixtures (#920 A1/A2)", () => {
  const prAutopilotSchema = (
    JSON.parse(
      readFileSync(join(__dirname, "../../skills/pr-autopilot/meta.json"), "utf8"),
    ) as { config_schema: ConfigSchema }
  ).config_schema;

  // Shapes copied from the live GET /agents/nadia bindings (29 Nov 2026): the
  // keys and JSON types, with the long prose values shortened.
  const liveBinding0 = {
    cycle_cap: 3,
    nomination_rules: [{ nominate: ["dario"], rationale: "r" }],
    sign_off_persona: "nadia",
    skip_list_default: ["x"],
    skip_list_rationale: "r",
  };
  const liveBinding2 = { ...liveBinding0, max_prs_per_tick: 5 };

  it("accepts nadia's live pr-autopilot configs", () => {
    expect(validateConfigSchema(prAutopilotSchema, liveBinding0, "bindings[0]")).toEqual([]);
    expect(validateConfigSchema(prAutopilotSchema, liveBinding2, "bindings[2]")).toEqual([]);
  });

  it("rejects a key the shipped schema does not declare", () => {
    const v = validateConfigSchema(prAutopilotSchema, { ...liveBinding2, self_check_lens: "x" }, "bindings[2]");
    expect(v.map((x) => x.rule)).toEqual(["S9-config-additional"]);
  });

  it("rejects nomination_rules given as an object (the live type is array)", () => {
    const v = validateConfigSchema(prAutopilotSchema, { ...liveBinding2, nomination_rules: {} }, "bindings[2]");
    expect(v.map((x) => x.rule)).toEqual(["S9-config-type"]);
  });

  it("checks type and enum independently when a property declares both", () => {
    const s: ConfigSchema = { properties: { mode: { type: "string", enum: [1, "a"] } } };
    // 1 is in the enum but is not a string; "b" is a string but not in the enum.
    expect(validateConfigSchema(s, { mode: 1 }, "f").map((x) => x.rule)).toEqual(["S9-config-type"]);
    expect(validateConfigSchema(s, { mode: "b" }, "f").map((x) => x.rule)).toEqual(["S9-config-enum"]);
    expect(validateConfigSchema(s, { mode: "a" }, "f")).toEqual([]);
  });

  it("treats null as its own kind, not as an object", () => {
    const s: ConfigSchema = { properties: { rules: { type: "object" } } };
    const v = validateConfigSchema(s, { rules: null }, "f");
    expect(v.map((x) => x.rule)).toEqual(["S9-config-type"]);
    expect(v[0]?.msg).toContain('got "null"');
  });
});
