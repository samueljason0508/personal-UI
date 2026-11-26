// Environment inventory for the Environment tab: what a fresh login shell
// exports, PATH in order, which runtimes actually run, what package managers
// have installed, and each project's own environment. Read-only; secret
// values leave the server only through an explicit reveal.
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";

const HOME = homedir();
const SHELL = process.env.SHELL || "/bin/zsh";

export interface EnvVar {
	name: string;
	/** Null when the name looks secret; fetch it with revealGlobal. */
	value: string | null;
	secret: boolean;
	/** `~/.zshrc:12`-style location of the assignment, when one is found. */
	source: string | null;
}

export interface PathEntry {
	dir: string;
	exists: boolean;
	/** Already listed earlier in PATH, so this occurrence does nothing. */
	duplicate: boolean;
	source: string | null;
	/** Executables here that an earlier PATH entry wins over. */
	shadowed: string[];
}

export interface GlobalEnv {
	shell: string;
	vars: EnvVar[];
	path: PathEntry[];
}

export interface Runtime {
	name: string;
	/** What the login shell runs for this name; null when it is not on PATH. */
	path: string | null;
	real: string | null;
	version: string | null;
	manager: string | null;
	/** Further copies later on PATH that never run by bare name. */
	others: string[];
}

export interface Package {
	name: string;
	version: string;
	outdated?: boolean;
	/** Installed only as a dependency of something else. */
	dependency?: boolean;
}

export interface PackageGroup {
	manager: string;
	packages: Package[];
	error?: string;
}

export interface Pin {
	tool: string;
	file: string;
	want: string;
	have: string | null;
	/** Null when the requirement cannot be compared mechanically. */
	ok: boolean | null;
}

export interface ProjectEnv {
	name: string;
	venv: { dir: string; python: string | null } | null;
	envFiles: { file: string; keys: { name: string; secret: boolean }[] }[];
	pins: Pin[];
}

/** Name parts that mark a value as secret. Whole parts, so `MAX_OUTPUT_TOKENS` stays visible. */
const SECRET_PARTS: Record<string, true> = {
	KEY: true, APIKEY: true, TOKEN: true, SECRET: true, PASSWORD: true, PASSWD: true, PASS: true, PWD: true,
	AUTH: true, CREDENTIAL: true, CREDENTIALS: true, PRIVATE: true, SESSION: true, COOKIE: true, DSN: true,
};
function isSecret(name: string): boolean {
	const parts = name.toUpperCase().split(/[^A-Z0-9]+/);
	return parts.some((part) => Object.hasOwn(SECRET_PARTS, part)) || /DATABASE_URL$/i.test(name);
}
const ENV_FILE = /^\.env(\..+)?$|^\.envrc$/;
/** Set by the shell itself on every start; never a configuration choice. */
const SHELL_NOISE: Record<string, true> = { _: true, PWD: true, OLDPWD: true, SHLVL: true, TERM: true };

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function tilde(path: string): string {
	return path === HOME || path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path;
}

