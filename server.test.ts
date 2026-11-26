import { test, expect } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type AppRow = {
	name: string;
	launch: { kind: string; target: string; source: string } | null;
	running: boolean;
	processes: { pid: number }[];
	ports: number[];
};

async function startPanel(root: string, projectsJson: string) {
	const panel = Bun.spawn([process.execPath, "server.ts"], {
		cwd: import.meta.dir,
		env: { ...process.env, OMP_PANEL_GIT_DIR: root, OMP_PANEL_PORT: "0", OMP_PANEL_PROJECTS_JSON: projectsJson },
		stdout: "pipe",
		stderr: "pipe",
	});
	const log = new TextDecoder().decode((await panel.stdout.getReader().read()).value);
	const base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
	if (!base) throw new Error(`Panel failed to become ready: ${log}`);
	const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const apps = async () => (await (await fetch(`${base}/api/apps`)).json()) as AppRow[];
	return { base, post, apps, stop: async () => { panel.kill(); await panel.exited; } };
}

test("Apps lists every direct folder and detects how each one starts", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-panel-apps-"));
	let stopServer: (() => Promise<void>) | undefined;
	try {
		await mkdir(join(root, "bare-folder"));
		await mkdir(join(root, ".hidden-folder"));
		await mkdir(join(root, "python-project"));
		await writeFile(join(root, "python-project", "pyproject.toml"), "[project]\nname = 'example'\n");
		await mkdir(join(root, "script-without-git"));
		await writeFile(join(root, "script-without-git", "package.json"), JSON.stringify({ scripts: { dev: "node server.js" } }));
		await mkdir(join(root, "invalid-package"));
		await writeFile(join(root, "invalid-package", "package.json"), "{ invalid");
		await writeFile(join(root, "invalid-package", "start.sh"), "echo hi\n");
		await mkdir(join(root, "compose-project"));
		await writeFile(join(root, "compose-project", "compose.yaml"), "services: {}\n");
		await writeFile(join(root, "not-a-folder.txt"), "ignored");

		const panel = await startPanel(root, join(root, "projects.json"));
		stopServer = panel.stop;
		const rows = await panel.apps();
		expect(rows.map((row) => row.name)).toEqual([".hidden-folder", "bare-folder", "compose-project", "invalid-package", "python-project", "script-without-git"]);
		const launch = (name: string) => rows.find((row) => row.name === name)?.launch ?? null;
		expect(launch("bare-folder")).toBeNull();
		expect(launch("python-project")).toBeNull();
		expect(launch("invalid-package")).toEqual({ kind: "command", target: "bash start.sh", source: "start.sh" });
		expect(launch("compose-project")).toEqual({ kind: "command", target: "docker compose up", source: "compose.yaml" });
		expect(launch("script-without-git")).toEqual({ kind: "command", target: "npm run dev", source: "package.json" });

		expect((await panel.post("/api/apps/toggle", { name: "bare-folder", enabled: true })).status).toBe(400);
		// Stopping something that is not running is a no-op, not an error.
		expect((await panel.post("/api/apps/toggle", { name: "bare-folder", enabled: false })).status).toBe(200);
		expect((await panel.post("/api/apps/toggle", { name: "../outside", enabled: true })).status).toBe(404);

		// A saved command wins over auto detection, and clearing it restores detection.
		expect((await panel.post("/api/apps/override", { name: "python-project", command: "uv run python app.py" })).status).toBe(200);
		expect((await panel.apps()).find((row) => row.name === "python-project")?.launch)
			.toEqual({ kind: "command", target: "uv run python app.py", source: "custom" });
		expect((await panel.post("/api/apps/override", { name: "python-project", command: "" })).status).toBe(200);
		expect((await panel.apps()).find((row) => row.name === "python-project")?.launch).toBeNull();
		expect((await panel.post("/api/apps/override", { name: "python-project", app: "/nope/Missing.app" })).status).toBe(400);
	} finally {
		await stopServer?.();
		await rm(root, { recursive: true, force: true });
	}
});

test("Apps stops a project server that was started outside the panel", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "panel-stop-")));
	const cleanup: (() => Promise<void>)[] = [];
	try {
		const project = join(root, "terminal-started");
		await mkdir(project);
		await writeFile(join(project, "server.ts"), 'const server = Bun.serve({port: 0, hostname: "127.0.0.1", fetch: () => new Response("ready")}); console.log(server.port);');
		const panel = await startPanel(root, join(root, "projects.json"));
		cleanup.push(panel.stop);
		const child = Bun.spawn([process.execPath, "server.ts"], { cwd: project, stdout: "pipe", stderr: "pipe" });
		cleanup.push(async () => { child.kill(); await child.exited; });
		const port = Number(new TextDecoder().decode((await child.stdout.getReader().read()).value).trim());

		expect((await panel.apps()).find((row) => row.name === "terminal-started")).toMatchObject({ running: true, ports: [port] });

		expect((await panel.post("/api/apps/toggle", { name: "terminal-started", enabled: false })).status).toBe(200);
		await child.exited;
		expect((await panel.apps()).find((row) => row.name === "terminal-started")?.running).toBe(false);
	} finally {
		for (const stop of cleanup.reverse()) await stop();
		await rm(root, { recursive: true, force: true });
	}
});

