// personalui: local control panel for listening ports, ~/git projects, AGENTS.md, skills and MCP servers.
// Binds loopback only. omp settings are written to the same files omp itself
// reads; the panel's own per-project settings live in PROJECTS_JSON.
import { $ } from "bun";
import { Document, parse, parseDocument } from "yaml";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { globalEnv, packages, projectEnvs, revealGlobal, revealProject, runtimes } from "./env.ts";

const HOME = homedir();
const CONFIG_YML = join(HOME, ".omp/agent/config.yml");
const MCP_JSON = join(HOME, ".omp/agent/mcp.json");
const AGENTS_MD = join(HOME, ".agents/AGENTS.md");
const GIT_DIR = process.env.OMP_PANEL_GIT_DIR ?? join(HOME, "git");
/** The panel's own per-project settings (custom start commands, linked apps). */
const PROJECTS_JSON = process.env.OMP_PANEL_PROJECTS_JSON ?? join(HOME, ".config/personalui/projects.json");
const PORT = Number(process.env.OMP_PANEL_PORT ?? 8777);

export interface PortRow {
	port: number;
	pid: number;
	command: string;
	address: string;
	argv: string;
	self: boolean;
}

export interface ProjectRow {
	name: string;
	path: string;
	/** What the switch starts: a shell command or an app path; null when nothing is known. */
	launch: { kind: "command" | "app"; target: string; source: string } | null;
	/** The saved per-project override, if any, so the editor can show it. */
	override: ProjectOverride | null;
	running: boolean;
	/** True when one of the matched processes is this panel, which must not be stopped from itself. */
	self: boolean;
	processes: { pid: number; command: string }[];
	/** TCP ports the matched processes listen on. */
	ports: number[];
	git: GitInfo | null;
	/** Log written by a panel-started run, if one exists. */
	log: string | null;
}

export interface ProjectOverride {
	command?: string;
	app?: string;
}

export interface GitInfo {
	branch: string;
	changes: number;
	ahead: number;
	behind: number;
}

export interface SkillRow {
	name: string;
	description: string;
	dir: string;
	enabled: boolean;
}

export interface McpRow {
	name: string;
	transport: string;
	target: string;
	enabled: boolean;
	disabledByList: boolean;
	/** Label of the highest-precedence config that defines this server. */
	source: string;
	/** Lower-precedence configs defining the same name; omp ignores these. */
	shadowedBy: string[];
}

export interface McpListing {
	rows: McpRow[];
	/** Where `disabledServers` is written, which may not exist yet. */
	denylistPath: string;
	sources: { label: string; path: string; count: number }[];
}

/** Used by every route, so the content-type stays in one place. */
function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * Narrow an unknown to a plain object. The assertion runs only after the
 * runtime shape check above it, so the cast cannot be wrong.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function asStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((v): v is string => typeof v === "string");
}

/** Read a `section.key` string array out of the parsed config document. */
function configStringList(doc: Document, section: string, key: string): string[] {
	const root = asRecord(doc.toJSON());
	const sec = asRecord(root?.[section]);
	return asStringList(sec?.[key]);
}

// ------------------------------------------------------------------- ports

/** pid -> value, from `ps -A -o pid=,<field>=`. The value may contain spaces,
 *  so only the leading pid is split off. */
async function psField(field: "comm" | "command"): Promise<Map<number, string>> {
	const out = await $`ps -A -o pid=,${field}=`.cwd("/").text();
	const byPid = new Map<number, string>();
	for (const line of out.split("\n")) {
		const match = line.trim().match(/^(\d+)\s+(.*)$/);
		if (match) byPid.set(Number(match[1]), match[2]!.trim());
	}
	return byPid;
}

/**
 * Listening TCP sockets only: `-sTCP:LISTEN` keeps the list to servers rather
 * than every transient client connection.
 */