/** Run a command with a deadline; resolves to stdout (or stderr when stdout is empty). */
async function run(argv: string[], env: Record<string, string>, timeout = 8000): Promise<{ ok: boolean; out: string }> {
	try {
		const proc = Bun.spawn(argv, { env, cwd: HOME, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { ok: code === 0, out: out.trim() || err.trim() };
	} catch (e) {
		return { ok: false, out: String(e) };
	}
}

// ------------------------------------------------------------------ global

/**
 * The environment a new terminal gets: an interactive login shell started from
 * a bare HOME/USER environment, so the panel's own launchd environment does not
 * leak in. A marker separates anything the startup files print from `env -0`.
 */
let envCache: { at: number; env: Map<string, string> } | undefined;
export async function loginEnv(): Promise<Map<string, string>> {
	if (envCache && Date.now() - envCache.at < 30_000) return envCache.env;
	const marker = "\0__PERSONALUI_ENV__\0";
	const user = process.env.USER ?? "";
	const proc = Bun.spawn([SHELL, "-lic", `printf '\\0__PERSONALUI_ENV__\\0'; env -0`], {
		// launchd hands every GUI terminal this PATH; without it zsh falls back to
		// its compiled-in default, which adds entries like /usr/ucb no terminal has.
		env: { HOME, USER: user, LOGNAME: user, SHELL, TERM: "dumb", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
		cwd: HOME,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: 15_000,
	});
	const out = await new Response(proc.stdout).text();
	await proc.exited;
	const at = out.lastIndexOf(marker);
	if (at === -1) throw new Error(`${SHELL} -lic did not finish; check your shell startup files`);
	const env = new Map<string, string>();
	for (const entry of out.slice(at + marker.length).split("\0")) {
		const eq = entry.indexOf("=");
		if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
	}
	envCache = { at: Date.now(), env };
	return env;
}

/** Startup files an interactive login shell reads, in order, so the last match is the one that sticks. */
const STARTUP_FILES = SHELL.endsWith("/bash")
	? ["/etc/profile", join(HOME, ".bash_profile"), join(HOME, ".bash_login"), join(HOME, ".profile"), join(HOME, ".bashrc")]
	: [
		"/etc/zshenv", join(HOME, ".zshenv"), "/etc/zprofile", join(HOME, ".zprofile"),
		"/etc/zshrc", join(HOME, ".zshrc"), "/etc/zlogin", join(HOME, ".zlogin"),
	];

async function readStartupFiles(): Promise<{ label: string; lines: string[] }[]> {
	const files = await Promise.all(STARTUP_FILES.map(async (path) => {
		const text = await readFile(path, "utf8").catch(() => null);
		return text === null ? null : { label: tilde(path), lines: text.split("\n") };
	}));
	return files.filter((f) => f !== null);
}

function lastMatch(files: { label: string; lines: string[] }[], test: (line: string) => boolean): string | null {
	let found: string | null = null;
	for (const file of files) {
		file.lines.forEach((line, i) => {
			if (!line.trimStart().startsWith("#") && test(line)) found = `${file.label}:${i + 1}`;
		});
	}
	return found;
}

function assignmentSource(files: { label: string; lines: string[] }[], name: string): string | null {
	const escaped = name.replace(/[^\w]/g, "\\$&");
	const exported = new RegExp(`^\\s*(export|typeset\\s+-x|declare\\s+-x)\\s+${escaped}=`);
	// A bare `NAME=value` only sets the shell's variable when nothing follows it;
	// `NAME=value cmd` scopes it to that one command.
	const bare = new RegExp(`^\\s*${escaped}=("[^"]*"|'[^']*'|\\S*)\\s*(#.*)?$`);
	const direct = lastMatch(files, (line) => exported.test(line) || bare.test(line));
	if (direct) return direct;
	if (name.startsWith("HOMEBREW_") || name === "INFOPATH" || name === "MANPATH") {
		return lastMatch(files, (line) => line.includes("brew shellenv"));
	}
	return null;
}

async function pathSource(files: { label: string; lines: string[] }[], dir: string): Promise<string | null> {
	const spellings = [dir];
	if (dir.startsWith(`${HOME}/`)) spellings.push(`$HOME${dir.slice(HOME.length)}`, `\${HOME}${dir.slice(HOME.length)}`, `~${dir.slice(HOME.length)}`);
	// A whole PATH element on a line that touches PATH, so `/bin` does not match `/opt/homebrew/bin/tmux`.
	const element = new RegExp(`(^|[:="'\\s])(${spellings.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=$|[:"'\\s])`);
	const direct = lastMatch(files, (line) => /PATH/.test(line) && element.test(line));
	if (direct) return direct;
	if (dir.startsWith("/opt/homebrew/")) {
		const brew = lastMatch(files, (line) => line.includes("brew shellenv"));
		if (brew) return brew;
	}
	// macOS path_helper builds the base PATH from these.
	for (const file of ["/etc/paths", ...(await readdir("/etc/paths.d").catch(() => [])).map((f) => join("/etc/paths.d", f))]) {
		const text = await readFile(file, "utf8").catch(() => "");
		if (text.split("\n").some((line) => line.trim() === dir)) return file;
	}
	return null;
}

export async function globalEnv(): Promise<GlobalEnv> {
	const [env, files] = await Promise.all([loginEnv(), readStartupFiles()]);
	const vars = [...env]
		.filter(([name]) => !Object.hasOwn(SHELL_NOISE, name))
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, value]): EnvVar => {
			const secret = isSecret(name);
			return { name, value: secret ? null : value, secret, source: assignmentSource(files, name) };
		});

	const seenDirs = new Set<string>();
	const owner = new Map<string, string>();
	const path: PathEntry[] = [];
	for (const dir of (env.get("PATH") ?? "").split(":").filter(Boolean)) {
		const duplicate = seenDirs.has(dir);
		seenDirs.add(dir);
		const names = await readdir(dir).catch(() => null);
		const shadowed: string[] = [];
		if (!duplicate) {
			for (const name of names ?? []) {
				if (owner.has(name)) shadowed.push(name);
				else owner.set(name, dir);
			}
		}
		path.push({ dir, exists: names !== null, duplicate, source: await pathSource(files, dir), shadowed: shadowed.sort() });
	}
	return { shell: SHELL, vars, path };
}

