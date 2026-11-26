// Agent config modules against a throwaway HOME. The modules read HOME when
// imported, so the env var is set before the dynamic imports below.
import { afterAll, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "pui-home-"));
process.env.OMP_PANEL_HOME = home;
const mcp = await import("./mcp.ts");
const skills = await import("./skills.ts");
const accounts = await import("./accounts.ts");

afterAll(() => rm(home, { recursive: true, force: true }));

async function write(rel: string, text: string) {
	await mkdir(join(home, rel, ".."), { recursive: true });
	await writeFile(join(home, rel), text);
}

describe("mcp", () => {
	test("turning a server off in codex writes enabled = false and keeps the rest", async () => {
		await write(".codex/config.toml", 'model = "x"\n\n[mcp_servers.demo]\ncommand = "demo"\nargs = ["mcp"]\n\n[other]\nkey = 1\n');
		await write(".claude.json", JSON.stringify({ mcpServers: { demo: { command: "demo", args: ["mcp"] } } }));
		await mcp.setClient("demo", "codex", false);
		const toml = await readFile(join(home, ".codex/config.toml"), "utf8");
		expect(toml).toMatch(/\[mcp_servers\.demo\][^[]*enabled = false/);
		expect(toml).toContain("[other]\nkey = 1");
		const { servers } = await mcp.listMcp();
		expect(servers.find((s) => s.name === "demo")?.clients).toMatchObject({ codex: "off", claude: "on" });
	});

	test("removing the only copy of a server is refused", async () => {
		await write(".claude.json", JSON.stringify({ mcpServers: { solo: { command: "solo" } } }));
		await expect(mcp.setClient("solo", "claude", false)).rejects.toThrow(/only copy/);
	});
});

describe("skills", () => {
	test("sync links hub skills, prunes dangling links, and off parks a skill everywhere", async () => {
		await write(".agents/link.sh", 'CONTEXT_TARGETS=(\n  "$HOME/.claude:CLAUDE.md"\n)\nSKILL_ROOTS=(\n  "$HOME/.claude/skills"\n)\n');
		await write(".agents/AGENTS.md", "# hi\n");
		await write(".agents/skills/alpha/SKILL.md", "---\ndescription: Alpha skill\n---\n");
		await mkdir(join(home, ".claude/skills"), { recursive: true });
		await symlink(join(home, ".agents/skills/gone"), join(home, ".claude/skills/gone"));

		expect(await skills.syncSkills()).toEqual({ linked: 1, pruned: 1 });
		expect(await readlink(join(home, ".claude/skills/alpha"))).toBe(join(home, ".agents/skills/alpha"));
		expect(await lstat(join(home, ".claude/skills/gone")).catch(() => null)).toBeNull();

		await skills.setSkillEnabled("alpha", false);
		expect(await lstat(join(home, ".claude/skills/alpha")).catch(() => null)).toBeNull();
		const { skills: rows } = await skills.listSkills();
		expect(rows.find((s) => s.name === "alpha")).toMatchObject({ state: "disabled", description: "Alpha skill" });
	});

	test("covering a profile adds it to both link.sh lists and links it", async () => {
		await mkdir(join(home, ".codex4"), { recursive: true });
		expect((await skills.uncoveredProfiles()).map((p) => p.dir)).toContain(join(home, ".codex4"));
		await skills.setSkillEnabled("alpha", true);
		await skills.coverProfile(join(home, ".codex4"));
		const script = await readFile(join(home, ".agents/link.sh"), "utf8");
		expect(script).toContain('"$HOME/.codex4:AGENTS.md"');
		expect(script).toContain('"$HOME/.codex4/skills"');
		expect(await readlink(join(home, ".codex4/skills/alpha"))).toBe(join(home, ".agents/skills/alpha"));
		expect((await skills.uncoveredProfiles()).map((p) => p.dir)).not.toContain(join(home, ".codex4"));
	});
});

describe("accounts", () => {
	test("reports Codex logins without leaking any token", async () => {
		const claims = Buffer.from(JSON.stringify({
			email: "me@example.com",
			"https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
		})).toString("base64url");
		const secret = "SECRET_TOKEN_VALUE";
		await write(".codex/auth.json", JSON.stringify({
			tokens: { id_token: `h.${claims}.s`, access_token: secret, refresh_token: secret },
		}));
		const list = await accounts.listAccounts();
		expect(list.find((a) => a.email === "me@example.com")).toMatchObject({ provider: "codex", plan: "plus" });
		expect(JSON.stringify(list)).not.toContain(secret);
		expect(JSON.stringify(list)).not.toContain(claims);
	});
});