test("Environment lists project env keys without values and reveals one on request", async () => {
	const root = await mkdtemp(join(tmpdir(), "panel-env-"));
	let stopServer: (() => Promise<void>) | undefined;
	try {
		const project = join(root, "with-env");
		await mkdir(project);
		await writeFile(join(project, ".env"), '# comment\nexport OPENAI_API_KEY="sk-test-123"\nPORT=3000 # inline\n');
		await writeFile(join(project, "pyproject.toml"), '[project]\nname = "x"\nrequires-python = ">=99"\n');
		await mkdir(join(project, ".venv"));
		await writeFile(join(project, ".venv", "pyvenv.cfg"), "home = /x\nversion_info = 3.12.4.final.0\n");
		await mkdir(join(root, "empty"));

		const panel = await startPanel(root, join(root, "projects.json"));
		stopServer = panel.stop;
		const listing = await (await fetch(`${panel.base}/api/env/projects`)).text();
		expect(listing).not.toContain("sk-test-123");
		const row = (JSON.parse(listing) as { name: string; venv: unknown; envFiles: unknown; pins: unknown }[]).find((r) => r.name === "with-env");
		expect(row?.venv).toEqual({ dir: ".venv", python: "3.12.4" });
		expect(row?.envFiles).toEqual([{ file: ".env", keys: [{ name: "OPENAI_API_KEY", secret: true }, { name: "PORT", secret: false }] }]);
		// The venv's Python is what the project runs, so it is what the pin is checked against.
		expect(row?.pins).toEqual([{ tool: "python", file: "pyproject requires-python", want: ">=99", have: "3.12.4", ok: false }]);

		const reveal = async (body: unknown) => panel.post("/api/env/reveal", body);
		expect(await (await reveal({ project: "with-env", file: ".env", key: "OPENAI_API_KEY" })).json()).toEqual({ value: "sk-test-123" });
		expect(await (await reveal({ project: "with-env", file: ".env", key: "PORT" })).json()).toEqual({ value: "3000" });
		expect((await reveal({ project: "..", file: ".env", key: "OPENAI_API_KEY" })).status).toBe(404);
		expect((await reveal({ project: "with-env", file: "pyproject.toml", key: "name" })).status).toBe(404);
	} finally {
		await stopServer?.();
		await rm(root, { recursive: true, force: true });
	}
});

for (const scenario of ["idle shell", "server launched outside project", "server launched inside project"] as const) {
	test(`Apps identifies ${scenario}`, async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "panel-processes-")));
		const cleanup: (() => Promise<void>)[] = [];
		try {
			const projectName = scenario === "idle shell" ? "idle-project" : "project with spaces";
			const project = join(root, projectName);
			await mkdir(project);
			await mkdir(join(root, "project"));
			await mkdir(join(root, `${projectName}-other`));
			await writeFile(join(project, "server.ts"), 'const server = Bun.serve({port: 0, hostname: "127.0.0.1", fetch: () => new Response("ready")}); console.log(server.port);');
			const panel = Bun.spawn([process.execPath, "server.ts"], {
				cwd: import.meta.dir,
				env: { ...process.env, OMP_PANEL_GIT_DIR: root, OMP_PANEL_PORT: "0" },
				stdout: "pipe", stderr: "pipe",
			});
			cleanup.push(async () => { panel.kill(); await panel.exited; });
			const log = new TextDecoder().decode((await panel.stdout.getReader().read()).value);
			const base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
			if (!base) throw new Error(`Panel failed to become ready: ${log}`);

			const child = Bun.spawn(
				scenario === "idle shell" ? ["/bin/zsh", "-f"] :
					[process.execPath, scenario === "server launched outside project" ? join(project, "server.ts") : "server.ts"],
				{ cwd: scenario === "server launched outside project" ? root : project, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
			);
			cleanup.push(async () => { child.kill(); await child.exited; });
			if (scenario === "idle shell") {
				child.stdin.write("print ready\n");
				child.stdin.flush();
			}
			const ready = new TextDecoder().decode((await child.stdout.getReader().read()).value).trim();
			if (scenario !== "idle shell") {
				expect(await (await fetch(`http://127.0.0.1:${Number(ready)}`)).text()).toBe("ready");
			}
			const rows = await (await fetch(`${base}/api/apps`)).json() as { name: string; running: boolean; processes: { pid: number }[] }[];
			expect(rows.find((row) => row.name === projectName)?.running).toBe(scenario !== "idle shell");
			expect(rows.filter((row) => row.name !== projectName).every((row) => !row.running)).toBe(true);
			if (scenario !== "idle shell") {
				expect(rows.find((row) => row.name === projectName)?.processes.map((p) => p.pid)).toContain(child.pid);
				child.kill();
				await child.exited;
				const stopped = await (await fetch(`${base}/api/apps`)).json() as { running: boolean }[];
				expect(stopped.every((row) => !row.running)).toBe(true);
			}
		} finally {
			for (const stop of cleanup.reverse()) await stop();
			await rm(root, { recursive: true, force: true });
		}
	});
}