async function listPorts(): Promise<PortRow[]> {
	// Two batched ps calls rather than two per listener.
	const [out, comms, argvs] = await Promise.all([
		$`lsof -nP -iTCP -sTCP:LISTEN`.nothrow().text(),
		psField("comm"),
		psField("command"),
	]);
	const seen = new Set<string>();
	const rows: PortRow[] = [];

	for (const line of out.split("\n").slice(1)) {
		const f = line.trim().split(/\s+/);
		if (f.length < 9) continue;
		const address = f[8] ?? "";
		const port = Number(address.match(/:(\d+)$/)?.[1]);
		const pid = Number(f[1]);
		if (!Number.isFinite(port) || !Number.isFinite(pid)) continue;

		// One process can listen on IPv4 and IPv6 for the same port; show it once.
		const key = `${pid}:${port}`;
		if (seen.has(key)) continue;
		seen.add(key);

		// lsof truncates COMMAND to 9 chars and escapes spaces as \x20, so prefer
		// ps `comm` (the executable's basename) and fall back to the lsof column.
		const comm = comms.get(pid);
		const command = comm?.split("/").pop() || (f[0] ?? "?").replace(/\\x20/g, " ");

		rows.push({
			port,
			pid,
			command,
			address,
			argv: argvs.get(pid) ?? "",
			self: pid === process.pid,
		});
	}
	return rows.sort((a, b) => a.port - b.port);
}

export interface KillResult {
	alive: boolean;
	signal: "SIGTERM" | "SIGKILL";
	note: string;
}

/**
 * Actually end the process: SIGTERM, wait for it to go, then SIGKILL.
 *
 * Liveness comes from `ps`, not `kill -0`: a killed process whose parent has
 * not reaped it stays a zombie, and `kill -0` still succeeds on one. A zombie
 * is dead for our purposes - it holds no port and runs no code.
 */
async function killProcess(pid: number): Promise<KillResult> {
	const alive = async (): Promise<boolean> => {
		const state = (await $`ps -p ${pid} -o state=`.nothrow().text()).trim();
		return state.length > 0 && !state.startsWith("Z");
	};

	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return { alive: false, signal: "SIGTERM", note: "already gone" };
	}

	for (let i = 0; i < 12; i++) {
		await Bun.sleep(250);
		if (!(await alive())) return { alive: false, signal: "SIGTERM", note: "exited" };
	}

	try {
		process.kill(pid, "SIGKILL");
	} catch {
		return { alive: false, signal: "SIGKILL", note: "exited" };
	}
	await Bun.sleep(500);
	const stillAlive = await alive();
	return {
		alive: stillAlive,
		signal: "SIGKILL",
		note: stillAlive ? "owned by another user or unkillable" : "killed",
	};
}

// ----------------------------------------------------------------- projects

const PROJECT_LABEL_PREFIX = "dev.omp.panel.project.";

type PackageManager = "bun" | "pnpm" | "yarn" | "npm";
type Launch = NonNullable<ProjectRow["launch"]>;

interface ProjectInfo {
	name: string;
	path: string;
	launch: Launch | null;
	override: ProjectOverride | null;
	/** Installed .app that belongs to this project: linked by hand, or a Tauri productName. */
	app: string | null;
}

interface ProcessInfo {
	pid: number;
	executable: string;
	command: string;
	argv: string;
	cwd: string;
}

/** Conventional files that mean "run this folder", checked after package.json. */
const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
const START_SCRIPTS = ["start.sh", "run.sh", "dev.sh"];

/** LaunchAgent-label-safe slug for a project's directory name. */
function slug(name: string): string {
	return name.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
}

function projectLog(name: string): string {
	return join(tmpdir(), `omp-panel-project-${slug(name)}.log`);
}

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

/** Picks a package manager from the lockfile actually checked in, so
 *  starting a project does not silently install with the wrong one. */
async function detectPackageManager(dir: string): Promise<PackageManager> {
	if (await exists(join(dir, "bun.lock"))) return "bun";
	if (await exists(join(dir, "bun.lockb"))) return "bun";
	if (await exists(join(dir, "pnpm-lock.yaml"))) return "pnpm";
	if (await exists(join(dir, "yarn.lock"))) return "yarn";
	return "npm";
}

async function readOverrides(): Promise<Record<string, ProjectOverride>> {
	const raw = await readFile(PROJECTS_JSON, "utf8").catch(() => null);
	if (!raw) return {};
	const overrides: Record<string, ProjectOverride> = {};
	for (const [name, value] of Object.entries(asRecord(JSON.parse(raw)) ?? {})) {
		const entry = asRecord(value);
		const override: ProjectOverride = {};
		if (typeof entry?.command === "string" && entry.command.trim()) override.command = entry.command.trim();
		if (typeof entry?.app === "string" && entry.app.trim()) override.app = entry.app.trim();
		if (override.command || override.app) overrides[name] = override;
	}
	return overrides;
}

