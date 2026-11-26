// MCP servers across every app on this machine that reads one: which apps
// have each server, whether it actually starts, and switches that edit each
// app's own config file in that app's own format.
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { loginEnv } from "./env.ts";

/** Overridable so tests never touch the real config files. */
const HOME = process.env.OMP_PANEL_HOME ?? homedir();

export type McpClient = "omp" | "claude" | "codex" | "gemini" | "cursor" | "opencode";
export type ClientState = "on" | "off" | "absent";

export interface McpDef {
	kind: "command" | "url";
	command: string;
	args: string[];
	/** Values stay server side; the listing only carries names. */
	env: Record<string, string>;
	url: string;
	headers: Record<string, string>;
}

export interface McpTest {
	at: number;
	ok: boolean;
	server: string | null;
	tools: { name: string; description: string }[];
	error: string | null;
}

export interface McpServer {
	name: string;
	kind: McpDef["kind"];
	/** Command line or URL, for display. */
	target: string;
	envKeys: string[];
	clients: Record<McpClient, ClientState>;
	/** Apps whose own definition runs something different from `target`. */
	differs: McpClient[];
	/** Found without running anything, such as a command that does not exist. */
	problem: string | null;
	test: McpTest | null;
}

export interface McpApp {
	id: McpClient;
	label: string;
	path: string;
	/** The app's config file exists, so adding a server there is meaningful. */
	installed: boolean;
}

interface ClientSpec {
	id: McpClient;
	label: string;
	path: string;
}

const CLIENTS: ClientSpec[] = [
	{ id: "omp", label: "omp", path: join(HOME, ".omp/agent/mcp.json") },
	{ id: "claude", label: "Claude Code", path: join(HOME, ".claude.json") },
	{ id: "codex", label: "Codex", path: join(HOME, ".codex/config.toml") },
	{ id: "gemini", label: "Gemini CLI", path: join(HOME, ".gemini/settings.json") },
	{ id: "cursor", label: "Cursor", path: join(HOME, ".cursor/mcp.json") },
	{ id: "opencode", label: "OpenCode", path: join(HOME, ".config/opencode/opencode.json") },
];
const OMP = CLIENTS[0]!;
export const MCP_CLIENTS: McpClient[] = CLIENTS.map((c) => c.id);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function stringMap(value: unknown): Record<string, string> {
	return Object.fromEntries(Object.entries(asRecord(value) ?? {}).map(([k, v]) => [k, String(v)]));
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.map(String) : [];
}

// ----------------------------------------------------------------- reading

interface Entry {
	def: McpDef;
	enabled: boolean;
}

/** Each app spells the same server differently; this reads any of them. */
function readEntry(client: McpClient, raw: unknown): Entry {
	const e = asRecord(raw) ?? {};
	const url = typeof e.url === "string" ? e.url : typeof e.httpUrl === "string" ? e.httpUrl : "";
	let command = typeof e.command === "string" ? e.command : "";
	let args = strings(e.args);
	if (client === "opencode" && Array.isArray(e.command)) {
		[command = "", ...args] = strings(e.command);
	}
	return {
		def: {
			kind: url ? "url" : "command",
			command,
			args,
			env: stringMap(client === "opencode" ? e.environment : e.env),
			url,
			headers: stringMap(client === "codex" ? e.http_headers : e.headers),
		},
		enabled: e.enabled !== false && e.disabled !== true,
	};
}

async function readText(path: string): Promise<string | null> {
	return readFile(path, "utf8").catch(() => null);
}

function serverMap(client: McpClient, text: string | null): Record<string, unknown> {
	if (!text?.trim()) return {};
	try {
		const cfg = asRecord(client === "codex" ? Bun.TOML.parse(text) : JSON.parse(text)) ?? {};
		return asRecord(cfg[client === "codex" ? "mcp_servers" : client === "opencode" ? "mcp" : "mcpServers"]) ?? {};
	} catch {
		return {};
	}
}

async function readDenylist(): Promise<string[]> {
	const text = await readText(OMP.path);
	if (!text) return [];
	try {
		return strings(asRecord(JSON.parse(text))?.disabledServers);
	} catch {
		return [];
	}
}