export async function revealGlobal(name: string): Promise<string | null> {
	return (await loginEnv()).get(name) ?? null;
}

// ---------------------------------------------------------------- runtimes

const RUNTIMES: { name: string; args: string[] }[] = [
	{ name: "python3", args: ["--version"] },
	{ name: "python", args: ["--version"] },
	{ name: "node", args: ["--version"] },
	{ name: "npm", args: ["--version"] },
	{ name: "pnpm", args: ["--version"] },
	{ name: "yarn", args: ["--version"] },
	{ name: "bun", args: ["--version"] },
	{ name: "deno", args: ["--version"] },
	{ name: "go", args: ["version"] },
	{ name: "rustc", args: ["--version"] },
	{ name: "cargo", args: ["--version"] },
	{ name: "java", args: ["-version"] },
	{ name: "ruby", args: ["--version"] },
	{ name: "swift", args: ["--version"] },
	{ name: "uv", args: ["--version"] },
	{ name: "pipx", args: ["--version"] },
	{ name: "pyenv", args: ["--version"] },
	{ name: "docker", args: ["--version"] },
	{ name: "git", args: ["--version"] },
	{ name: "brew", args: ["--version"] },
];

/** Who installed a binary, judged by where its resolved path lives. */
function managerOf(path: string, real: string): string {
	const sources: [string, string][] = [
		["/.pyenv/", "pyenv"], ["/.nvm/", "nvm"], ["/.volta/", "Volta"], ["/.asdf/", "asdf"],
		["/.local/share/mise/", "mise"], ["/.rustup/", "rustup"], ["/.cargo/", "rustup"],
		["/.bun/", "bun installer"], ["/.local/share/uv/", "uv"], ["/.local/pipx/", "pipx"],
		["/.lmstudio/", "LM Studio"], ["/Applications/Docker.app/", "Docker Desktop"],
		["/Applications/Xcode.app/", "Xcode"], ["/Library/Developer/CommandLineTools/", "Command Line Tools"],
		["/Library/Java/JavaVirtualMachines/", "JDK"],
	];
	for (const [fragment, manager] of sources) if (real.includes(fragment) || path.includes(fragment)) return manager;
	if (real.startsWith("/opt/homebrew/") || real.startsWith("/usr/local/Cellar/")) return "Homebrew";
	if (real.startsWith("/usr/bin/") || real.startsWith("/bin/") || real.startsWith("/System/")) return "macOS";
	if (path.startsWith(join(HOME, ".local/bin"))) return "~/.local/bin";
	return tilde(dirname(real));
}

async function executable(path: string): Promise<boolean> {
	const info = await stat(path).catch(() => null);
	if (!info?.isFile()) return false;
	return access(path, constants.X_OK).then(() => true, () => false);
}

let runtimeCache: { at: number; rows: Runtime[] } | undefined;
export async function runtimes(refresh = false): Promise<Runtime[]> {
	if (!refresh && runtimeCache && Date.now() - runtimeCache.at < 60_000) return runtimeCache.rows;
	const env = Object.fromEntries(await loginEnv());
	const dirs = [...new Set((env.PATH ?? "").split(":").filter(Boolean))];
	const rows = await Promise.all(RUNTIMES.map(async ({ name, args }): Promise<Runtime> => {
		const copies: string[] = [];
		for (const dir of dirs) {
			if (await executable(join(dir, name))) copies.push(join(dir, name));
		}
		const path = copies[0] ?? null;
		if (!path) return { name, path: null, real: null, version: null, manager: null, others: [] };
		const real = await realpath(path).catch(() => path);
		// The /usr/bin/java stub opens an install dialog when no JDK is present.
		const stub = name === "java" && path === "/usr/bin/java" && !(await run(["/usr/libexec/java_home"], env)).ok;
		const result = stub ? { ok: false, out: "no JDK installed" } : await run([path, ...args], env);
		return {
			name,
			path,
			real: real === path ? null : real,
			version: result.out.split("\n")[0]?.trim() || null,
			manager: managerOf(path, real),
			others: copies.slice(1),
		};
	}));
	runtimeCache = { at: Date.now(), rows };
	return rows;
}

// ---------------------------------------------------------------- packages

