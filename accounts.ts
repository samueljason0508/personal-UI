// Every Claude, Codex and Gemini login on this machine: the CLI profiles
// defined in ~/.zshrc (one config dir each), and the accounts omp holds.
// Read-only. Tokens are never returned; only who the account is, whether
// its login still works, and how much of its rate limit is used.
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";

const HOME = process.env.OMP_PANEL_HOME ?? homedir();
const OMP_DB = join(HOME, ".omp/agent/agent.db");

export type Provider = "claude" | "codex" | "gemini";

export interface UsageWindow {
	label: string;
	/** 0 to 1. */
	used: number;
	resetsAt: number | null;
	/** When this reading was taken. */
	at: number;
}

export interface Login {
	/** Where this login lives: a CLI profile or omp. */
	where: "cli" | "omp";
	/** Shell command that uses it (`codex2`), or "omp". */
	command: string;
	dir: string | null;
	/** ok, or why it no longer works. */
	status: "ok" | "signed-out" | "broken";
	problem: string | null;
	lastRefresh: number | null;
}

export interface Account {
	provider: Provider;
	/** Email, or a placeholder when the profile is not signed in. */
	email: string | null;
	name: string | null;
	plan: string | null;
	logins: Login[];
	usage: UsageWindow[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
	const text = await readFile(path, "utf8").catch(() => null);
	if (!text) return null;
	try {
		return asRecord(JSON.parse(text)) ?? null;
	} catch {
		return null;
	}
}

/** The claims part of a JWT; its signature is irrelevant for reading who it names. */
function jwtClaims(token: unknown): Record<string, unknown> {
	if (typeof token !== "string") return {};
	const part = token.split(".")[1];
	if (!part) return {};
	try {
		return asRecord(JSON.parse(Buffer.from(part, "base64url").toString("utf8"))) ?? {};
	} catch {
		return {};
	}
}

// -------------------------------------------------------- shell profiles

interface Profile {
	provider: Provider;
	command: string;
	dir: string;
}

/**
 * Profiles are the shell functions in ~/.zshrc that point an app at its own
 * config dir (`codex2() { CODEX_HOME="$HOME/.codex2" ... }`), plus each app's
 * default dir and any `claude-profile <name>` dirs that exist.
 */
async function shellProfiles(): Promise<Profile[]> {
	const rc = (await readFile(join(HOME, ".zshrc"), "utf8").catch(() => "")) ?? "";
	const profiles: Profile[] = [
		{ provider: "claude", command: "claude", dir: join(HOME, ".claude") },
		{ provider: "codex", command: "codex", dir: join(HOME, ".codex") },
		{ provider: "gemini", command: "gemini", dir: join(HOME, ".gemini") },
	];
	const vars: Record<string, Provider> = { CLAUDE_CONFIG_DIR: "claude", CODEX_HOME: "codex", GEMINI_CLI_HOME: "gemini" };
	const fn = /^([A-Za-z_][\w-]*)\s*\(\)\s*\{([\s\S]*?)^\}/gm;
	for (const [, command, body] of rc.matchAll(fn)) {
		for (const [variable, provider] of Object.entries(vars)) {
			const dir = body!.match(new RegExp(`${variable}="\\$HOME/([^"$]+)"`))?.[1];
			if (dir) profiles.push({ provider, command: command!, dir: join(HOME, dir) });
		}
	}
	for (const entry of await readdir(HOME).catch(() => [])) {
		if (entry.startsWith(".claude-")) {
			profiles.push({ provider: "claude", command: `claude-profile ${entry.slice(8)}`, dir: join(HOME, entry) });
		}
	}
	const existing = await Promise.all(profiles.map((p) => stat(p.dir).then(() => true, () => false)));
	return profiles.filter((_, i) => existing[i]);
}

/** Claude Code keeps OAuth tokens in the Keychain, one item per config dir. */
async function keychainServices(): Promise<Set<string>> {
	const proc = Bun.spawn(["security", "dump-keychain"], { stdout: "pipe", stderr: "ignore", timeout: 10_000 });
	const out = await new Response(proc.stdout).text();
	return new Set([...out.matchAll(/"svce"<blob>="([^"]*)"/g)].map((m) => m[1]!));
}

function claudeService(dir: string): string {
	if (dir === join(HOME, ".claude")) return "Claude Code-credentials";
	return `Claude Code-credentials-${new Bun.CryptoHasher("sha256").update(dir).digest("hex").slice(0, 8)}`;
}

async function claudeProfile(p: Profile, services: Set<string>): Promise<Account> {
	const cfg = await readJson(p.dir === join(HOME, ".claude") ? join(HOME, ".claude.json") : join(p.dir, ".claude.json"));
	const oauth = asRecord(cfg?.oauthAccount);
	const signedIn = services.has(claudeService(p.dir));
	const plan = typeof oauth?.organizationType === "string" ? oauth.organizationType.replace(/^claude_/, "") : null;
	return {
		provider: "claude",
		email: typeof oauth?.emailAddress === "string" ? oauth.emailAddress : null,
		name: typeof oauth?.displayName === "string" ? oauth.displayName : null,
		plan,
		logins: [{
			where: "cli",
			command: p.command,
			dir: p.dir,
			status: signedIn && oauth ? "ok" : "signed-out",
			problem: signedIn && oauth ? null : "no saved login",
			lastRefresh: null,
		}],
		usage: [],
	};
}

/** Codex writes its rate limit reading into every session log; the newest one wins. */
async function codexUsage(dir: string): Promise<UsageWindow[]> {
	const sessions = join(dir, "sessions");
	const files: { path: string; mtime: number }[] = [];
	const walk = async (path: string, depth: number) => {
		for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
			const full = join(path, entry.name);
			if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
			else if (entry.name.endsWith(".jsonl")) files.push({ path: full, mtime: (await stat(full)).mtimeMs });
		}
	};
	await walk(sessions, 0);
	files.sort((a, b) => b.mtime - a.mtime);
	for (const file of files.slice(0, 5)) {
		const lines = ((await readFile(file.path, "utf8").catch(() => "")) ?? "").split("\n").reverse();
		for (const line of lines) {
			if (!line.includes('"rate_limits"')) continue;
			try {
				const payload = asRecord(asRecord(JSON.parse(line))?.payload);
				const limits = asRecord(payload?.rate_limits);
				if (!limits) continue;
				return (["primary", "secondary"] as const).flatMap((key) => {
					const w = asRecord(limits[key]);
					if (!w || typeof w.used_percent !== "number") return [];
					const minutes = Number(w.window_minutes);
					return [{
						label: minutes >= 1440 ? `${Math.round(minutes / 1440)} days` : `${Math.round(minutes / 60)} hours`,
						used: w.used_percent / 100,
						resetsAt: typeof w.resets_at === "number" ? w.resets_at * 1000 : null,
						at: file.mtime,
					}];
				});
			} catch {
				// A partial last line while Codex is writing; try the previous one.
			}
		}
	}
	return [];
}

async function codexProfile(p: Profile): Promise<Account> {
	const auth = await readJson(join(p.dir, "auth.json"));
	const tokens = asRecord(auth?.tokens);
	const claims = jwtClaims(tokens?.id_token);
	const openai = asRecord(claims["https://api.openai.com/auth"]);
	const apiKey = typeof auth?.OPENAI_API_KEY === "string";
	const signedIn = Boolean(tokens?.refresh_token) || apiKey;
	const lastRefresh = typeof auth?.last_refresh === "string" ? Date.parse(auth.last_refresh) : null;
	return {
		provider: "codex",
		email: typeof claims.email === "string" ? claims.email : apiKey ? "API key" : null,
		name: typeof claims.name === "string" ? claims.name : null,
		plan: typeof openai?.chatgpt_plan_type === "string" ? openai.chatgpt_plan_type : null,
		logins: [{
			where: "cli",
			command: p.command,
			dir: p.dir,
			status: signedIn ? "ok" : "signed-out",
			problem: signedIn ? null : "no saved login",
			lastRefresh,
		}],
		usage: signedIn ? await codexUsage(p.dir) : [],
	};
}

/** Gemini profiles here are API keys kept in the Keychain (see ~/.zshrc). */
async function geminiProfile(p: Profile, services: Set<string>): Promise<Account> {
	const suffix = p.command === "gemini" ? "" : `-${p.command.replace(/^gemini/, "")}`;
	const service = `omp-gemini-api-key${suffix}`;
	const accounts = await readJson(join(p.dir, p.command === "gemini" ? "" : ".gemini", "google_accounts.json"));
	const google = typeof accounts?.active === "string" ? accounts.active : null;
	const hasKey = services.has(service);
	return {
		provider: "gemini",
		email: google ?? (hasKey ? `API key (${service})` : null),
		name: null,
		plan: hasKey ? "API key" : null,
		logins: [{
			where: "cli",
			command: p.command,
			dir: p.dir,
			status: hasKey || google ? "ok" : "signed-out",
			problem: hasKey || google ? null : `no Keychain item ${service}`,
			lastRefresh: null,
		}],
		usage: [],
	};
}

// ------------------------------------------------------------------- omp

interface OmpLogin {
	provider: Provider;
	email: string | null;
	plan: string | null;
	login: Login;
	usage: UsageWindow[];
}

function ompProvider(provider: string): Provider | null {
	if (provider === "anthropic") return "claude";
	if (provider === "openai-codex") return "codex";
	if (provider === "google" || provider === "gemini") return "gemini";
	return null;
}

/** omp's own account store and its latest usage reading per account and window. */
function ompLogins(): OmpLogin[] {
	let db: Database;
	try {
		db = new Database(OMP_DB, { readonly: true });
	} catch {
		return [];
	}
	try {
		const creds = db.query<{ provider: string; identity_key: string | null; disabled_cause: string | null; updated_at: number; email: string | null; account: string | null; org: string | null }, []>(
			`SELECT provider, identity_key, disabled_cause, updated_at,
				json_extract(data, '$.email') AS email,
				json_extract(data, '$.accountId') AS account,
				json_extract(data, '$.orgName') AS org
			 FROM auth_credentials WHERE credential_type = 'oauth'`,
		).all();
		const usage = db.query<{ provider: string; email: string | null; label: string; used_fraction: number | null; resets_at: number | null; recorded_at: number }, []>(
			`SELECT u.provider, u.email, u.label, u.used_fraction, u.resets_at, u.recorded_at
			 FROM usage_history u
			 JOIN (SELECT provider, email, limit_id, MAX(recorded_at) AS latest FROM usage_history GROUP BY provider, email, limit_id) m
			   ON u.provider = m.provider AND u.email IS m.email AND u.limit_id = m.limit_id AND u.recorded_at = m.latest`,
		).all();
		return creds.flatMap((c): OmpLogin[] => {
			const provider = ompProvider(c.provider);
			if (!provider) return [];
			const email = c.email ?? c.identity_key?.match(/email:([^|]+)/)?.[1] ?? null;
			// omp records the reason a refresh failed; that login needs signing in again.
			const problem = c.disabled_cause?.match(/"(?:error_description|message)":\s*"([^"]+)"/)?.[1]
				?? c.disabled_cause?.split("\n")[0]?.slice(0, 160) ?? null;
			return [{
				provider,
				email,
				plan: null,
				login: {
					where: "omp",
					command: "omp",
					dir: null,
					status: c.disabled_cause ? "broken" : "ok",
					problem,
					lastRefresh: c.updated_at * 1000,
				},
				usage: usage
					.filter((u) => u.provider === c.provider && u.email === email && u.used_fraction !== null)
					.map((u) => ({ label: u.label, used: u.used_fraction!, resetsAt: u.resets_at, at: u.recorded_at })),
			}];
		});
	} catch {
		return [];
	} finally {
		db.close();
	}
}