function targetOf(def: McpDef): string {
	return def.kind === "url" ? def.url : [def.command, ...def.args].join(" ");
}

async function staticProblem(def: McpDef, path: string): Promise<string | null> {
	if (def.kind === "url") return /^https?:\/\//.test(def.url) ? null : "URL is not http(s)";
	if (!def.command) return "no command";
	if (!isAbsolute(def.command)) {
		if (def.command.includes("/")) return "relative command path; depends on the app's working directory";
		const dirs = (path || "").split(":");
		for (const dir of dirs) {
			if (await access(join(dir, def.command), constants.X_OK).then(() => true, () => false)) return null;
		}
		return `${def.command} is not on PATH`;
	}
	return (await access(def.command, constants.X_OK).then(() => true, () => false)) ? null : "command does not exist";
}

const tests = new Map<string, McpTest>();

export async function listMcp(): Promise<{ apps: McpApp[]; servers: McpServer[] }> {
	const [texts, denied, env] = await Promise.all([
		Promise.all(CLIENTS.map((c) => readText(c.path))),
		readDenylist(),
		loginEnv(),
	]);
	const byName = new Map<string, { def: McpDef; entries: Map<McpClient, Entry> }>();
	CLIENTS.forEach((client, i) => {
		for (const [name, raw] of Object.entries(serverMap(client.id, texts[i]!))) {
			const entry = readEntry(client.id, raw);
			const row = byName.get(name) ?? { def: entry.def, entries: new Map() };
			row.entries.set(client.id, entry);
			byName.set(name, row);
		}
	});

	const servers = await Promise.all([...byName].map(async ([name, row]): Promise<McpServer> => {
		const clients = {} as Record<McpClient, ClientState>;
		for (const c of CLIENTS) {
			const entry = row.entries.get(c.id);
			clients[c.id] = entry ? (entry.enabled ? "on" : "off") : "absent";
		}
		// omp reads every other app's config too, so it has every server; its switch is the denylist.
		clients.omp = denied.includes(name) ? "off" : "on";
		const target = targetOf(row.def);
		return {
			name,
			kind: row.def.kind,
			target,
			envKeys: Object.keys(row.def.env).sort(),
			clients,
			differs: [...row.entries].filter(([, e]) => targetOf(e.def) !== target).map(([c]) => c),
			problem: await staticProblem(row.def, env.get("PATH") ?? ""),
			test: tests.get(name) ?? null,
		};
	}));
	return {
		apps: CLIENTS.map((c, i) => ({ id: c.id, label: c.label, path: c.path, installed: texts[i] !== null })),
		servers: servers.sort((a, b) => a.name.localeCompare(b.name)),
	};
}

/** The first definition found, which is what Test runs and what gets copied into another app. */
async function findDef(name: string): Promise<McpDef | null> {
	for (const client of CLIENTS) {
		const raw = serverMap(client.id, await readText(client.path))[name];
		if (raw !== undefined) return readEntry(client.id, raw).def;
	}
	return null;
}

// ----------------------------------------------------------------- writing