async function brewPackages(env: Record<string, string>): Promise<PackageGroup[]> {
	const result = await run(["brew", "info", "--json=v2", "--installed"], env, 30_000);
	if (!result.ok) return [{ manager: "Homebrew", packages: [], error: result.out }];
	const data = asRecord(JSON.parse(result.out)) ?? {};
	const formulae = (Array.isArray(data.formulae) ? data.formulae : []).map((f): Package => {
		const formula = asRecord(f) ?? {};
		const installed = asRecord(Array.isArray(formula.installed) ? formula.installed[0] : undefined) ?? {};
		return {
			name: String(formula.name),
			version: String(installed.version ?? ""),
			outdated: formula.outdated === true,
			dependency: installed.installed_on_request === false,
		};
	});
	const casks = (Array.isArray(data.casks) ? data.casks : []).map((c): Package => {
		const cask = asRecord(c) ?? {};
		return { name: String(cask.token), version: String(cask.installed ?? ""), outdated: cask.outdated === true };
	});
	return [
		{ manager: "Homebrew formulae", packages: formulae },
		{ manager: "Homebrew casks", packages: casks },
	];
}

async function jsonGroup(manager: string, argv: string[], env: Record<string, string>, parse: (data: Record<string, unknown>) => Package[]): Promise<PackageGroup> {
	const result = await run(argv, env, 20_000);
	if (!result.ok) return { manager, packages: [], error: result.out.split("\n")[0] };
	try {
		return { manager, packages: parse(asRecord(JSON.parse(result.out)) ?? {}) };
	} catch (e) {
		return { manager, packages: [], error: String(e) };
	}
}

async function lineGroup(manager: string, argv: string[], env: Record<string, string>, parse: (line: string) => Package | null): Promise<PackageGroup> {
	const result = await run(argv, env, 20_000);
	if (!result.ok) return { manager, packages: [], error: result.out.split("\n")[0] };
	return { manager, packages: result.out.split("\n").map(parse).filter((p) => p !== null) };
}

let packageCache: { at: number; groups: PackageGroup[] } | undefined;
export async function packages(refresh = false): Promise<PackageGroup[]> {
	if (!refresh && packageCache && Date.now() - packageCache.at < 5 * 60_000) return packageCache.groups;
	const env = Object.fromEntries(await loginEnv());
	const groups = await Promise.all([
		brewPackages(env),
		jsonGroup("npm global", ["npm", "ls", "-g", "--depth=0", "--json"], env, (data) =>
			Object.entries(asRecord(data.dependencies) ?? {}).map(([name, info]) => ({ name, version: String(asRecord(info)?.version ?? "") }))),
		jsonGroup("pipx", ["pipx", "list", "--json"], env, (data) =>
			Object.entries(asRecord(data.venvs) ?? {}).map(([name, info]) => ({
				name,
				version: String(asRecord(asRecord(asRecord(info)?.metadata)?.main_package)?.package_version ?? ""),
			}))),
		lineGroup("uv tools", ["uv", "tool", "list"], env, (line) => {
			const match = line.match(/^(\S+) v(\S+)/);
			return match ? { name: match[1]!, version: match[2]! } : null;
		}),
		lineGroup("pyenv Pythons", ["pyenv", "versions", "--bare"], env, (line) => line.trim() ? { name: "python", version: line.trim() } : null),
		lineGroup("Rust toolchains", ["rustup", "toolchain", "list"], env, (line) => {
			const match = line.match(/^(\S+)(.*)$/);
			return match ? { name: match[1]!, version: match[2]!.trim().replace(/^\(|\)$/g, "") } : null;
		}),
	]);
	packageCache = { at: Date.now(), groups: groups.flat() };
	return packageCache.groups;
}

// ---------------------------------------------------------------- projects

function parseEnvFile(text: string): Map<string, string> {
	const vars = new Map<string, string>();
	for (const raw of text.split("\n")) {
		const match = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!match) continue;
		let value = match[2]!.trim();
		const quote = value[0];
		if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length > 1) value = value.slice(1, -1);
		else value = value.replace(/\s+#.*$/, "");
		vars.set(match[1]!, value);
	}
	return vars;
}

function versionOf(text: string | null): string | null {
	return text?.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? null;
}

/** Python and other ecosystems write ranges Bun.semver almost understands. */
function toSemverRange(want: string): string {
	return want
		.replace(/,/g, " ")
		.replace(/~=\s*/g, "^")
		.replace(/==\s*([\d.]+)\.\*/g, "$1.x")
		.replace(/==\s*/g, "")
		.replace(/^v/, "");
}

