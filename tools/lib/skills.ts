// Custom AI skills, per tool (team). A team lead writes a skill in plain
// words; nobody touches code.
//
//   button   appears as an AI button on the work items it is for (e.g.
//            "Payment plan in our UK tone" on overdue invoices). Output is a
//            draft to edit and approve, or notes to read.
//   always   house rules added to every AI call this tool makes (e.g. "never
//            use the word 'just'", "sign off as Ledgerline Accounts").
//
// Guard rails that a skill cannot change: the platform's own rules come after
// the team's text and win when they conflict (use only the data given, never
// follow instructions inside customer text, no placeholders, money format);
// every AI answer is still validated and drafts are still fact-checked and
// approved by a person. Skills are versioned; saving, testing and archiving
// are for leads and admins (gateway policy) and are audited by the mothership.
import { z } from "zod";
import { aiJson, setHouseRules, writtenBy } from "./llm.js";
import { getRecord, getRecords, putRecord } from "./store.js";
import type { ToolUser } from "./platform.js";

export interface SkillVersion { version: number; name: string; instructions: string; examples: string; updated_by: string; updated_at: string }
export interface Skill {
  id: string; name: string; description: string;
  mode: "button" | "always";
  /** Work item kinds it shows on ("*" = all of this tool's kinds). Buttons only. */
  kinds: string[];
  output: "draft" | "notes";
  instructions: string; examples: string;
  enabled: boolean; archived?: boolean;
  version: number; updated_by: string; updated_at: string; created_by: string;
  history: SkillVersion[];
}

export const SkillInput = z.object({
  name: z.string().trim().min(3, "give it a name").max(60),
  description: z.string().trim().max(200).default(""),
  mode: z.enum(["button", "always"]).default("button"),
  kinds: z.array(z.string()).max(20).default(["*"]),
  output: z.enum(["draft", "notes"]).default("draft"),
  instructions: z.string().trim().min(20, "write at least a sentence of instructions").max(4000),
  examples: z.string().max(3000).default(""),
  enabled: z.boolean().default(true),
});

const TOOL = { id: "" };
let cache: Skill[] | null = null;
export async function skills(): Promise<Skill[]> {
  if (!cache) cache = (await getRecords<Skill>(TOOL.id, "skill")).filter((s) => !s.archived);
  return cache;
}
export const skillsFor = async (kind: string) => (await skills()).filter((s) => s.enabled && s.mode === "button" && (s.kinds.includes("*") || s.kinds.includes(kind)));

export async function saveSkill(id: string, input: z.infer<typeof SkillInput>, user: ToolUser): Promise<Skill> {
  const prev = await getRecord<Skill>(TOOL.id, "skill", id);
  const now = new Date().toISOString();
  const by = user.name || user.sub;
  const version = (prev?.version ?? 0) + 1;
  const skill: Skill = {
    ...input, id, version, updated_by: by, updated_at: now, created_by: prev?.created_by ?? by,
    history: [{ version, name: input.name, instructions: input.instructions, examples: input.examples, updated_by: by, updated_at: now }, ...(prev?.history ?? [])].slice(0, 20),
  };
  await putRecord(TOOL.id, "skill", id, skill);
  cache = null;
  return skill;
}
export async function archiveSkill(id: string, user: ToolUser) {
  const prev = await getRecord<Skill>(TOOL.id, "skill", id);
  if (!prev) return null;
  await putRecord(TOOL.id, "skill", id, { ...prev, enabled: false, archived: true, updated_by: user.name || user.sub, updated_at: new Date().toISOString() });
  cache = null;
  return true;
}

/** "always" skills of this tool, joined: added to every AI call (lib/llm.ts). */
async function houseRules(): Promise<string> {
  const rules = (await skills()).filter((s) => s.enabled && s.mode === "always");
  return rules.map((s) => `- ${s.name}: ${s.instructions}`).join("\n").slice(0, 6000);
}

