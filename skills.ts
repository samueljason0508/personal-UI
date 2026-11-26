// Skills and the global AGENTS.md as one hub (~/.agents) fanned out to every
// agent app. ~/.agents/link.sh is the canonical list of where things go; this
// module reads its target lists rather than keeping a second copy, and its
// writes are the same symlinks that script makes.
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { type Document, parse, parseDocument } from "yaml";

/** Overridable so tests never touch the real hub or app configs. */
const HOME = process.env.OMP_PANEL_HOME ?? homedir();
const HUB = join(HOME, ".agents");
export const HUB_AGENTS = join(HUB, "AGENTS.md");
const HUB_SKILLS = join(HUB, "skills");
/** Turned-off skills live here: out of the hub, so neither omp nor link.sh sees them. */
const DISABLED_SKILLS = join(HUB, "skills-disabled");
const LINK_SCRIPT = join(HUB, "link.sh");
const BACKUP = join(HUB, ".replaced");
const CONFIG_YML = join(HOME, ".omp/agent/config.yml");
/** Skill folders some apps read that link.sh does not fan out to. */
const EXTRA_SKILL_ROOTS = [".config/opencode/skills", ".cursor/skills", ".copilot/skills"].map((p) => join(HOME, p));

export type LinkState = "linked" | "missing" | "broken" | "copy" | "other";

export interface SkillApp {
	id: string;
	label: string;
	root: string;
	/** link.sh fans the hub out here, so Sync keeps it complete. */
	synced: boolean;
}

export interface SkillRow {
	name: string;
	description: string;
	/** enabled: in the hub. disabled: parked by this panel. local: only inside app folders. */
	state: "enabled" | "disabled" | "local";
	path: string | null;
	/** omp loads it: in the hub and not in skills.ignoredSkills. */
	omp: boolean;
	apps: Record<string, LinkState>;
}

