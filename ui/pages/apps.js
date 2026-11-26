import { $, api, esc, matches, post, stat, toast } from "../core.js";

let root;
let ctx;
let rows = [];
let lastJson = "";
let scope = "all";
let editor = null;
let logOpen = null;
let timer;
/** name → wanted state while a start or stop request is in flight. */
const pending = new Map();
/** name → why the last start failed, shown on the row until the next attempt. */
const failed = new Map();

function gitPill(g) {
	if (!g) return "";
	const parts = [esc(g.branch || "detached")];
	if (g.changes) parts.push(`${g.changes} changed`);
	if (g.ahead) parts.push(`↑${g.ahead}`);
	if (g.behind) parts.push(`↓${g.behind}`);
	return `<span class="pill ${g.changes ? "warn" : ""}" title="Git branch and uncommitted files">${parts.join(" · ")}</span>`;
}

function launchText(r) {
	if (!r.launch) return "No start command yet";
	const how = r.launch.kind === "app" ? `Opens ${r.launch.target.split("/").pop()}` : r.launch.target;
	const from = { custom: "your command", "package.json": "package.json", "src-tauri": "Tauri app" }[r.launch.source] ?? r.launch.source;
	return `${how} · from ${from}`;
}

function item(r) {
	const name = esc(r.name);
	const ports = r.ports.map((p) => `<a class="pill good mono" href="http://localhost:${p}" target="_blank" rel="noreferrer" title="Open localhost:${p}">:${p}</a>`).join("");
	const procs = r.processes.map((p) => `${p.command} ${p.pid}`).join(", ");
	const edit = editor !== r.name ? "" : `<div class="detail">
		<label class="field muted" style="display:grid;gap:4px">Start command
			<input type="text" data-field="command" value="${esc(r.override?.command ?? "")}"
				placeholder="${esc(r.launch?.kind === "command" && r.launch.source !== "custom" ? `Detected: ${r.launch.target}` : "e.g. uv run python app.py")}" />
		</label>
		<label class="field muted" style="display:grid;gap:4px">Or open an installed app
			<input type="text" data-field="app" value="${esc(r.override?.app ?? "")}"
				placeholder="${esc(r.launch?.kind === "app" && r.launch.source !== "custom" ? `Detected: ${r.launch.target}` : "/Applications/Name.app")}" />
		</label>
		<div style="display:flex;gap:8px"><button class="btn sm primary" data-save="${name}">Save</button><button class="btn sm ghost" data-act="command" data-name="${name}">Cancel</button></div>
		<div class="muted" style="font-size:12px">Runs with <code>zsh -lc</code> inside the folder, like typing it in a terminal there. Clear both to go back to what was detected.</div>
	</div>`;
	const log = logOpen !== r.name ? "" : `<div class="detail"><pre class="block" data-log="${name}">Loading…</pre></div>`;
	return `<div class="item">
		<div class="row">
			<label class="sw" title="${r.self ? "This panel runs from here, so it cannot stop itself" : r.running ? "Stop" : "Start"}">
				<input type="checkbox" data-toggle="${name}" aria-label="Run ${name}" ${(pending.has(r.name) ? pending.get(r.name) : r.running) ? "checked" : ""} ${r.self || pending.has(r.name) ? "disabled" : ""} /><span></span>
			</label>
			<div class="grow">
				<div class="title">${name}
					${pending.has(r.name) ? `<span class="pill info">${pending.get(r.name) ? "starting…" : "stopping…"}</span>` : r.running ? '<span class="pill good">running</span>' : ""}
					${r.self ? '<span class="pill warn">this panel</span>' : ""}
					${gitPill(r.git)} ${ports}
				</div>
				<div class="sub" title="${esc(r.path)}">${esc(launchText(r))}${r.running ? ` · <span class="mono">${esc(procs)}</span>` : ""}</div>
				${failed.has(r.name) && !r.running ? `<div class="callout bad" style="margin:8px 0 0;padding:7px 12px">${esc(failed.get(r.name))}</div>` : ""}
			</div>
			<div class="actions">
				${r.log ? `<button class="btn sm ghost" data-act="log" data-name="${name}">${logOpen === r.name ? "Hide log" : "Log"}</button>` : ""}
				${r.launch ? `<button class="btn sm ghost" data-act="command" data-name="${name}">Command</button>` : ""}
				<button class="btn sm ghost" data-act="finder" data-name="${name}">Finder</button>
				<button class="btn sm ghost" data-act="editor" data-name="${name}">Editor</button>
			</div>
		</div>${edit}${log}
	</div>`;
}