/** Rename over the original so a reader never sees half a file. */
async function atomicWrite(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.personalui-${process.pid}.tmp`;
	await writeFile(tmp, text, "utf8");
	await rename(tmp, path);
}

/** Rewrite a JSON config keeping its indentation and every key the panel does not touch. */
async function editJson(path: string, edit: (cfg: Record<string, unknown>) => void): Promise<void> {
	const text = (await readText(path)) ?? "";
	const cfg = text.trim() ? (asRecord(JSON.parse(text)) ?? {}) : {};
	const indent = text.match(/^\{\n([ \t]+)"/)?.[1] ?? "  ";
	edit(cfg);
	await atomicWrite(path, `${JSON.stringify(cfg, null, indent)}\n`);
}

function jsonEntry(client: McpClient, def: McpDef): Record<string, unknown> {
	const env = Object.keys(def.env).length ? def.env : undefined;
	const headers = Object.keys(def.headers).length ? def.headers : undefined;
	if (client === "opencode") {
		return def.kind === "url"
			? { type: "remote", url: def.url, headers, enabled: true }
			: { type: "local", command: [def.command, ...def.args], environment: env, enabled: true };
	}
	if (client === "gemini") {
		return def.kind === "url" ? { httpUrl: def.url, headers } : { command: def.command, args: def.args, env };
	}
	return def.kind === "url"
		? { type: "http", url: def.url, headers }
		: { type: "stdio", command: def.command, args: def.args, env };
}

// Codex keeps comments and layout in config.toml, so it is edited line by line
// rather than parsed and re-serialized.

function tomlKey(name: string): string {
	return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function tomlString(value: string): string {
	return JSON.stringify(value);
}

/** Header lines of `[mcp_servers.<name>]` and its subtables such as `.env`. */
function codexSectionRange(lines: string[], name: string): [number, number] | null {
	const header = new RegExp(`^\\s*\\[mcp_servers\\.(?:${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|"${name.replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")}")(\\..+)?\\]\\s*$`);
	const start = lines.findIndex((l) => header.test(l));
	if (start === -1) return null;
	let end = start + 1;
	while (end < lines.length && (!/^\s*\[/.test(lines[end]!) || header.test(lines[end]!))) end++;
	return [start, end];
}

function codexBlock(name: string, def: McpDef): string[] {
	const lines = [`[mcp_servers.${tomlKey(name)}]`];
	if (def.kind === "url") lines.push(`url = ${tomlString(def.url)}`);
	else lines.push(`command = ${tomlString(def.command)}`, `args = [${def.args.map(tomlString).join(", ")}]`);
	const table = (title: string, map: Record<string, string>) => {
		if (!Object.keys(map).length) return;
		lines.push("", `[mcp_servers.${tomlKey(name)}.${title}]`);
		for (const [k, v] of Object.entries(map)) lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
	};
	table("env", def.env);
	table("http_headers", def.headers);
	return lines;
}

async function editCodex(edit: (lines: string[]) => string[]): Promise<void> {
	const path = CLIENTS.find((c) => c.id === "codex")!.path;
	const lines = ((await readText(path)) ?? "").split("\n");
	await atomicWrite(path, edit(lines).join("\n"));
}

/** The removed range includes the section's trailing blank lines, so spacing stays as it was. */
async function codexRemove(name: string): Promise<void> {
	await editCodex((lines) => {
		const range = codexSectionRange(lines, name);
		return range ? [...lines.slice(0, range[0]), ...lines.slice(range[1])] : lines;
	});
}

async function codexAdd(name: string, def: McpDef): Promise<void> {
	await editCodex((lines) => {
		while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
		return [...lines, "", ...codexBlock(name, def), ""];
	});
}

async function codexSetEnabled(name: string, enabled: boolean): Promise<void> {
	await editCodex((lines) => {
		const range = codexSectionRange(lines, name);
		if (!range) return lines;
		const [start] = range;
		// Only the main table, before any subtable header.
		let end = start + 1;
		while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
		const at = lines.slice(start + 1, end).findIndex((l) => /^\s*enabled\s*=/.test(l));
		const out = [...lines];
		if (enabled) {
			if (at !== -1) out.splice(start + 1 + at, 1);
		} else if (at !== -1) {
			out[start + 1 + at] = "enabled = false";
		} else {
			out.splice(start + 1, 0, "enabled = false");
		}
		return out;
	});
}

async function setDenied(name: string, denied: boolean): Promise<void> {
	await editJson(OMP.path, (cfg) => {
		const list = new Set(strings(cfg.disabledServers));
		if (denied) list.add(name);
		else list.delete(name);
		cfg.disabledServers = [...list].sort();
	});
}

function mapKey(client: McpClient): string {
	return client === "opencode" ? "mcp" : "mcpServers";
}

/** Turn one server on or off in one app, in the way that app supports. */
export async function setClient(name: string, client: McpClient, on: boolean): Promise<void> {
	if (client === "omp") return setDenied(name, !on);
	const spec = CLIENTS.find((c) => c.id === client)!;
	const present = serverMap(client, await readText(spec.path))[name] !== undefined;

	if (on && !present) {
		const def = await findDef(name);
		if (!def) throw new Error(`${name} is not defined anywhere`);
		if (client === "codex") return codexAdd(name, def);
		return editJson(spec.path, (cfg) => {
			const servers = asRecord(cfg[mapKey(client)]) ?? {};
			servers[name] = jsonEntry(client, def);
			cfg[mapKey(client)] = servers;
		});
	}
	if (!present) return;

	// Codex and OpenCode have a per-server switch, so off keeps the definition.
	if (client === "codex") return codexSetEnabled(name, on);
	if (client === "opencode") {
		return editJson(spec.path, (cfg) => {
			const entry = asRecord(asRecord(cfg.mcp)?.[name]);
			if (entry) entry.enabled = on;
		});
	}
	if (on) return;
	// Claude Code, Gemini CLI and Cursor have no per-server off switch: off removes
	// the entry, which is safe only while another app still holds the definition.
	const holders = await Promise.all(CLIENTS.filter((c) => c.id !== client).map(async (c) =>
		serverMap(c.id, await readText(c.path))[name] !== undefined));
	if (!holders.some(Boolean)) {
		throw new Error(`${spec.label} has the only copy of ${name}; use Delete to remove it everywhere`);
	}
	await editJson(spec.path, (cfg) => {
		delete asRecord(cfg[mapKey(client)])?.[name];
	});
}

/** Remove the server from every app, and from omp's denylist. */
export async function deleteServer(name: string): Promise<void> {
	for (const client of CLIENTS) {
		if (serverMap(client.id, await readText(client.path))[name] === undefined) continue;
		if (client.id === "codex") await codexRemove(name);
		else await editJson(client.path, (cfg) => { delete asRecord(cfg[mapKey(client.id)])?.[name]; });
	}
	if ((await readDenylist()).includes(name)) await setDenied(name, false);
	tests.delete(name);
}

/** Split a command line the way a shell would for plain words and quotes. */
export function splitCommand(line: string): string[] {
	const words: string[] = [];
	let word = "";
	let quote: string | null = null;
	let started = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (quote) {
			if (c === quote) quote = null;
			else if (c === "\\" && quote === '"' && i + 1 < line.length) word += line[++i];
			else word += c;
		} else if (c === '"' || c === "'") {
			quote = c;
			started = true;
		} else if (c === "\\" && i + 1 < line.length) {
			word += line[++i];
			started = true;
		} else if (/\s/.test(c)) {
			if (started) words.push(word);
			word = "";
			started = false;
		} else {
			word += c;
			started = true;
		}
	}
	if (quote) throw new Error("unterminated quote in command");
	if (started) words.push(word);
	return words;
}

export async function addServer(name: string, def: McpDef, clients: McpClient[]): Promise<void> {
	if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error("name may use letters, digits, dot, dash and underscore");
	if (await findDef(name)) throw new Error(`${name} already exists`);
	const targets = clients.filter((c) => c !== "omp");
	// omp has no config of its own to hold the definition when no other app is picked.
	const first = targets[0] ?? "omp";
	if (first === "omp") {
		await editJson(OMP.path, (cfg) => {
			const servers = asRecord(cfg.mcpServers) ?? {};
			servers[name] = jsonEntry("omp", def);
			cfg.mcpServers = servers;
		});
	} else if (first === "codex") {
		await codexAdd(name, def);
	} else {
		const spec = CLIENTS.find((c) => c.id === first)!;
		await editJson(spec.path, (cfg) => {
			const servers = asRecord(cfg[mapKey(first)]) ?? {};
			servers[name] = jsonEntry(first, def);
			cfg[mapKey(first)] = servers;
		});
	}
	for (const client of targets.slice(1)) await setClient(name, client, true);
}

// ----------------------------------------------------------------- testing

/**
 * Start the server the way an app would and ask it for its tools: the MCP
 * `initialize` handshake, then `tools/list`. Stdio servers get the login
 * shell's PATH so commands resolve as they would from a terminal.
 */
export async function testServer(name: string): Promise<McpTest> {
	const def = await findDef(name);
	if (!def) throw new Error(`${name} is not defined anywhere`);
	const result = await (def.kind === "url" ? testHttp(def) : testStdio(def)).catch((e): McpTest => ({
		at: Date.now(), ok: false, server: null, tools: [], error: e instanceof Error ? e.message : String(e),
	}));
	tests.set(name, result);
	return result;
}

const INITIALIZE = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "personalui", version: "1.0" } },
};