async function writeOverride(name: string, override: ProjectOverride): Promise<void> {
	const overrides = await readOverrides();
	if (override.command || override.app) overrides[name] = override;
	else delete overrides[name];
	await mkdir(dirname(PROJECTS_JSON), { recursive: true });
	await writeFile(PROJECTS_JSON, `${JSON.stringify(overrides, null, "\t")}\n`, "utf8");
}

/** A Tauri project declares the name its built app installs under, which is
 *  real identity rather than a guess from the folder name. */
async function installedTauriApp(path: string): Promise<string | null> {
	const raw = await readFile(join(path, "src-tauri/tauri.conf.json"), "utf8").catch(() => null);
	if (!raw) return null;
	let productName: unknown;
	try {
		const conf = asRecord(JSON.parse(raw));
		productName = conf?.productName ?? asRecord(conf?.package)?.productName;
	} catch {
		return null;
	}
	if (typeof productName !== "string") return null;
	for (const dir of ["/Applications", join(HOME, "Applications")]) {
		const app = join(dir, `${productName}.app`);
		if (await exists(app)) return app;
	}
	return null;
}

/** First match wins: a saved custom command, the linked app, package.json
 *  dev/start, a compose file, then a conventional start script. */
async function detectLaunch(path: string, override: ProjectOverride | null, app: string | null): Promise<Launch | null> {
	if (override?.command) return { kind: "command", target: override.command, source: "custom" };
	if (app) return { kind: "app", target: app, source: override?.app ? "custom" : "src-tauri" };
	const raw = await readFile(join(path, "package.json"), "utf8").catch(() => null);
	if (raw) {
		try {
			const scripts = asRecord(asRecord(JSON.parse(raw))?.scripts);
			const script = scripts?.dev ? "dev" : scripts?.start ? "start" : undefined;
			if (script) {
				return { kind: "command", target: `${await detectPackageManager(path)} run ${script}`, source: "package.json" };
			}
		} catch {
			// A malformed package file must not hide the other launch signals.
		}
	}
	for (const file of COMPOSE_FILES) {
		if (await exists(join(path, file))) return { kind: "command", target: "docker compose up", source: file };
	}
	for (const file of START_SCRIPTS) {
		if (await exists(join(path, file))) return { kind: "command", target: `bash ${file}`, source: file };
	}
	return null;
}

