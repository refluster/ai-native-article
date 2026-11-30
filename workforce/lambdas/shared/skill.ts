// Skill repository loader.
//
// Single execution model (ADR-0005): every (project × agent × skill) task
// runs as a CCR task. An agent's binding names a skill directly; the
// orchestrator dispatches it to the generic CCR routine, which composes
// persona + SKILL.md + binding config and runs the skill's bundled
// write-script. There is no runtime "skill-shape" branch — the retired
// `meta.executor` field (llm-prose / claude-code-routine / deterministic)
// is gone; it was load-bearing only on the deleted Lambda runner.
//
// SKILL.md is documentation for human + Claude-Code readers; the CCR
// routine injects the body into the task context at runtime.

/** Minimal JSON Schema subset for validating binding `config` shapes (FU-018).
 *  Supported keywords: required, properties (type or enum per property),
 *  additionalProperties. The write-time validator (agent-config.ts) uses this
 *  to enforce config shape at PATCH / POST time. Absent → config contents are
 *  unchecked (current default). Store in meta.json:config_schema; the seed
 *  Lambda syncs it into the SKILL# DDB row on a version bump. */
export interface ConfigSchemaProperty {
  type?: "string" | "number" | "boolean" | "array" | "object";
  enum?: unknown[];
}

export interface ConfigSchema {
  required?: string[];
  properties?: Record<string, ConfigSchemaProperty>;
  /** When false, any key not listed in `properties` is a violation. */
  additionalProperties?: boolean;
}

export type DeliverableType =
  | "article"
  | "plan"
  | "design-doc"
  | "launch-plan"
  | "pr"
  | "notification"
  // Phase 7 PR6: opens a Pull Request against an external project's
  // target repo per R-N9. The mechanical enforcement is the enum
  // itself — `external-commit` deliberately doesn't exist, so a skill
  // CAN'T declare "I will push directly to the external repo's
  // default branch". Adding `external-commit` is a Zone A amendment
  // that must explain why W-5 (agents never gate merges) doesn't
  // extend outward to external maintainers. See workforce/lambdas/
  // shared/external-pr.ts for the helper that opens the PR.
  | "external-pr"
  // R-N10 (Zone A amendment, 2026-06-16): the ONE delegated-merge
  // exception. A skill may MERGE an external PR — not just open one —
  // only when the target repo's own statute has granted merge
  // authority (e.g. asp-cloud's Autopilot ADR), the eligibility
  // predicate passes server-side, the kill-switches are armed, and the
  // merge is audited (CVE comment + advisory-citing squash +
  // engagement). `external-pr` skills still cannot merge.
  | "external-pr-merge";

export interface SkillFrontmatter {
  name: string;
  description: string;
}

/** Optional output target a skill declares (S3 prefix + Notion publish flag).
 *  Read by the skill's bundled CCR write-script; absent for skills with no
 *  published artefact. */
export interface SkillDeliverable {
  type: DeliverableType;
  /** True when the runner must also call insertArticle() after writing S3. */
  publish_notion: boolean;
  /**
   * Optional. For article deliverables, the Notion `Type` select
   * (explanation | analysis) the article-publish path writes — read by a
   * skill's bundled CCR write script (e.g. article-level2/publish-notion.mjs)
   * so the front-end labels/groups the article correctly. Omitted → the
   * reader's resolveType defaults to 'analysis'. Enforced by
   * scripts/validate-skills.mjs + scripts/schemas/skill-meta.schema.json.
   */
  article_type?: "explanation" | "analysis";
}

