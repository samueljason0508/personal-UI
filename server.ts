// personalui: local control panel for listening ports, ~/git projects, AGENTS.md, skills and MCP servers.
// Binds loopback only. omp settings are written to the same files omp itself
// reads; the panel's own per-project settings live in PROJECTS_JSON.
import { $ } from "bun";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { globalEnv, packages, projectEnvs, revealGlobal, revealProject, runtimes, tilde as tildePath } from "./env.ts";
import { addServer, deleteServer, listMcp, MCP_CLIENTS, setClient, splitCommand, testServer, type McpClient, type McpDef } from "./mcp.ts";
import { agentsTargets, coverProfile, deleteSkill, listSkills, readSkill, setSkillApp, setSkillEnabled, setSkillOmp, shareSkill, syncAgents, syncSkills, uncoveredProfiles } from "./skills.ts";
import { listAccounts } from "./accounts.ts";

const HOME = homedir();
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
	/** The ~/git project this process belongs to, by the same matching the Apps page uses. */
	project: string | null;
	/** Part of macOS itself (/System, /usr/libexec, /usr/sbin), not something you started. */
	system: boolean;
}

export interface ProjectRow {
	name: string;
	path: string;
	/** command: run by the panel; app: an installed .app; service: someone else's LaunchAgent (target is its label). */
	launch: { kind: "command" | "app" | "service"; target: string; source: string } | null;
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
	/** The panel started it and it exited with an error; stays until the next start or a stop. */
	crash: { code: number; reason: string; at: number } | null;
	/** The latest start or stop the panel ran, step by step. */
	activity: Activity | null;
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
	const [out, comms, argvs, projects, processes, canonicalRoot] = await Promise.all([
		$`lsof -nP -iTCP -sTCP:LISTEN`.nothrow().text(),
		psField("comm"),
		psField("command"),
		findProjects(),
		listProjectProcesses(),
		realpath(GIT_DIR).catch(() => GIT_DIR),
	]);
	const owner = new Map<number, string>();
	for (const project of projects) {
		for (const proc of matchProcesses(project, processes, canonicalRoot)) owner.set(proc.pid, project.name);
	}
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
			project: owner.get(pid) ?? null,
			system: /^\/(System|usr\/libexec|usr\/sbin|Library\/Apple)\//.test(comm ?? ""),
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
	/** A LaunchAgent in ~/Library/LaunchAgents that runs something from this folder. */
	service: LaunchAgent | null;
}