/** Every direct directory under ~/git is a project, whether or not it has a launch command. */
async function findProjects(): Promise<ProjectInfo[]> {
	const [entries, overrides] = await Promise.all([
		readdir(GIT_DIR, { withFileTypes: true }).catch(() => []),
		readOverrides(),
	]);
	const rows = await Promise.all(
		entries
			.filter((e) => e.isDirectory())
			.map(async (entry): Promise<ProjectInfo> => {
				const path = join(GIT_DIR, entry.name);
				const override = overrides[entry.name] ?? null;
				const app = override?.app ?? (await installedTauriApp(path));
				return { name: entry.name, path, override, app, launch: await detectLaunch(path, override, app) };
			}),
	);
	return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/** Collect cwd and command evidence by PID instead of treating every open
 *  terminal directory as a running app. Machine-readable lsof preserves spaces. */
async function listProjectProcesses(): Promise<ProcessInfo[]> {
	const [out, executables, argvs] = await Promise.all([
		$`lsof -a -d cwd -n -P -Fpn`.cwd("/").text(),
		psField("comm"),
		psField("command"),
	]);
	const cwds = new Map<number, string>();
	let pid = 0;
	for (const line of out.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
	}
	return [...executables].map(([pid, executable]) => ({
		pid,
		executable,
		command: basename(executable).replace(/^-/, ""),
		argv: argvs.get(pid) ?? "",
		cwd: cwds.get(pid) ?? "",
	}));
}

/** pid -> listening TCP ports. lsof exits 1 when nothing listens. */
async function listeningPortsByPid(): Promise<Map<number, number[]>> {
	const out = await $`lsof -nP -iTCP -sTCP:LISTEN -Fpn`.cwd("/").nothrow().text();
	const byPid = new Map<number, number[]>();
	let pid = 0;
	for (const line of out.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		const port = line.startsWith("n") ? Number(line.match(/:(\d+)$/)?.[1]) : NaN;
		if (!pid || !Number.isFinite(port)) continue;
		const ports = byPid.get(pid) ?? [];
		if (!ports.includes(port)) ports.push(port);
		byPid.set(pid, ports);
	}
	return byPid;
}

/** Sitting in a project folder is not running it: shells, agents, editors
 *  and pagers only count when their argv names the project. */
const CWD_IGNORED: Record<string, true> = {
	sh: true, bash: true, zsh: true, fish: true, dash: true, ksh: true, csh: true, tcsh: true,
	omp: true, claude: true, codex: true, gemini: true, "cursor-agent": true,
	vi: true, vim: true, nvim: true, nano: true, emacs: true, less: true, man: true,
	git: true, lazygit: true, ssh: true, top: true, htop: true, btop: true, tail: true, watch: true,
};
const TERMINAL_HOSTS: Record<string, true> = { tmux: true, screen: true };

function insideProject(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

/** Match complete absolute project paths, not similarly named siblings.
 *  ps prints argv as text, so match against the known root without splitting spaces. */
function mentionsProject(argv: string, root: string): boolean {
	const prefix = `${root}/`;
	let offset = argv.indexOf(prefix);
	while (offset !== -1) {
		const before = offset === 0 ? "" : argv[offset - 1]!;
		if (!before || /[\s"'=]/.test(before)) return true;
		offset = argv.indexOf(prefix, offset + prefix.length);
	}
	return false;
}

function matchProcesses(project: ProjectInfo, processes: ProcessInfo[], canonicalRoot: string): ProcessInfo[] {
	const roots = [project.path, join(canonicalRoot, project.name)];
	return processes
		.filter((proc) =>
			!Object.hasOwn(TERMINAL_HOSTS, proc.command) && (
				(project.app !== null && insideProject(proc.executable, project.app)) ||
				roots.some((root) =>
					(!Object.hasOwn(CWD_IGNORED, proc.command) && insideProject(proc.cwd, root)) ||
					insideProject(proc.executable, root) ||
					mentionsProject(proc.argv, root),
				)
			),
		)
		.sort((a, b) => a.pid - b.pid);
}

/** `git status` per repo is the slowest part of a scan, so reuse the last
 *  answer until HEAD or the index moves, or it is 30s old. `--no-optional-locks`
 *  keeps status from rewriting the index and invalidating its own cache key. */
const gitCache = new Map<string, { key: string; at: number; info: GitInfo }>();
async function gitInfo(path: string): Promise<GitInfo | null> {
	const [head, index] = await Promise.all([
		stat(join(path, ".git/HEAD")).catch(() => null),
		stat(join(path, ".git/index")).catch(() => null),
	]);
	if (!head) return null;
	const key = `${head.mtimeMs}:${index?.mtimeMs ?? 0}`;
	const cached = gitCache.get(path);
	if (cached && cached.key === key && Date.now() - cached.at < 30_000) return cached.info;
	const result = await $`git --no-optional-locks -C ${path} status --porcelain=v2 --branch`.cwd("/").nothrow().quiet();
	if (result.exitCode !== 0) return null;
	const info: GitInfo = { branch: "", changes: 0, ahead: 0, behind: 0 };
	for (const line of result.stdout.toString().split("\n")) {
		if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
		else if (line.startsWith("# branch.ab ")) {
			const [ahead, behind] = line.slice(12).split(" ").map((n) => Math.abs(Number(n)));
			info.ahead = ahead ?? 0;
			info.behind = behind ?? 0;
		} else if (line && !line.startsWith("#")) info.changes++;
	}
	gitCache.set(path, { key, at: Date.now(), info });
	return info;
}

async function listApps(): Promise<ProjectRow[]> {
	const [projects, processes, portsByPid, canonicalRoot] = await Promise.all([
		findProjects(), listProjectProcesses(), listeningPortsByPid(), realpath(GIT_DIR),
	]);
	return Promise.all(projects.map(async (p): Promise<ProjectRow> => {
		const matched = matchProcesses(p, processes, canonicalRoot);
		const log = projectLog(p.name);
		const [git, hasLog] = await Promise.all([gitInfo(p.path), exists(log)]);
		return {
			name: p.name,
			path: p.path,
			launch: p.launch,
			override: p.override,
			running: matched.length > 0,
			self: matched.some((m) => m.pid === process.pid),
			processes: matched.map(({ pid, command }) => ({ pid, command })),
			ports: [...new Set(matched.flatMap((m) => portsByPid.get(m.pid) ?? []))].sort((a, b) => a - b),
			git,
			log: hasLog ? log : null,
		};
	}));
}

function xmlEscape(text: string): string {
	return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/**
 * Commands run in a dedicated LaunchAgent per project, the same mechanism the
 * panel's own server uses for itself: a plain backgrounded child would share
 * this server's job and die the next time it restarts, and launchd's
 * job-level stop takes the whole process tree with it. `zsh -l` gives the
 * command the same PATH a terminal would (Homebrew, pipx, uv).
 */
async function startProject(project: ProjectInfo): Promise<void> {
	const { name, path, launch } = project;
	if (!launch) throw new Error(`${name} has no start command yet; set one with Command`);
	if (launch.kind === "app") {
		const result = await $`open ${launch.target}`.nothrow().quiet();
		if (result.exitCode !== 0) throw new Error(`failed to open ${launch.target}: ${result.stderr.toString().trim()}`);
		return;
	}
	const label = PROJECT_LABEL_PREFIX + slug(name);
	const domain = `gui/${process.getuid!()}`;
	await $`launchctl bootout ${domain}/${label}`.nothrow().quiet();

	const plistPath = join(HOME, "Library/LaunchAgents", `${label}.plist`);
	const log = projectLog(name);
	// launchd writes from offset 0 without truncating, so clear the previous run first.
	await writeFile(log, "", "utf8");
	await mkdir(dirname(plistPath), { recursive: true });
	await writeFile(
		plistPath,
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${label}</string>
	<key>ProgramArguments</key>
	<array><string>/bin/zsh</string><string>-lc</string><string>${xmlEscape(launch.target)}</string></array>
	<key>WorkingDirectory</key><string>${xmlEscape(path)}</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><false/>
	<key>ProcessType</key><string>Interactive</string>
	<key>StandardOutPath</key><string>${xmlEscape(log)}</string>
	<key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`,
		"utf8",
	);
	const result = await $`launchctl bootstrap ${domain} ${plistPath}`.nothrow().quiet();
	if (result.exitCode !== 0) throw new Error(`failed to start ${name}: see ${log}`);
}

/**
 * Stops the project however it was started. Graceful first: the panel's own
 * launchd job is booted out and a linked app is asked to quit. Whatever
 * still matches the project afterwards (servers started from a terminal,
 * leftovers) gets SIGTERM, then SIGKILL.
 */
async function stopProject(project: ProjectInfo): Promise<void> {
	const remaining = async () => {
		const [processes, canonicalRoot] = await Promise.all([listProjectProcesses(), realpath(GIT_DIR)]);
		return matchProcesses(project, processes, canonicalRoot);
	};
	const before = await remaining();
	if (before.some((p) => p.pid === process.pid)) {
		throw new Error("refusing to stop the panel itself");
	}

	const label = PROJECT_LABEL_PREFIX + slug(project.name);
	const bootout = await $`launchctl bootout gui/${process.getuid!()}/${label}`.nothrow().quiet();
	let graceful = bootout.exitCode === 0;
	// Only ask a running app to quit: AppleScript may launch one that is not.
	const { app } = project;
	if (app && before.some((p) => insideProject(p.executable, app))) {
		const quit = await $`osascript -e ${`quit application ${JSON.stringify(app)}`}`.nothrow().quiet();
		graceful ||= quit.exitCode === 0;
	}

	let left = await remaining();
	for (let i = 0; graceful && left.length > 0 && i < 12; i++) {
		await Bun.sleep(250);
		left = await remaining();
	}
	const results = await Promise.all(left.map((p) => killProcess(p.pid)));
	const survivors = left.filter((_, i) => results[i]!.alive);
	if (survivors.length > 0) {
		throw new Error(`could not stop ${survivors.map((p) => `${p.command} (PID ${p.pid})`).join(", ")}`);
	}
}

/** Last lines of a panel-started run's output. */
async function readProjectLog(name: string): Promise<string> {
	const text = await readFile(projectLog(name), "utf8").catch(() => "");
	return text.split("\n").slice(-300).join("\n");
}

async function openProject(project: ProjectInfo, target: "finder" | "editor"): Promise<void> {
	let args = [project.path];
	if (target === "editor") {
		const editor = (await exists("/Applications/Cursor.app")) ? "Cursor" : "Visual Studio Code";
		args = ["-a", editor, project.path];
	}
	const result = await $`open ${args}`.nothrow().quiet();
	if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `failed to open ${project.name}`);
}

// ------------------------------------------------------------------- skills

/** Pull `description:` from SKILL.md frontmatter. Uses the real parser so
 *  folded/literal block scalars (`description: >`) resolve to their text. */
function frontmatterDescription(src: string): string {
	if (!src.startsWith("---")) return "";
	const end = src.indexOf("\n---", 3);
	if (end === -1) return "";
	const front = asRecord(parse(src.slice(3, end)));
	return typeof front?.description === "string" ? front.description.trim() : "";
}

async function listSkills(): Promise<SkillRow[]> {
	const doc = parseDocument((await readFile(CONFIG_YML, "utf8").catch(() => "")) || "{}");
	const ignored = new Set(configStringList(doc, "skills", "ignoredSkills"));
	const rows: SkillRow[] = [];

	for (const dir of configStringList(doc, "skills", "customDirectories")) {
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const src = await readFile(join(dir, entry.name, "SKILL.md"), "utf8").catch(() => null);
			if (src === null) continue;
			rows.push({
				name: entry.name,
				description: frontmatterDescription(src),
				dir,
				enabled: !ignored.has(entry.name),
			});
		}
	}
	return rows.sort((a, b) => a.name.localeCompare(b.name));
}

async function setSkillEnabled(name: string, enabled: boolean): Promise<void> {
	// parseDocument (not parse) so comments and key order in config.yml survive.
	const doc = parseDocument((await readFile(CONFIG_YML, "utf8").catch(() => "")) || "{}");
	const ignored = new Set(configStringList(doc, "skills", "ignoredSkills"));
	if (enabled) ignored.delete(name);
	else ignored.add(name);
	doc.setIn(["skills", "ignoredSkills"], [...ignored].sort());
	await writeFile(CONFIG_YML, doc.toString(), "utf8");
}

/** Removes the skill's directory from disk, not just config - this is a
 *  delete, not a hide. Also drops any stale `ignoredSkills` entry left
 *  pointing at a name that no longer exists. */
async function deleteSkill(name: string): Promise<void> {
	const skill = (await listSkills()).find((s) => s.name === name);
	if (!skill) throw new Error(`unknown skill ${name}`);
	await rm(join(skill.dir, skill.name), { recursive: true, force: true });

	const doc = parseDocument((await readFile(CONFIG_YML, "utf8").catch(() => "")) || "{}");
	const ignored = new Set(configStringList(doc, "skills", "ignoredSkills"));
	if (ignored.delete(name)) {
		doc.setIn(["skills", "ignoredSkills"], [...ignored].sort());
		await writeFile(CONFIG_YML, doc.toString(), "utf8");
	}
}

// ---------------------------------------------------------------------- mcp

/**
 * Every config omp discovers MCP servers from, in omp's precedence order.
 * The first definition of a name wins; later ones are shadowed, not merged.
 * `key` is the property holding the server map in that file's shape.
 */
const MCP_SOURCES: { label: string; path: string; key: string; toml?: true }[] = [
	{ label: "omp", path: join(HOME, ".omp/agent/mcp.json"), key: "mcpServers" },
	{ label: "omp", path: join(HOME, ".omp/agent/.mcp.json"), key: "mcpServers" },
	{ label: "claude", path: join(HOME, ".claude.json"), key: "mcpServers" },
	{ label: "claude", path: join(HOME, ".claude/mcp.json"), key: "mcpServers" },
	{ label: "codex", path: join(HOME, ".codex/config.toml"), key: "mcp_servers", toml: true },
	{ label: "gemini", path: join(HOME, ".gemini/settings.json"), key: "mcpServers" },
	{ label: "cursor", path: join(HOME, ".cursor/mcp.json"), key: "mcpServers" },
	{ label: "opencode", path: join(HOME, ".config/opencode/opencode.json"), key: "mcp" },
];

async function readConfigFile(path: string, toml?: true): Promise<Record<string, unknown>> {
	const text = await readFile(path, "utf8").catch(() => "");
	if (!text.trim()) return {};
	try {
		return asRecord(toml ? Bun.TOML.parse(text) : JSON.parse(text)) ?? {};
	} catch {
		return {};
	}
}

/** The denylist omp applies across every source, in omp's own config. */
async function readDenylist(): Promise<string[]> {
	const cfg = await readConfigFile(MCP_JSON);
	return asStringList(cfg.disabledServers);
}

async function listMcp(): Promise<McpListing> {
	const disabled = new Set(await readDenylist());
	const byName = new Map<string, McpRow>();
	const sources: { label: string; path: string; count: number }[] = [];

	for (const src of MCP_SOURCES) {
		const cfg = await readConfigFile(src.path, src.toml);
		const servers = asRecord(cfg[src.key]);
		if (!servers) continue;
		const names = Object.keys(servers);
		if (names.length === 0) continue;
		sources.push({ label: src.label, path: src.path, count: names.length });

		for (const [name, value] of Object.entries(servers)) {
			// First definition wins; record later ones as shadowed instead.
			const existing = byName.get(name);
			if (existing) {
				if (!existing.shadowedBy.includes(src.label)) existing.shadowedBy.push(src.label);
				continue;
			}
			const entry = asRecord(value) ?? {};
			const url = typeof entry.url === "string" ? entry.url : undefined;
			const command = typeof entry.command === "string" ? entry.command : undefined;
			const target = url ?? [command, ...asStringList(entry.args)].filter(Boolean).join(" ");
			byName.set(name, {
				name,
				transport: typeof entry.type === "string" ? entry.type : url ? "http" : "stdio",
				target: target || "-",
				// disabledServers is the cross-source denylist; the entry's own
				// `enabled: false` is the weaker per-entry switch.
				enabled: !disabled.has(name) && entry.enabled !== false,
				disabledByList: disabled.has(name),
				source: src.label,
				shadowedBy: [],
			});
		}
	}

	return {
		rows: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
		denylistPath: MCP_JSON,
		sources,
	};
}

async function setMcpEnabled(name: string, enabled: boolean): Promise<void> {
	// Writes omp's own mcp.json even when the server is defined elsewhere:
	// disabledServers is a cross-source denylist keyed by name.
	const cfg = await readConfigFile(MCP_JSON);
	const disabled = new Set(asStringList(cfg.disabledServers));
	if (enabled) disabled.delete(name);
	else disabled.add(name);
	cfg.disabledServers = [...disabled].sort();
	await mkdir(dirname(MCP_JSON), { recursive: true });
	await writeFile(MCP_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
}

/**
 * Removes the server from every source file that defines it, not just the
 * highest-precedence one - deleting only the winning definition would let
 * a shadowed lower-precedence one quietly take its place afterward. JSON
 * sources round-trip through JSON.stringify like `setMcpEnabled` already
 * does; the one TOML source (codex) round-trips through Bun.TOML, which
 * does not preserve comments the way `yaml`'s parseDocument does for
 * config.yml, so a delete there may reformat the file.
 */
async function deleteMcp(name: string): Promise<void> {
	let found = false;
	for (const src of MCP_SOURCES) {
		const cfg = await readConfigFile(src.path, src.toml);
		const servers = asRecord(cfg[src.key]);
		if (!servers || !(name in servers)) continue;
		found = true;
		delete servers[name];
		const text = src.toml ? Bun.TOML.stringify(cfg) : `${JSON.stringify(cfg, null, 2)}\n`;
		await writeFile(src.path, text, "utf8");
	}
	if (!found) throw new Error(`${name} not found in any MCP config`);

	const denyCfg = await readConfigFile(MCP_JSON);
	const disabled = new Set(asStringList(denyCfg.disabledServers));
	if (disabled.delete(name)) {
		denyCfg.disabledServers = [...disabled].sort();
		await mkdir(dirname(MCP_JSON), { recursive: true });
		await writeFile(MCP_JSON, `${JSON.stringify(denyCfg, null, 2)}\n`, "utf8");
	}
}

// ------------------------------------------------------------------ routes

const server = Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	idleTimeout: 30,
	async fetch(req) {
		const path = new URL(req.url).pathname;

		try {
			if (path === "/" || path === "/index.html") {
				return new Response(Bun.file(join(import.meta.dir, "index.html")));
			}

			if (path === "/api/ports") return json(await listPorts());

			if (path === "/api/ports/kill" && req.method === "POST") {
				const body = asRecord(await req.json()) ?? {};
				const pid = Number(body.pid);
				if (!Number.isFinite(pid)) return json({ error: "pid required" }, 400);
				if (pid === process.pid) return json({ error: "refusing to kill the panel itself" }, 400);
				const result = await killProcess(pid);
				return result.alive
					? json({ error: `pid ${pid} survived SIGKILL (${result.note})` }, 500)
					: json({ ok: true, signal: result.signal });
			}

			if (path === "/api/apps") return json(await listApps());

			if (path.startsWith("/api/apps/")) {
				const body = req.method === "POST" ? (asRecord(await req.json()) ?? {}) : {};
				const name = req.method === "POST" ? body.name : new URL(req.url).searchParams.get("name");
				if (typeof name !== "string") return json({ error: "name required" }, 400);
				// Only names the scan itself found, so a request cannot point outside ~/git.
				const project = (await findProjects()).find((p) => p.name === name);
				if (!project) return json({ error: `no project named ${name}` }, 404);

				if (path === "/api/apps/toggle" && req.method === "POST") {
					if (typeof body.enabled !== "boolean") return json({ error: "enabled required" }, 400);
					if (body.enabled && !project.launch) {
						return json({ error: `${name} has no start command yet; set one with Command` }, 400);
					}
					await (body.enabled ? startProject(project) : stopProject(project));
					return json({ ok: true });
				}

				if (path === "/api/apps/override" && req.method === "POST") {
					const command = typeof body.command === "string" ? body.command.trim() : "";
					const app = typeof body.app === "string" ? body.app.trim() : "";
					if (app && (!app.endsWith(".app") || !(await exists(app)))) {
						return json({ error: `${app} is not an installed .app` }, 400);
					}
					await writeOverride(name, { ...(command && { command }), ...(app && { app }) });
					return json({ ok: true });
				}

				if (path === "/api/apps/log") return json({ text: await readProjectLog(name) });

				if (path === "/api/apps/open" && req.method === "POST") {
					if (body.target !== "finder" && body.target !== "editor") {
						return json({ error: "target must be finder or editor" }, 400);
					}
					await openProject(project, body.target);
					return json({ ok: true });
				}
			}

			if (path.startsWith("/api/env/")) {
				const refresh = new URL(req.url).searchParams.has("refresh");
				if (path === "/api/env/global") return json(await globalEnv());
				if (path === "/api/env/runtimes") return json(await runtimes(refresh));
				if (path === "/api/env/packages") return json(await packages(refresh));
				if (path === "/api/env/projects") return json(await projectEnvs(GIT_DIR));
				if (path === "/api/env/reveal" && req.method === "POST") {
					const body = asRecord(await req.json()) ?? {};
					if (typeof body.key !== "string") return json({ error: "key required" }, 400);
					const value = typeof body.project === "string" && typeof body.file === "string"
						? await revealProject(GIT_DIR, body.project, body.file, body.key)
						: await revealGlobal(body.key);
					return value === null ? json({ error: `${body.key} not found` }, 404) : json({ value });
				}
			}

			if (path === "/api/agents") {
				if (req.method === "PUT") {
					await writeFile(AGENTS_MD, await req.text(), "utf8");
					return json({ ok: true });
				}
				return json({
					path: AGENTS_MD,
					content: await readFile(AGENTS_MD, "utf8").catch(() => ""),
				});
			}

			if (path === "/api/skills") return json(await listSkills());
			if (path === "/api/mcp") return json(await listMcp());

			if ((path === "/api/skills/toggle" || path === "/api/mcp/toggle") && req.method === "POST") {
				const body = asRecord(await req.json()) ?? {};
				if (typeof body.name !== "string" || typeof body.enabled !== "boolean") {
					return json({ error: "name and enabled required" }, 400);
				}
				if (path === "/api/skills/toggle") await setSkillEnabled(body.name, body.enabled);
				else await setMcpEnabled(body.name, body.enabled);
				return json({ ok: true });
			}

			if ((path === "/api/skills/delete" || path === "/api/mcp/delete") && req.method === "POST") {
				const body = asRecord(await req.json()) ?? {};
				if (typeof body.name !== "string") return json({ error: "name required" }, 400);
				if (path === "/api/skills/delete") await deleteSkill(body.name);
				else await deleteMcp(body.name);
				return json({ ok: true });
			}

			return new Response("not found", { status: 404 });
		} catch (err) {
			return json({ error: String(err) }, 500);
		}
	},
});

console.log(`omp-panel  http://127.0.0.1:${server.port}`);