function toolsFrom(result: unknown): McpTest["tools"] {
	const tools = asRecord(result)?.tools;
	return (Array.isArray(tools) ? tools : []).map((t) => {
		const tool = asRecord(t) ?? {};
		return { name: String(tool.name ?? "?"), description: String(tool.description ?? "").split("\n")[0]! };
	});
}

function serverName(result: unknown): string | null {
	const info = asRecord(asRecord(result)?.serverInfo);
	return info ? `${info.name ?? "?"}${info.version ? ` ${info.version}` : ""}` : null;
}

async function testStdio(def: McpDef): Promise<McpTest> {
	const env = { ...Object.fromEntries(await loginEnv()), ...def.env };
	const proc = Bun.spawn([def.command, ...def.args], {
		env, cwd: HOME, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30_000,
	});
	const send = (msg: unknown) => {
		proc.stdin.write(`${JSON.stringify(msg)}\n`);
		proc.stdin.flush();
	};
	const replies = new Map<number, Record<string, unknown>>();
	let stderr = "";
	void new Response(proc.stderr).text().then((t) => (stderr = t));
	const reader = proc.stdout.getReader();
	let buffer = "";
	const waitFor = async (id: number, deadline: number): Promise<Record<string, unknown>> => {
		while (!replies.has(id)) {
			const chunk = await Promise.race([
				reader.read(),
				Bun.sleep(Math.max(0, deadline - Date.now())).then(() => "timeout" as const),
			]);
			if (chunk === "timeout") throw new Error("no answer within 20s");
			if (chunk.done) throw new Error(`exited before answering${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`);
			buffer += new TextDecoder().decode(chunk.value);
			let nl: number;
			while ((nl = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				try {
					const msg = asRecord(JSON.parse(line));
					if (typeof msg?.id === "number") replies.set(msg.id, msg);
				} catch {
					// Servers sometimes log to stdout; only JSON-RPC lines matter.
				}
			}
		}
		const reply = replies.get(id)!;
		const error = asRecord(reply.error);
		if (error) throw new Error(String(error.message ?? "error"));
		return reply;
	};
	try {
		const deadline = Date.now() + 20_000;
		send(INITIALIZE);
		const init = await waitFor(1, deadline);
		send({ jsonrpc: "2.0", method: "notifications/initialized" });
		send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		const list = await waitFor(2, deadline);
		return { at: Date.now(), ok: true, server: serverName(init.result), tools: toolsFrom(list.result), error: null };
	} finally {
		proc.kill();
	}
}

async function testHttp(def: McpDef): Promise<McpTest> {
	let session: string | null = null;
	const post = async (msg: unknown): Promise<Record<string, unknown> | null> => {
		const res = await fetch(def.url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(session ? { "mcp-session-id": session } : {}),
				...def.headers,
			},
			body: JSON.stringify(msg),
			signal: AbortSignal.timeout(20_000),
		});
		session = res.headers.get("mcp-session-id") ?? session;
		if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
		const text = await res.text();
		if (!text.trim()) return null;
		// Streamable HTTP may answer as server-sent events; the reply is a data line.
		const body = res.headers.get("content-type")?.includes("text/event-stream")
			? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).find((d) => d.includes('"id"')) ?? "{}"
			: text;
		const msgOut = asRecord(JSON.parse(body)) ?? {};
		const error = asRecord(msgOut.error);
		if (error) throw new Error(String(error.message ?? "error"));
		return msgOut;
	};
	const init = await post(INITIALIZE);
	await post({ jsonrpc: "2.0", method: "notifications/initialized" });
	const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
	return { at: Date.now(), ok: true, server: serverName(init?.result), tools: toolsFrom(list?.result), error: null };
}