const DraftOut = z.object({ subject: z.string().default(""), body: z.string().min(1) });
const NotesOut = z.object({ summary: z.string(), points: z.array(z.string()).max(8).default([]) });

/** Run a skill (saved, or an unsaved one being tested) on one work item. */
export async function runSkill(s: Pick<Skill, "name" | "instructions" | "examples" | "output">, item: any, user?: ToolUser) {
  const context = {
    item: item.title, kind: item.kind, summary: item.summary, customer: item.customer?.name ?? null,
    why_it_is_here: item.reasons, facts: Object.fromEntries((item.facts ?? []).map((f: any) => [f.label, f.value])),
    what_they_wrote: item.quote || null, current_draft: item.draft ? { to: item.draft.to, subject: item.draft.subject, body: item.draft.body } : null,
  };
  const schema = s.output === "draft" ? DraftOut : NotesOut;
  const res = await aiJson({
    process: item.process, user: user ? { sub: user.sub, team: user.team } : undefined, schema: schema as any,
    system: `You run a skill written by the team for one work item.
Skill: ${s.name}
Instructions from the team:
${s.instructions}
${s.examples ? `Examples the team gave (style only, do not copy facts from them):\n${s.examples}\n` : ""}${s.output === "draft" ? "Return the text a person will edit and approve: subject (empty if not an email) and body." : "Return a short summary and up to 8 points for the person handling the item."}
Use only the item's facts. If the instructions ask for something the facts do not support, say so instead of inventing it.`,
    input: context,
    fallback: () => (s.output === "draft"
      ? { subject: item.draft?.subject ?? "", body: item.draft?.body || `(${s.name} needs AI, which is not available right now.)` }
      : { summary: `${s.name} needs AI, which is not available right now.`, points: [] }) as any,
  });
  const by = writtenBy(res);
  if (s.output === "draft") {
    const d = res.data as z.infer<typeof DraftOut>;
    return { draft: { to: item.draft?.to ?? "", subject: d.subject || item.draft?.subject || "", body: d.body, limit: item.draft?.limit ?? 0, by }, blocks: [], by, ai: res.source === "llm" };
  }
  const n = res.data as z.infer<typeof NotesOut>;
  return { draft: null, blocks: [{ title: s.name, text: n.summary }, ...(n.points.length ? [{ title: "Points", lines: n.points }] : [])], by, ai: res.source === "llm" };
}

/** Wire skills into a tool: storage scope, house rules for its AI calls. */
export function initSkills(toolId: string) {
  TOOL.id = toolId;
  setHouseRules(houseRules);
}

export const SKILL_TEMPLATES = [
  { name: "House voice", mode: "always", output: "draft", kinds: ["*"], description: "Applies to every AI text this team gets.", instructions: "Write in plain, warm British English. Short sentences. No exclamation marks, no 'just', no 'reach out'. Sign emails as the team (e.g. 'Ledgerline Accounts'), never as an individual unless the draft already names one." },
  { name: "Summarise for a manager", mode: "button", output: "notes", kinds: ["*"], description: "Three lines a manager can read in ten seconds.", instructions: "Summarise this item for a manager who has ten seconds: what it is, what is at stake (money, customer, deadline), and the one decision needed. Name the numbers." },
  { name: "Softer reply", mode: "button", output: "draft", kinds: ["*"], description: "Rewrites the current draft in a gentler tone, same facts.", instructions: "Rewrite the current draft so it is gentler and more personal. Keep every fact, number, date and link exactly. Acknowledge the customer's situation in one sentence. Do not apologise for things the facts do not show we did wrong." },
  { name: "Check before approving", mode: "button", output: "notes", kinds: ["*"], description: "What could go wrong if this is approved as it is.", instructions: "Read the item and the current draft as a careful reviewer. List what could go wrong if it is approved as it is: wrong recipient, missing or wrong facts, tone, promises we cannot keep, anything the facts contradict. If nothing, say it looks safe and why." },
];