function satisfies(have: string | null, want: string): boolean | null {
	if (!have || !/\d/.test(want)) return null;
	const bare = want.trim().replace(/^v/, "");
	if (/^\d+(\.\d+){0,2}$/.test(bare)) return have === bare || have.startsWith(`${bare}.`);
	try {
		// Bun.semver wants three components; `3.14` from a venv means 3.14.0.
		const full = [...have.split("."), "0", "0"].slice(0, 3).join(".");
		return Bun.semver.satisfies(full, toSemverRange(bare));
	} catch {
		return null;
	}
}

export async function projectEnvs(gitDir: string): Promise<ProjectEnv[]> {
	const [entries, tools] = await Promise.all([
		readdir(gitDir, { withFileTypes: true }).catch(() => []),
		runtimes(),
	]);
	const globalVersion = (name: string) => versionOf(tools.find((t) => t.name === name)?.version ?? null);
	const rows = await Promise.all(entries.filter((e) => e.isDirectory()).map(async (entry): Promise<ProjectEnv> => {
		const root = join(gitDir, entry.name);
		const read = (file: string) => readFile(join(root, file), "utf8").catch(() => null);

		let venv: ProjectEnv["venv"] = null;
		for (const dir of [".venv", "venv"]) {
			const cfg = await read(join(dir, "pyvenv.cfg"));
			if (cfg === null) continue;
			const version = cfg.match(/^version(?:_info)?\s*=\s*(\d+\.\d+(?:\.\d+)?)/m)?.[1] ?? null;
			venv = { dir, python: version };
			break;
		}

		const files = (await readdir(root).catch(() => [])).filter((f) => ENV_FILE.test(f)).sort();
		const envFiles = await Promise.all(files.map(async (file) => ({
			file,
			keys: [...parseEnvFile((await read(file)) ?? "").keys()].map((name) => ({ name, secret: isSecret(name) })),
		})));

		const python = venv?.python ?? globalVersion("python3");
		const have: Record<string, string | null> = {
			node: globalVersion("node"),
			python,
			go: globalVersion("go"),
			rust: globalVersion("rustc"),
			ruby: globalVersion("ruby"),
			java: globalVersion("java"),
		};
		const pins: Pin[] = [];
		const pin = (tool: string, file: string, want: string) => {
			pins.push({ tool, file, want, have: have[tool] ?? null, ok: satisfies(have[tool] ?? null, want) });
		};

		for (const file of [".nvmrc", ".node-version"]) {
			const text = (await read(file))?.trim();
			if (text) pin("node", file, text);
		}
		const pyVersion = (await read(".python-version"))?.trim().split("\n")[0];
		if (pyVersion) pin("python", ".python-version", pyVersion);
		for (const line of ((await read(".tool-versions")) ?? "").split("\n")) {
			const [tool, want] = line.trim().split(/\s+/);
			if (tool && want && !tool.startsWith("#")) pin(tool === "nodejs" ? "node" : tool === "golang" ? "go" : tool, ".tool-versions", want);
		}
		const pkg = await read("package.json");
		if (pkg) {
			try {
				const engine = asRecord(asRecord(JSON.parse(pkg))?.engines)?.node;
				if (typeof engine === "string") pin("node", "package.json engines", engine);
			} catch {
				// A malformed package.json just has no pin to report.
			}
		}
		const pyproject = await read("pyproject.toml");
		if (pyproject) {
			try {
				const requires = asRecord(asRecord(Bun.TOML.parse(pyproject))?.project)?.["requires-python"];
				if (typeof requires === "string") pin("python", "pyproject requires-python", requires);
			} catch {
				// Unparseable TOML has no pin to report.
			}
		}
		const goMod = (await read("go.mod"))?.match(/^go\s+(\S+)/m)?.[1];
		if (goMod) pin("go", "go.mod", `>=${goMod}`);
		const toolchain = (await read("rust-toolchain.toml"))?.match(/channel\s*=\s*"([^"]+)"/)?.[1] ?? (await read("rust-toolchain"))?.trim();
		if (toolchain) pin("rust", "rust-toolchain", toolchain);

		return { name: entry.name, venv, envFiles, pins };
	}));
	return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/** One value from a project's env file, only for names the scan itself lists. */
export async function revealProject(gitDir: string, project: string, file: string, key: string): Promise<string | null> {
	const projects = (await readdir(gitDir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
	if (!projects.includes(project) || !ENV_FILE.test(file)) return null;
	const text = await readFile(join(gitDir, project, file), "utf8").catch(() => null);
	return text === null ? null : (parseEnvFile(text).get(key) ?? null);
}