// ------------------------------------------------------------------ merge

/** One card per provider and email; logins from the CLI and omp attach to it. */
export async function listAccounts(): Promise<Account[]> {
	const [profiles, services] = await Promise.all([shellProfiles(), keychainServices()]);
	const fromCli = await Promise.all(profiles.map((p) =>
		p.provider === "claude" ? claudeProfile(p, services) : p.provider === "codex" ? codexProfile(p) : geminiProfile(p, services)));

	const merged = new Map<string, Account>();
	const keyOf = (provider: Provider, email: string | null, fallback: string) => `${provider}:${email?.toLowerCase() ?? fallback}`;
	for (const account of fromCli) {
		const key = keyOf(account.provider, account.email, account.logins[0]!.command);
		const existing = merged.get(key);
		if (existing) {
			existing.logins.push(...account.logins);
			if (!existing.usage.length) existing.usage = account.usage;
		} else {
			merged.set(key, account);
		}
	}
	for (const omp of ompLogins()) {
		const key = keyOf(omp.provider, omp.email, `omp-${merged.size}`);
		const existing = merged.get(key);
		if (existing) {
			existing.logins.push(omp.login);
			// omp polls usage on its own schedule; prefer whichever reading is newer.
			const newest = (w: UsageWindow[]) => Math.max(0, ...w.map((u) => u.at));
			if (newest(omp.usage) > newest(existing.usage)) existing.usage = omp.usage;
		} else {
			merged.set(key, { provider: omp.provider, email: omp.email, name: null, plan: omp.plan, logins: [omp.login], usage: omp.usage });
		}
	}
	const order: Record<Provider, number> = { claude: 0, codex: 1, gemini: 2 };
	return [...merged.values()].sort((a, b) =>
		order[a.provider] - order[b.provider] || (a.email ?? "~").localeCompare(b.email ?? "~"));
}