export interface AgentsTarget {
	path: string;
	label: string;
	state: "linked" | "missing" | "file" | "other" | "no-app";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

/** Label an app from its folder: `~/.codex2/skills` is "Codex 2". */
function appLabel(path: string): string {
	const tool = path.slice(HOME.length + 1).split("/")[0]!.replace(/^\./, "");
	const config = path.includes("/.config/") ? path.split("/.config/")[1]!.split("/")[0]! : tool;
	const [, base = config, n = "", named = ""] = config.match(/^([a-z]+?)(\d*)(?:-(.+))?$/) ?? [];
	const names: Record<string, string> = {
		omp: "omp", claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode",
		copilot: "Copilot", cursor: "Cursor",
	};
	return `${names[base] ?? base}${n ? ` ${n}` : ""}${named ? ` (${named})` : ""}`;
}

// ----------------------------------------------------------------- link.sh

/** Read a bash array literal like `NAME=( "$HOME/x" ... )` out of link.sh. */
function bashArray(script: string, name: string): string[] {
	const body = script.match(new RegExp(`^${name}=\\(([\\s\\S]*?)^\\)`, "m"))?.[1] ?? "";
	return body
		.split("\n")
		.map((line) => line.replace(/#.*$/, "").trim().replace(/^"|"$/g, ""))
		.filter(Boolean)
		.map((entry) => entry.replace(/\$HOME|\$\{HOME\}/g, HOME));
}

async function linkTargets(): Promise<{ context: { dir: string; file: string }[]; skillRoots: string[] }> {
	const script = (await readFile(LINK_SCRIPT, "utf8").catch(() => "")) ?? "";
	return {
		context: bashArray(script, "CONTEXT_TARGETS").map((entry) => {
			const at = entry.lastIndexOf(":");
			return { dir: entry.slice(0, at), file: entry.slice(at + 1) };
		}),
		skillRoots: bashArray(script, "SKILL_ROOTS"),
	};
}

/** Same rule as link.sh's link(): replace a stale link, back up a real file first. */
async function linkInto(target: string, path: string): Promise<void> {
	const info = await lstat(path).catch(() => null);
	if (info?.isSymbolicLink()) {
		if (resolve(dirname(path), await readlink(path)) === resolve(target)) return;
		await rm(path);
	} else if (info) {
		await mkdir(BACKUP, { recursive: true });
		await rename(path, join(BACKUP, `${path.slice(HOME.length + 1).replaceAll("/", "_")}.${Date.now()}`));
	}
	await mkdir(dirname(path), { recursive: true });
	await symlink(target, path);
}

/** Put something in the macOS Trash instead of deleting it outright. */
async function trash(path: string): Promise<void> {
	const bin = join(HOME, ".Trash");
	await mkdir(bin, { recursive: true });
	await rename(path, join(bin, `${basename(path)} ${new Date().toISOString().replace(/[:.]/g, "-")}`));
}

// ------------------------------------------------------------------ skills

async function skillApps(): Promise<SkillApp[]> {
	const { skillRoots } = await linkTargets();
	const apps: SkillApp[] = [];
	for (const root of skillRoots) {
		// link.sh skips a root whose app is not installed; so does the panel.
		if (await exists(dirname(root))) apps.push({ id: root, label: appLabel(root), root, synced: true });
	}
	for (const root of EXTRA_SKILL_ROOTS) {
		if (!skillRoots.includes(root) && (await exists(root))) apps.push({ id: root, label: appLabel(root), root, synced: false });
	}
	return apps;
}

function frontmatterDescription(src: string): string {
	if (!src.startsWith("---")) return "";
	const end = src.indexOf("\n---", 3);
	if (end === -1) return "";
	try {
		const front = asRecord(parse(src.slice(3, end)));
		return typeof front?.description === "string" ? front.description.trim() : "";
	} catch {
		return "";
	}
}

/** A skill is a folder holding SKILL.md, or a link (possibly dangling) an app would follow. */
async function skillNames(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const names = await Promise.all(entries.map(async (e) => {
		if (e.name.startsWith(".")) return null;
		if (e.isSymbolicLink()) return e.name;
		return e.isDirectory() && (await exists(join(dir, e.name, "SKILL.md"))) ? e.name : null;
	}));
	return names.filter((n) => n !== null);
}

async function readConfig(): Promise<Document> {
	return parseDocument((await readFile(CONFIG_YML, "utf8").catch(() => "")) || "{}");
}

function ignoredSkills(doc: Document): Set<string> {
	const list = asRecord(asRecord(doc.toJS())?.skills)?.ignoredSkills;
	return new Set(Array.isArray(list) ? list.map(String) : []);
}

async function writeIgnored(change: (ignored: Set<string>) => void): Promise<void> {
	const doc = await readConfig();
	const ignored = ignoredSkills(doc);
	const before = ignored.size;
	change(ignored);
	if (ignored.size === before && !doc.hasIn(["skills", "ignoredSkills"])) return;
	// parseDocument keeps comments and key order in config.yml.
	doc.setIn(["skills", "ignoredSkills"], [...ignored].sort());
	await mkdir(dirname(CONFIG_YML), { recursive: true });
	await writeFile(CONFIG_YML, doc.toString(), "utf8");
}

async function linkState(path: string, hubPath: string | null): Promise<LinkState> {
	const info = await lstat(path).catch(() => null);
	if (!info) return "missing";
	if (!info.isSymbolicLink()) return "copy";
	const target = resolve(dirname(path), await readlink(path));
	if (!(await exists(target))) return "broken";
	return hubPath && resolve(target) === resolve(hubPath) ? "linked" : "other";
}

export async function listSkills(): Promise<{ apps: SkillApp[]; skills: SkillRow[] }> {
	const [apps, hub, parked, doc] = await Promise.all([
		skillApps(), skillNames(HUB_SKILLS), skillNames(DISABLED_SKILLS), readConfig(),
	]);
	const ignored = ignoredSkills(doc);
	const names = new Set([...hub, ...parked]);
	for (const app of apps) for (const name of await skillNames(app.root)) names.add(name);

	const skills = await Promise.all([...names].map(async (name): Promise<SkillRow> => {
		const state = hub.includes(name) ? "enabled" : parked.includes(name) ? "disabled" : "local";
		const hubPath = state === "enabled" ? join(HUB_SKILLS, name) : state === "disabled" ? join(DISABLED_SKILLS, name) : null;
		const appStates: Record<string, LinkState> = {};
		for (const app of apps) appStates[app.id] = await linkState(join(app.root, name), state === "enabled" ? hubPath : null);
		const copy = hubPath ?? apps.map((a) => join(a.root, name)).find((_, i) => {
			const s = appStates[apps[i]!.id];
			return s === "copy" || s === "other";
		}) ?? null;
		const src = copy ? await readFile(join(copy, "SKILL.md"), "utf8").catch(() => "") : "";
		return {
			name,
			description: frontmatterDescription(src),
			state,
			path: copy,
			omp: state === "enabled" && !ignored.has(name),
			apps: appStates,
		};
	}));
	return { apps, skills: skills.sort((a, b) => a.name.localeCompare(b.name)) };
}

async function findSkill(name: string): Promise<SkillRow> {
	if (!name || name.includes("/") || name.startsWith(".")) throw new Error(`bad skill name ${name}`);
	const skill = (await listSkills()).skills.find((s) => s.name === name);
	if (!skill) throw new Error(`unknown skill ${name}`);
	return skill;
}

async function linkEverywhere(name: string): Promise<void> {
	for (const app of await skillApps()) {
		if (app.synced) await linkInto(join(HUB_SKILLS, name), join(app.root, name));
	}
}

/** Remove the app links that belong to this skill: hub links and dangling ones. Real copies stay. */
async function unlinkEverywhere(name: string): Promise<void> {
	for (const app of await skillApps()) {
		const state = await linkState(join(app.root, name), join(HUB_SKILLS, name));
		if (state === "linked" || state === "broken") await rm(join(app.root, name));
	}
}

/**
 * On: back into the hub, linked into every app, and not ignored by omp.
 * Off: parked outside the hub with its links removed, so no app loads it and
 * link.sh does not bring it back.
 */
export async function setSkillEnabled(name: string, on: boolean): Promise<void> {
	const skill = await findSkill(name);
	if (skill.state === "local") throw new Error(`${name} is not in the hub yet; use Share first`);
	if (on) {
		if (skill.state === "disabled") {
			await mkdir(HUB_SKILLS, { recursive: true });
			await rename(join(DISABLED_SKILLS, name), join(HUB_SKILLS, name));
		}
		await linkEverywhere(name);
		await writeIgnored((ignored) => ignored.delete(name));
	} else {
		await unlinkEverywhere(name);
		if (skill.state === "enabled") {
			await mkdir(DISABLED_SKILLS, { recursive: true });
			await rename(join(HUB_SKILLS, name), join(DISABLED_SKILLS, name));
		}
	}
}

/** omp alone: its own skills.ignoredSkills list. */
export async function setSkillOmp(name: string, on: boolean): Promise<void> {
	const skill = await findSkill(name);
	if (skill.state !== "enabled") throw new Error(`${name} is not in the hub, so omp cannot load it`);
	await writeIgnored((ignored) => (on ? ignored.delete(name) : ignored.add(name)));
}

/** One app: add or remove its link to the hub copy. */
export async function setSkillApp(name: string, appId: string, on: boolean): Promise<void> {
	const skill = await findSkill(name);
	const app = (await skillApps()).find((a) => a.id === appId);
	if (!app) throw new Error(`unknown app ${appId}`);
	const path = join(app.root, name);
	const state = skill.apps[app.id];
	if (on) {
		if (skill.state !== "enabled") throw new Error(`${name} is off; turn it on first`);
		if (state === "copy") throw new Error(`${app.label} has its own copy of ${name}`);
		await linkInto(join(HUB_SKILLS, name), path);
		return;
	}
	if (state === "copy") throw new Error(`${app.label} has its own copy of ${name}; Delete removes it`);
	if (state !== "missing") await rm(path);
}

/** Move an app-only skill into the hub and link it everywhere, so every app shares one copy. */
export async function shareSkill(name: string): Promise<void> {
	const skill = await findSkill(name);
	if (skill.state !== "local" || !skill.path) throw new Error(`${name} is already in the hub`);
	await mkdir(HUB_SKILLS, { recursive: true });
	await rename(skill.path, join(HUB_SKILLS, name));
	await linkEverywhere(name);
}

/** Every copy and link goes: hub or parked folder and app copies to the Trash, links removed. */
export async function deleteSkill(name: string): Promise<void> {
	const skill = await findSkill(name);
	for (const app of await skillApps()) {
		const path = join(app.root, name);
		const state = skill.apps[app.id];
		if (state === "copy") await trash(path);
		else if (state !== "missing") await rm(path);
	}
	if (skill.state === "enabled") await trash(join(HUB_SKILLS, name));
	if (skill.state === "disabled") await trash(join(DISABLED_SKILLS, name));
	await writeIgnored((ignored) => ignored.delete(name));
}

export async function readSkill(name: string): Promise<{ path: string; content: string }> {
	const skill = await findSkill(name);
	if (!skill.path) throw new Error(`${name} has no copy left, only broken links`);
	const path = join(skill.path, "SKILL.md");
	return { path, content: await readFile(path, "utf8").catch(() => "") };
}

/**
 * What link.sh does for skills: every hub skill linked into every app it
 * fans out to, and dangling links removed everywhere. Real copies and links
 * to other places are left alone.
 */
export async function syncSkills(): Promise<{ linked: number; pruned: number }> {
	let linked = 0;
	let pruned = 0;
	const hub = await skillNames(HUB_SKILLS);
	for (const app of await skillApps()) {
		for (const name of await skillNames(app.root)) {
			if ((await linkState(join(app.root, name), null)) === "broken") {
				await rm(join(app.root, name));
				pruned++;
			}
		}
		if (!app.synced) continue;
		await mkdir(app.root, { recursive: true });
		for (const name of hub) {
			if (!(await exists(join(HUB_SKILLS, name, "SKILL.md")))) continue;
			if ((await linkState(join(app.root, name), join(HUB_SKILLS, name))) === "missing") {
				await linkInto(join(HUB_SKILLS, name), join(app.root, name));
				linked++;
			}
		}
	}
	return { linked, pruned };
}

// --------------------------------------------------------------- AGENTS.md

export async function agentsTargets(): Promise<AgentsTarget[]> {
	const { context } = await linkTargets();
	return Promise.all(context.map(async ({ dir, file }): Promise<AgentsTarget> => {
		const path = join(dir, file);
		const label = appLabel(path);
		if (!(await exists(dir))) return { path, label, state: "no-app" };
		const info = await lstat(path).catch(() => null);
		if (!info) return { path, label, state: "missing" };
		if (!info.isSymbolicLink()) return { path, label, state: "file" };
		const target = resolve(dirname(path), await readlink(path));
		return { path, label, state: target === resolve(HUB_AGENTS) ? "linked" : "other" };
	}));
}

/** Link AGENTS.md into every installed app, backing up any separate file first, as link.sh does. */
export async function syncAgents(): Promise<number> {
	let linked = 0;
	for (const target of await agentsTargets()) {
		if (target.state === "linked" || target.state === "no-app") continue;
		await linkInto(HUB_AGENTS, target.path);
		linked++;
	}
	return linked;
}

// ------------------------------------------------------- uncovered profiles

/**
 * Extra Claude Code and Codex profile dirs (`~/.codex4`, `~/.claude-work`)
 * that link.sh does not know about, so they get neither AGENTS.md nor skills.
 */
export async function uncoveredProfiles(): Promise<{ dir: string; label: string }[]> {
	const { context, skillRoots } = await linkTargets();
	const known = new Set([...context.map((c) => c.dir), ...skillRoots.map((r) => dirname(r))]);
	const entries = await readdir(HOME, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((e) => e.isDirectory() && /^\.(claude|codex)(\d+|-[\w-]+)?$/.test(e.name) && !known.has(join(HOME, e.name)))
		.map((e) => ({ dir: join(HOME, e.name), label: appLabel(join(HOME, e.name, "x")) }))
		.sort((a, b) => a.dir.localeCompare(b.dir));
}

/** Add a profile dir to link.sh's two lists, then link AGENTS.md and skills into it. */
export async function coverProfile(dir: string): Promise<void> {
	if (!(await uncoveredProfiles()).some((p) => p.dir === dir)) throw new Error(`${dir} is not an uncovered profile`);
	const name = dir.slice(HOME.length + 1);
	const file = name.startsWith(".claude") ? "CLAUDE.md" : "AGENTS.md";
	let script = await readFile(LINK_SCRIPT, "utf8");
	const append = (array: string, entry: string) => {
		script = script.replace(new RegExp(`(^${array}=\\([\\s\\S]*?)(^\\))`, "m"), `$1  "${entry}"\n$2`);
	};
	append("CONTEXT_TARGETS", `$HOME/${name}:${file}`);
	append("SKILL_ROOTS", `$HOME/${name}/skills`);
	await writeFile(LINK_SCRIPT, script, "utf8");
	await syncAgents();
	await syncSkills();
}