interface LaunchAgent {
	label: string;
	plist: string;
	log: string | null;
	text: string;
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

/** First match wins: a saved custom command, the linked app, a LaunchAgent
 *  that already runs it, package.json dev/start, a compose file, then a
 *  conventional start script. */
async function detectLaunch(path: string, override: ProjectOverride | null, app: string | null, service: LaunchAgent | null): Promise<Launch | null> {
	if (override?.command) return { kind: "command", target: override.command, source: "custom" };
	if (app) return { kind: "app", target: app, source: override?.app ? "custom" : "src-tauri" };
	if (service) return { kind: "service", target: service.label, source: basename(service.plist) };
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

/** Every visible directory under ~/git is a project, whether or not it has a launch command.
 *  Dot folders (`.metadata`, tool caches) are tool state, not projects. */
async function findProjects(): Promise<ProjectInfo[]> {
	const [entries, overrides, agents] = await Promise.all([
		readdir(GIT_DIR, { withFileTypes: true }).catch(() => []),
		readOverrides(),
		userLaunchAgents(),
	]);
	const rows = await Promise.all(
		entries
			.filter((e) => e.isDirectory() && !e.name.startsWith("."))
			.map(async (entry): Promise<ProjectInfo> => {
				const path = join(GIT_DIR, entry.name);
				const override = overrides[entry.name] ?? null;
				const app = override?.app ?? (await installedTauriApp(path));
				const service = agents.find((a) => a.text.includes(`<string>${path}/`) || a.text.includes(`<string>${path}</string>`)) ?? null;
				return { name: entry.name, path, override, app, service, launch: await detectLaunch(path, override, app, service) };
			}),
	);
	return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The user's own LaunchAgents, minus the panel's. One with KeepAlive brings
 * its process straight back after a kill, so stopping a project it runs has
 * to unload the job instead (Local-Uncensored-AI's llama-server is run by
 * one). Binary plists are skipped; editors write XML.
 */
async function userLaunchAgents(): Promise<LaunchAgent[]> {
	const dir = join(HOME, "Library/LaunchAgents");
	const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".plist") && !f.startsWith("dev.omp.panel."));
	const agents = await Promise.all(files.map(async (file): Promise<LaunchAgent | null> => {
		const text = await readFile(join(dir, file), "utf8").catch(() => "");
		const label = text.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
		if (!label) return null;
		const log = text.match(/<key>Standard(?:Out|Error)Path<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? null;
		return { label, plist: join(dir, file), log, text };
	}));
	return agents.filter((a) => a !== null);
}

/** pid → label for every running job in the user's launchd domain. */
async function launchdPids(): Promise<Map<number, string>> {
	const out = await $`launchctl list`.nothrow().quiet().text();
	const byPid = new Map<number, string>();
	for (const line of out.split("\n")) {
		const [pid, , label] = line.split("\t");
		if (label && /^\d+$/.test(pid ?? "")) byPid.set(Number(pid), label);
	}
	return byPid;
}

/** Where a project's output goes: its own service's log, or the panel's run log. */
function logPath(project: ProjectInfo): string {
	return project.launch?.kind === "service" && project.service?.log ? project.service.log : projectLog(project.name);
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

/**
 * Exit status of every panel-started job that is no longer running, from one
 * `launchctl list`. A failed job stays loaded (KeepAlive is off, so it never
 * reruns) precisely so its crash outlives the request that started it.
 */
async function exitedJobs(): Promise<Map<string, number>> {
	const out = await $`launchctl list`.nothrow().quiet().text();
	const exited = new Map<string, number>();
	for (const line of out.split("\n")) {
		const [pid, status, label] = line.split("\t");
		if (pid === "-" && label?.startsWith(PROJECT_LABEL_PREFIX)) exited.set(label, Number(status));
	}
	return exited;
}

async function listApps(): Promise<ProjectRow[]> {
	const [projects, processes, portsByPid, canonicalRoot, exited] = await Promise.all([
		findProjects(), listProjectProcesses(), listeningPortsByPid(), realpath(GIT_DIR), exitedJobs(),
	]);
	return Promise.all(projects.map(async (p): Promise<ProjectRow> => {
		const matched = matchProcesses(p, processes, canonicalRoot);
		const log = logPath(p);
		const [git, logStat] = await Promise.all([gitInfo(p.path), stat(log).catch(() => null)]);
		// Positive is an exit code; negative is a signal, which is how a stop ends a job.
		const code = exited.get(PROJECT_LABEL_PREFIX + slug(p.name)) ?? 0;
		const crash = code > 0 && matched.length === 0
			? { code, reason: lastLogLines(await readFile(log, "utf8").catch(() => "")), at: logStat?.mtimeMs ?? Date.now() }
			: null;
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
			log: logStat ? log : null,
			crash,
			activity: activities.get(p.name) ?? null,
		};
	}));
}

function xmlEscape(text: string): string {
	return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

// ---------------------------------------------------------------- activity

/** One step of a start or stop, as the Projects page shows it. */
export interface ActivityEntry {
	at: number;
	/** run: a command the panel ran, with its exit code and output. */
	kind: "run" | "note" | "ok" | "error";
	text: string;
	code?: number;
	output?: string;
}

export interface Activity {
	action: "start" | "stop";
	startedAt: number;
	finishedAt: number | null;
	ok: boolean | null;
	entries: ActivityEntry[];
}

/** The latest start or stop per project, kept in memory so the page can follow it live. */
const activities = new Map<string, Activity>();

function shellQuote(args: string[]): string {
	return args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** Records what a start or stop does, step by step, as it happens. */
class Journal {
	constructor(private readonly activity: Activity) {}

	note(text: string, kind: ActivityEntry["kind"] = "note"): void {
		this.activity.entries.push({ at: Date.now(), kind, text });
	}

	async run(args: string[]) {
		const result = await $`${args}`.nothrow().quiet();
		const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
		this.activity.entries.push({ at: Date.now(), kind: "run", text: shellQuote(args), code: result.exitCode, output: output.slice(-4000) });
		return result;
	}
}

/** Run a start or stop with a fresh journal; the journal outlives a failure so the page can show it. */
async function track(name: string, action: Activity["action"], work: (journal: Journal) => Promise<void>): Promise<void> {
	const activity: Activity = { action, startedAt: Date.now(), finishedAt: null, ok: null, entries: [] };
	activities.set(name, activity);
	const journal = new Journal(activity);
	try {
		await work(journal);
		activity.ok = true;
	} catch (err) {
		journal.note(err instanceof Error ? err.message : String(err), "error");
		activity.ok = false;
		throw err;
	} finally {
		activity.finishedAt = Date.now();
	}
}

/**
 * Commands run in a dedicated LaunchAgent per project, the same mechanism the
 * panel's own server uses for itself: a plain backgrounded child would share
 * this server's job and die the next time it restarts, and launchd's
 * job-level stop takes the whole process tree with it. `zsh -l` gives the
 * command the same PATH a terminal would (Homebrew, pipx, uv).
 */
async function startProject(project: ProjectInfo, journal: Journal): Promise<void> {
	const { name, path, launch } = project;
	if (!launch) throw new Error(`${name} has no start command yet`);
	const domain = `gui/${process.getuid!()}`;
	if (launch.kind === "app") {
		const result = await journal.run(["open", launch.target]);
		if (result.exitCode !== 0) throw new Error(`failed to open ${launch.target}`);
		journal.note(`Opened ${basename(launch.target)}`, "ok");
		return;
	}
	if (launch.kind === "service" && project.service) {
		journal.note(`${name} runs as the background service ${launch.target} (${tildePath(project.service.plist)})`);
		// Unloaded (a previous Stop booted it out) needs bootstrap; loaded and idle needs a kick.
		const boot = await journal.run(["launchctl", "bootstrap", domain, project.service.plist]);
		if (boot.exitCode !== 0) await journal.run(["launchctl", "kickstart", `${domain}/${launch.target}`]);
		await confirmStarted(name, `${domain}/${launch.target}`, logPath(project), journal);
		return;
	}
	const label = PROJECT_LABEL_PREFIX + slug(name);
	if ((await $`launchctl print ${domain}/${label}`.nothrow().quiet()).exitCode === 0) {
		journal.note("Unloading the previous run first");
		await journal.run(["launchctl", "bootout", `${domain}/${label}`]);
	}

	// Outside ~/Library/LaunchAgents on purpose: a plist there would rerun the
	// project at every login. bootstrap only needs the file to load the job.
	const plistPath = join(tmpdir(), `${label}.plist`);
	const log = projectLog(name);
	// launchd writes from offset 0 without truncating, so clear the previous run first.
	await writeFile(log, "", "utf8");
	const command = await prepareCommand(project, launch.target);
	if (command !== launch.target) journal.note(`Prepared: ${command}`);
	journal.note(`Running in ${tildePath(path)}: zsh -lc ${shellQuote([command])}`);
	await mkdir(dirname(plistPath), { recursive: true });
	await writeFile(
		plistPath,
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${label}</string>
	<key>ProgramArguments</key>
	<array><string>/bin/zsh</string><string>-lc</string><string>${xmlEscape(command)}</string></array>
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
	const result = await journal.run(["launchctl", "bootstrap", domain, plistPath]);
	if (result.exitCode !== 0) throw new Error(`launchd refused to start ${name}`);
	await confirmStarted(name, `${domain}/${label}`, log, journal);
}

/**
 * Do what anyone would do by hand before the command can work: install a
 * fresh clone's node_modules, or open Docker Desktop and wait for its daemon.
 */
async function prepareCommand(project: ProjectInfo, command: string): Promise<string> {
	const source = project.launch?.source ?? "";
	if (source === "package.json" && !(await exists(join(project.path, "node_modules")))) {
		return `${await detectPackageManager(project.path)} install && ${command}`;
	}
	if (COMPOSE_FILES.includes(source)) {
		const waitForDocker = "docker info >/dev/null 2>&1 || { open -ga Docker; for i in {1..90}; do docker info >/dev/null 2>&1 && break; sleep 1; done; }";
		return `${waitForDocker}; ${command}`;
	}
	return command;
}

/**
 * launchd accepting the job only means it was spawned. Watch it for a few
 * seconds: a command that exits that fast crashed (missing model, missing
 * .env value, missing package), and the switch must say so instead of
 * quietly flipping back off on the next refresh.
 */
async function confirmStarted(name: string, job: string, log: string, journal: Journal): Promise<void> {
	journal.note("Watching it for 6 seconds to make sure it stays up");
	for (let waited = 0; waited < 6000; waited += 500) {
		await Bun.sleep(500);
		const info = await $`launchctl print ${job}`.nothrow().quiet();
		const out = info.stdout.toString();
		if (info.exitCode === 0 && /\bstate = running\b/.test(out)) continue;
		const code = out.match(/last exit code = (\d+)/)?.[1];
		if (code === "0") {
			journal.note(`${name} finished on its own with exit code 0`, "ok");
			return;
		}
		throw new Error(`${name} stopped right after starting${code ? ` (exit ${code})` : ""}: ${lastLogLines(await readFile(log, "utf8").catch(() => ""))}`);
	}
	journal.note(`${name} is running`, "ok");
}

/** The few log lines that say why a start failed: the last error line and what follows it. */
function lastLogLines(text: string): string {
	const wrapper = /^(at |\^|}|[{\]]$)|^error: script ".*" exited|^npm (ERR!|error) |ELIFECYCLE/;
	const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !wrapper.test(l));
	if (!lines.length) return "it printed nothing";
	const errorAt = lines.findLastIndex((l) => /error|not found|missing|cannot|failed|denied/i.test(l));
	const from = errorAt >= 0 ? Math.max(errorAt - 1, 0) : lines.length - 2;
	return lines.slice(Math.max(from, 0), Math.max(from, 0) + 3).join(" · ").slice(0, 400);
}

/**
 * Stops the project however it was started. Graceful first: the panel's own
 * launchd job is booted out and a linked app is asked to quit. Whatever
 * still matches the project afterwards (servers started from a terminal,
 * leftovers) gets SIGTERM, then SIGKILL.
 */
async function stopProject(project: ProjectInfo, journal: Journal): Promise<void> {
	const remaining = async () => {
		const [processes, canonicalRoot] = await Promise.all([listProjectProcesses(), realpath(GIT_DIR)]);
		return matchProcesses(project, processes, canonicalRoot);
	};
	const describe = (list: ProcessInfo[]) => list.map((p) => `${p.command} (PID ${p.pid})`).join(", ");
	const before = await remaining();
	if (before.some((p) => p.pid === process.pid)) {
		throw new Error("refusing to stop the panel itself");
	}
	journal.note(before.length ? `Running now: ${describe(before)}` : "Nothing from this folder is running");

	// Unload whatever launchd job runs these processes. A KeepAlive agent
	// (the project's own service, or the panel's job) would otherwise respawn
	// the process the moment it is killed, so the switch could never stay off.
	const domain = `gui/${process.getuid!()}`;
	const owners = await launchdPids();
	const jobs = new Set<string>();
	const panelJob = PROJECT_LABEL_PREFIX + slug(project.name);
	if ((await $`launchctl print ${domain}/${panelJob}`.nothrow().quiet()).exitCode === 0) jobs.add(panelJob);
	if (project.service) jobs.add(project.service.label);
	for (const p of before) {
		const label = owners.get(p.pid);
		if (label && !label.startsWith("com.apple.") && !label.startsWith("application.")) {
			if (!jobs.has(label)) journal.note(`${p.command} (PID ${p.pid}) is run by the launchd job ${label}, which restarts it if it is only killed`);
			jobs.add(label);
		}
	}
	let graceful = false;
	for (const label of jobs) graceful = (await journal.run(["launchctl", "bootout", `${domain}/${label}`])).exitCode === 0 || graceful;
	// Only ask a running app to quit: AppleScript may launch one that is not.
	const { app } = project;
	if (app && before.some((p) => insideProject(p.executable, app))) {
		const quit = await journal.run(["osascript", "-e", `quit application ${JSON.stringify(app)}`]);
		graceful ||= quit.exitCode === 0;
	}

	let left = await remaining();
	if (graceful && left.length) journal.note(`Waiting up to 3s for ${describe(left)} to exit`);
	for (let i = 0; graceful && left.length > 0 && i < 12; i++) {
		await Bun.sleep(250);
		left = await remaining();
	}
	if (left.length) journal.note(`Sending SIGTERM (then SIGKILL after 3s) to ${describe(left)}`);
	const results = await Promise.all(left.map((p) => killProcess(p.pid)));
	left.forEach((p, i) => journal.note(`${p.command} (PID ${p.pid}): ${results[i]!.signal}, ${results[i]!.note}`, results[i]!.alive ? "error" : "note"));
	const survivors = left.filter((_, i) => results[i]!.alive);
	if (survivors.length > 0) throw new Error(`could not stop ${describe(survivors)}`);
	// A respawn shows up as a new PID a moment later; say so instead of claiming success.
	await Bun.sleep(700);
	const back = await remaining();
	if (back.length) throw new Error(`${describe(back)} came straight back; something outside the panel restarts it`);
	journal.note(`${project.name} is stopped`, "ok");
}

/** Last lines of a project's output. */
async function readProjectLog(path: string): Promise<string> {
	const text = await readFile(path, "utf8").catch(() => "");
	return text.split("\n").slice(-2000).join("\n");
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

// ------------------------------------------------------------------ routes

const server = Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	// MCP tests and package scans can take tens of seconds.
	idleTimeout: 120,
	async fetch(req) {
		const path = new URL(req.url).pathname;

		try {
			if (path === "/" || path === "/index.html") {
				return new Response(Bun.file(join(import.meta.dir, "index.html")));
			}

			if (path.startsWith("/ui/")) {
				const file = join(import.meta.dir, "ui", path.slice(4));
				if (!file.startsWith(join(import.meta.dir, "ui") + "/") || !(await Bun.file(file).exists())) {
					return new Response("not found", { status: 404 });
				}
				return new Response(Bun.file(file), { headers: { "cache-control": "no-cache" } });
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
						return json({ error: `${name} has no start command yet` }, 400);
					}
					await track(name, body.enabled ? "start" : "stop", (journal) =>
						body.enabled ? startProject(project, journal) : stopProject(project, journal));
					return json({ ok: true });
				}

				if (path === "/api/apps/activity") return json(activities.get(name) ?? null);

				if (path === "/api/apps/override" && req.method === "POST") {
					const command = typeof body.command === "string" ? body.command.trim() : "";
					const app = typeof body.app === "string" ? body.app.trim() : "";
					if (app && (!app.endsWith(".app") || !(await exists(app)))) {
						return json({ error: `${app} is not an installed .app` }, 400);
					}
					await writeOverride(name, { ...(command && { command }), ...(app && { app }) });
					return json({ ok: true });
				}

				if (path === "/api/apps/log") {
					const log = logPath(project);
					const info = await stat(log).catch(() => null);
					return json({ text: await readProjectLog(log), path: log, at: info?.mtimeMs ?? null });
				}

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
				const [content, targets, uncovered] = await Promise.all([
					readFile(AGENTS_MD, "utf8").catch(() => ""), agentsTargets(), uncoveredProfiles(),
				]);
				return json({ path: AGENTS_MD, content, targets, uncovered });
			}
			if (path === "/api/agents/sync" && req.method === "POST") return json({ linked: await syncAgents() });
			if (path === "/api/profiles/cover" && req.method === "POST") {
				const body = asRecord(await req.json()) ?? {};
				if (typeof body.dir !== "string") return json({ error: "dir required" }, 400);
				await coverProfile(body.dir);
				return json({ ok: true });
			}

			if (path === "/api/accounts") return json(await listAccounts());

			if (path === "/api/skills") return json({ ...(await listSkills()), uncovered: await uncoveredProfiles() });
			if (path === "/api/skills/sync" && req.method === "POST") return json(await syncSkills());
			if (path.startsWith("/api/skills/")) {
				const params = new URL(req.url).searchParams;
				const body = req.method === "POST" ? (asRecord(await req.json()) ?? {}) : {};
				const name = req.method === "POST" ? body.name : params.get("name");
				if (typeof name !== "string") return json({ error: "name required" }, 400);
				if (path === "/api/skills/read") return json(await readSkill(name));
				if (req.method === "POST") {
					if (path === "/api/skills/enabled" && typeof body.on === "boolean") await setSkillEnabled(name, body.on);
					else if (path === "/api/skills/omp" && typeof body.on === "boolean") await setSkillOmp(name, body.on);
					else if (path === "/api/skills/app" && typeof body.app === "string" && typeof body.on === "boolean") await setSkillApp(name, body.app, body.on);
					else if (path === "/api/skills/share") await shareSkill(name);
					else if (path === "/api/skills/delete") await deleteSkill(name);
					else return json({ error: "bad request" }, 400);
					return json({ ok: true });
				}
			}

			if (path === "/api/mcp") return json(await listMcp());

			if (path.startsWith("/api/mcp/") && req.method === "POST") {
				const body = asRecord(await req.json()) ?? {};
				if (typeof body.name !== "string") return json({ error: "name required" }, 400);
				if (path === "/api/mcp/client") {
					if (!MCP_CLIENTS.includes(body.client as McpClient) || typeof body.on !== "boolean") {
						return json({ error: "client and on required" }, 400);
					}
					await setClient(body.name, body.client as McpClient, body.on);
					return json({ ok: true });
				}
				if (path === "/api/mcp/delete") {
					await deleteServer(body.name);
					return json({ ok: true });
				}
				if (path === "/api/mcp/test") return json(await testServer(body.name));
				if (path === "/api/mcp/add") {
					const target = typeof body.target === "string" ? body.target.trim() : "";
					if (!target) return json({ error: "command or URL required" }, 400);
					const isUrl = /^https?:\/\//.test(target);
					const [command = "", ...args] = isUrl ? [] : splitCommand(target);
					const env: Record<string, string> = {};
					for (const line of String(body.env ?? "").split("\n")) {
						const eq = line.indexOf("=");
						if (eq > 0) env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
					}
					const def: McpDef = isUrl
						? { kind: "url", command: "", args: [], env: {}, url: target, headers: env }
						: { kind: "command", command, args, env, url: "", headers: {} };
					const clients = (Array.isArray(body.clients) ? body.clients : []).filter((c): c is McpClient => MCP_CLIENTS.includes(c as McpClient));
					await addServer(body.name, def, clients);
					return json({ ok: true });
				}
			}

			return new Response("not found", { status: 404 });
		} catch (err) {
			return json({ error: err instanceof Error ? err.message : String(err) }, 500);
		}
	},
});

console.log(`omp-panel  http://127.0.0.1:${server.port}`);