function render() {
	const q = $("[data-filter]", root).value;
	const visible = rows.filter((r) =>
		(scope === "all" || (scope === "running" ? r.running : !r.launch)) &&
		matches(q, r.name, r.launch?.target ?? "", r.git?.branch ?? ""));
	const running = rows.filter((r) => r.running).length;
	$("[data-stats]", root).innerHTML = [
		stat(running, "running", running ? "good" : ""),
		stat(rows.length, "projects in ~/git"),
		stat(rows.filter((r) => r.launch).length, "can start with one click"),
		stat(rows.filter((r) => !r.launch).length, "need a start command", "warn"),
	].join("");
	$("[data-list]", root).innerHTML = visible.length
		? visible.map(item).join("")
		: `<div class="empty">${rows.length ? "No projects match." : "No folders in ~/git."}</div>`;
	ctx.badge(running ? `${running} on` : "");
	refreshLog();
}

async function refreshLog() {
	if (!logOpen) return;
	const name = logOpen;
	const { text } = await api(`/api/apps/log?name=${encodeURIComponent(name)}`).catch(() => ({ text: "" }));
	const pre = [...root.querySelectorAll("pre[data-log]")].find((p) => p.dataset.log === name);
	if (!pre) return;
	const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
	const value = text || "(nothing written yet)";
	if (pre.textContent !== value) {
		pre.textContent = value;
		if (atBottom || pre.dataset.seen !== "1") pre.scrollTop = pre.scrollHeight;
	}
	pre.dataset.seen = "1";
}

let requestId = 0;
async function load(force) {
	const id = ++requestId;
	const next = await api("/api/apps");
	if (id !== requestId) return;
	const json = JSON.stringify(next);
	// Do not re-render under someone typing a command.
	const typing = document.activeElement?.closest?.(".detail") && root.contains(document.activeElement);
	if (!typing && (force || json !== lastJson)) {
		rows = next;
		lastJson = json;
		render();
	} else {
		refreshLog();
	}
}

function schedule() {
	clearInterval(timer);
	if (!root.hidden && $("[data-auto]", root).checked && !document.hidden) timer = setInterval(() => load(false).catch(() => {}), 3000);
}

export default {
	id: "apps",
	group: "machine",
	label: "Projects",
	title: "Projects",
	subtitle: "Every folder in ~/git. Flip the switch to start or stop it, however it was started.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/></svg>',
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="stats" data-stats></div>
			<div class="toolbar">
				<input type="search" data-filter placeholder="Filter projects…" />
				<div class="seg" data-scope><button data-v="all" class="active">All</button><button data-v="running">Running</button><button data-v="unset">Need a command</button></div>
				<div class="spacer"></div>
				<label class="check"><input type="checkbox" data-auto checked /> Live</label>
			</div>
			<div class="card" data-list></div>`;
		$("[data-filter]", root).addEventListener("input", render);
		$("[data-auto]", root).addEventListener("change", schedule);
		document.addEventListener("visibilitychange", schedule);
		$("[data-scope]", root).addEventListener("click", (e) => {
			const b = e.target.closest("button");
			if (!b) return;
			scope = b.dataset.v;
			for (const x of root.querySelectorAll("[data-scope] button")) x.classList.toggle("active", x === b);
			render();
		});
		const list = $("[data-list]", root);
		list.addEventListener("change", async (e) => {
			const input = e.target.closest("[data-toggle]");
			if (!input) return;
			const name = input.dataset.toggle;
			const row = rows.find((r) => r.name === name);
			if (input.checked && !row?.launch) {
				input.checked = false;
				editor = name;
				render();
				$(".detail input[data-field=command]", root)?.focus();
				toast(`Tell the panel how to start ${name} first.`);
				return;
			}
			const on = input.checked;
			failed.delete(name);
			pending.set(name, on);
			render();
			try {
				await post("/api/apps/toggle", { name, enabled: on });
				toast(`${name} ${on ? "started" : "stopped"}`, "ok");
			} catch (err) {
				failed.set(name, err.message);
				if (on) logOpen = name;
			}
			pending.delete(name);
			await load(true);
			setTimeout(() => load(false).catch(() => {}), 1500);
		});
		list.addEventListener("click", async (e) => {
			const save = e.target.closest("[data-save]");
			if (save) {
				const detail = save.closest(".detail");
				try {
					await post("/api/apps/override", {
						name: save.dataset.save,
						command: $("[data-field=command]", detail).value,
						app: $("[data-field=app]", detail).value,
					});
					editor = null;
					save.blur();
					toast(`Saved ${save.dataset.save}`, "ok");
					await load(true);
				} catch (err) {
					toast(err.message, "err");
				}
				return;
			}
			const b = e.target.closest("[data-act]");
			if (!b) return;
			const { act, name } = b.dataset;
			if (act === "command" || act === "log") {
				if (act === "command") editor = editor === name ? null : name;
				else logOpen = logOpen === name ? null : name;
				render();
				if (editor === name) $(".detail input[data-field=command]", root)?.focus();
				return;
			}
			await post("/api/apps/open", { name, target: act }).catch((err) => toast(err.message, "err"));
		});
		list.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && e.target.matches(".detail input")) $("[data-save]", e.target.closest(".detail")).click();
			if (e.key === "Escape" && editor) {
				editor = null;
				render();
			}
		});
	},
	load,
	show: schedule,
	hide() {
		clearInterval(timer);
	},
};