export interface SkillMeta {
  /** The immutable slug — DDB key (`SKILL#{name}`), directory name, binding
   *  reference, EXEC-row `skill_name`, GSI2 partition. Never changes; the
   *  renameable label is `display_name`. Matches the Anthropic Agent Skills
   *  frontmatter `name` (portability contract). */
  name: string;
  /** Human-readable display label, decoupled from the slug. Renaming it
   *  never touches bindings, EXEC history, or URLs. Optional — the console
   *  falls back to `name`. API-writable (PATCH /skills/{name}). */
  display_name?: string;
  version: string;
  /** Lifecycle. `archived` = soft-deleted: hidden from the default skill
   *  list (`?include_archived=true` reveals), rejected as a NEW binding
   *  target, but its EXEC/deliverable history stays intact and queryable. */
  status: "active" | "stale" | "deprecated" | "archived";
  /** Optional published-artefact declaration (S3 prefix + Notion publish). */
  deliverable?: SkillDeliverable;
  cost_class: "small" | "medium" | "large";
  owners: string[];
  improvement_agent: string | null;
  created_at: string;
  /** Epic-010 §5: credential keys the skill will receive via ctx.credentials.
   *  Schema allowlist + variant pattern enforced by scripts/validate-skills.mjs
   *  and scripts/schemas/skill-meta.schema.json. Runtime re-check in
   *  shared/credential-injector.ts:injectCredentials. Absent/empty produces a
   *  sealed bag with no readable keys — undeclared access throws. */
  requires?: string[];
  /** Epic-021 §B.1: this skill is part of the **commons** — the baseline
   *  cadence every persona shares (daily reflection, daily research) rather
   *  than a specialised, designed duty. The idle-talent detector discounts
   *  commons executions, so a persona producing nothing but commons output
   *  still reads as idle. Defined here, on the skill, so the detector never
   *  carries a name list (Epic-021 Q3 / mateo's RFC finding). Absent → false.
   *
   *  Admission criterion: `true` IFF the skill is wired onto every active
   *  persona as a baseline cadence and its output is not a designed,
   *  persona-specific duty — see the schema description and
   *  `workforce/docs/runbooks/bindings.md`.
   *
   *  **git-only.** `seedOne` builds `SkillIdentity` from an explicit field
   *  list that excludes this (as it does `requires` / `recall_k`), so the
   *  field is type-visible on the `SKILL#` row and the `GET /skills` view but
   *  is never populated there. Read the class via `COMMONS_SKILLS` from the
   *  generated registry, never through the API (sana). */
  commons?: boolean;
  /** Epic-012 Story 1: how many past executions to semantically recall and
   *  inject into the prompt at run time. Omitted → runner default
   *  (RECALL_K_DEFAULT). Set `0` to opt a cheap/deterministic skill out of
   *  the recall packet entirely. Validated by scripts/validate-skills.mjs +
   *  scripts/schemas/skill-meta.schema.json. */
  recall_k?: number;
  /** FU-018: optional JSON Schema for the binding `config` block. When
   *  present, the write-time validator (agent-config.ts) checks every binding
   *  that targets this skill has a conforming config. See ConfigSchema above
   *  for the supported subset. Absent → config contents are unchecked (safe
   *  default; skill owners add schemas incrementally). Stored in DDB by the
   *  seed Lambda alongside `deliverable`; synced on a version bump. */
  config_schema?: ConfigSchema;
}

export interface LoadedSkill {
  frontmatter: SkillFrontmatter;
  meta: SkillMeta;
  body: string;
}

/**
 * Load a skill by name from the bundled workforce/skills/ tree.
 * Throws if the skill is missing — the orchestrator should never
 * dispatch a binding pointing at a non-existent skill (the build-time
 * validator catches this).
 */
export async function loadSkill(name: string): Promise<LoadedSkill> {
  const { readFile } = await import("node:fs/promises");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const skillDir = join(here, "skills", name);

  const raw = await readFile(join(skillDir, "SKILL.md"), "utf8");
  const { frontmatter, body } = splitFrontmatter(raw);
  const meta = JSON.parse(
    await readFile(join(skillDir, "meta.json"), "utf8"),
  ) as SkillMeta;

  return { frontmatter, meta, body };
}

/**
 * Compose the agent's system.md with the active skill's body under a
 * clearly delimited heading.
 */
export function composeSystemPrompt(baseSystemMd: string, skill: LoadedSkill): string {
  return `${baseSystemMd}\n\n---\n\n## Active skill: ${skill.meta.name} (v${skill.meta.version})\n\n${skill.body}`;
}

function splitFrontmatter(raw: string): { frontmatter: SkillFrontmatter; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) throw new Error("SKILL.md must begin with --- YAML frontmatter ---");
  const fm: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    fm[key] = value;
  }
  if (typeof fm.name !== "string" || typeof fm.description !== "string") {
    throw new Error("SKILL.md frontmatter must contain name + description");
  }
  return {
    frontmatter: { name: fm.name, description: fm.description },
    body: m[2]!.trim(),
  };
}
