import { $, ago, api, esc, matches, openDrawer, post, stat, tilde, toast } from "../core.js";

let root;
let ctx;
let rows = [];
let lastJson = "";
let scope = "all";
let editor = null;
let timer;
let loadedOnce = false;
/** name → wanted state while a start or stop request is in flight. */
const pending = new Map();
/** name → error from a request that left no crash behind (an app that would not open, launchd refusing the job). */
const failed = new Map();
/** Projects whose start/stop panel is open under the row, until closed with ×. */
const shown = new Set();
/** name → { text, path } of the project's output, refreshed while its panel is open. */
const tails = new Map();

const isProblem = (r) => !r.running && (r.crash || failed.has(r.name));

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
	if (r.launch.kind === "service") return `Background service ${r.launch.target} · from ~/Library/LaunchAgents`;
	const how = r.launch.kind === "app" ? `Opens ${r.launch.target.split("/").pop()}` : r.launch.target;
	const from = { custom: "your command", "package.json": "package.json", "src-tauri": "Tauri app" }[r.launch.source] ?? r.launch.source;
	return `${how} · from ${from}`;
}

/** The steps the panel took, terminal style: `$ command` with its exit code and output, plus notes. */
function stepsHtml(activity) {
	if (!activity?.entries.length) return '<div class="step note">Waiting for the first step…</div>';
	return activity.entries.map((e) => {
		if (e.kind === "run") {
			return `<div class="step run"><span class="prompt">$</span><code>${esc(e.text)}</code><span class="exit ${e.code === 0 ? "ok" : "bad"}">exit ${e.code}</span></div>
				${e.output ? `<pre class="step-out">${esc(e.output)}</pre>` : ""}`;
		}
		const mark = { ok: "✓", error: "✗", note: "›" }[e.kind];
		return `<div class="step ${e.kind}"><span class="prompt">${mark}</span><span>${esc(e.text)}</span></div>`;
	}).join("");
}

function activityPanel(r) {
	if (!shown.has(r.name)) return "";
	const a = r.activity;
	const verb = a?.action === "stop" ? ["Stopping", "Stopped", "Stop failed"] : ["Starting", "Started", "Start failed"];
	const state = !a || a.ok === null ? ["info", `${verb[0]}…`] : a.ok ? ["good", verb[1]] : ["bad", verb[2]];
	const took = a ? `${(((a.finishedAt ?? Date.now()) - a.startedAt) / 1000).toFixed(1)}s` : "";
	const tail = tails.get(r.name);
	const lines = (tail?.text ?? "").split("\n").filter(Boolean).slice(-14);
	return `<div class="activity" data-activity="${esc(r.name)}">
		<div class="activity-head">
			<span class="pill ${state[0]}">${state[1]}</span><span class="muted">${took}</span>
			<div class="spacer"></div>
			<button class="btn sm ghost" data-act="log" data-name="${esc(r.name)}">Open full log</button>
			<button class="btn sm ghost" data-act="close-activity" data-name="${esc(r.name)}" title="Close">✕</button>
		</div>
		<div class="activity-label">What the panel ran</div>
		<div class="steps">${stepsHtml(a)}</div>
		<div class="activity-label">What ${esc(r.name)} printed${tail?.path ? ` <span class="mono">${esc(tilde(tail.path))}</span>` : ""}</div>
		<pre class="log short">${lines.length ? lines.map((l) => `<span class="log-line${ERROR_LINE.test(l) ? " err" : ""}">${esc(l)}</span>`).join("") : '<span class="muted">Nothing printed.</span>'}</pre>
	</div>`;
}

/** Refresh an open panel's steps and output twice a second while its action runs, then once more.
 *  `since` skips the previous run's journal until the server has begun the new one. */
async function follow(name, since = 0) {
	for (let last = false; ; ) {
		const [fetched, log] = await Promise.all([
			api(`/api/apps/activity?name=${encodeURIComponent(name)}`).catch(() => null),
			api(`/api/apps/log?name=${encodeURIComponent(name)}`).catch(() => null),
		]);
		const activity = fetched && fetched.startedAt >= since ? fetched : null;
		const row = rows.find((r) => r.name === name);
		if (row && activity) row.activity = activity;
		if (log) tails.set(name, log);
		const el = [...root.querySelectorAll("[data-activity]")].find((x) => x.dataset.activity === name);
		if (row && el) el.outerHTML = activityPanel(row);
		pinOutputToBottom();
		if (last || !shown.has(name)) return;
		if (activity?.finishedAt) last = true;
		await new Promise((r) => setTimeout(r, 500));
	}
}

function crashBox(r) {
	// The open start panel already shows the failure, step by step.
	if (!isProblem(r) || shown.has(r.name)) return "";
	const reason = r.crash ? r.crash.reason : failed.get(r.name);
	const head = r.crash ? `Crashed with exit code ${r.crash.code} · ${ago(r.crash.at)}` : "Could not start";
	return `<div class="crash">
		<div class="crash-head">${esc(head)}</div>
		<div class="crash-reason mono">${esc(reason)}</div>
		<div class="crash-actions">
			${r.log ? `<button class="btn sm" data-act="log" data-name="${esc(r.name)}">Open full log</button>` : ""}
			<button class="btn sm" data-act="retry" data-name="${esc(r.name)}">Try again</button>
			<button class="btn sm ghost" data-act="dismiss" data-name="${esc(r.name)}">Dismiss</button>
		</div>
	</div>`;
}

function item(r) {
	const name = esc(r.name);
	const ports = r.ports.map((p) => `<a class="pill good mono" href="http://localhost:${p}" target="_blank" rel="noreferrer" title="Open localhost:${p}">:${p}</a>`).join("");
	const procs = r.processes.map((p) => `${p.command} ${p.pid}`).join(", ");
	const busy = pending.has(r.name);
	const on = busy ? pending.get(r.name) : r.running;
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
	return `<div class="item${isProblem(r) ? " crashed" : ""}" data-project="${name}">
		<div class="row" style="align-items:flex-start">
			<label class="sw" style="margin-top:2px" title="${r.self ? "This panel runs from here, so it cannot stop itself" : r.running ? "Stop" : "Start"}">
				<input type="checkbox" data-toggle="${name}" aria-label="Run ${name}" ${on ? "checked" : ""} ${r.self || busy ? "disabled" : ""} /><span></span>
			</label>
			<div class="grow">
				<div class="title">${name}
					${busy ? `<span class="pill info">${on ? "starting…" : "stopping…"}</span>` : r.running ? '<span class="pill good">running</span>' : isProblem(r) ? '<span class="pill bad">crashed</span>' : ""}
					${r.self ? '<span class="pill warn">this panel</span>' : ""}
					${gitPill(r.git)} ${ports}
				</div>
				<div class="sub" title="${esc(r.path)}">${esc(launchText(r))}${r.running ? ` · <span class="mono">${esc(procs)}</span>` : ""}</div>
				${crashBox(r)}
			</div>
			<div class="actions">
				${r.log ? `<button class="btn sm ghost" data-act="log" data-name="${name}">Log</button>` : ""}
				${r.launch ? `<button class="btn sm ghost" data-act="command" data-name="${name}">Command</button>` : ""}
				<button class="btn sm ghost" data-act="finder" data-name="${name}">Finder</button>
				<button class="btn sm ghost" data-act="editor" data-name="${name}">Editor</button>
			</div>
		</div>${edit}${activityPanel(r)}
	</div>`;
}

function render() {
	const q = $("[data-filter]", root).value;
	const problems = rows.filter(isProblem);
	const visible = rows.filter((r) =>
		(scope === "all" || (scope === "running" ? r.running : isProblem(r))) &&
		matches(q, r.name, r.launch?.target ?? "", r.git?.branch ?? ""));
	const running = rows.filter((r) => r.running).length;
	$("[data-stats]", root).innerHTML = [
		stat(running, "running", running ? "good" : ""),
		stat(problems.length, "crashed", problems.length ? "bad" : "good"),
		stat(rows.filter((r) => r.launch).length, "can start with one click"),
		stat(rows.length, "projects in ~/git"),
	].join("");
	$("[data-banner]", root).innerHTML = problems.length ? `<div class="crash-banner">
		<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 1.8 15 14H1z"/><path d="M8 6v4M8 12v.5"/></svg>
		<div class="grow"><b>${problems.length} project${problems.length > 1 ? "s" : ""} crashed.</b>
			${problems.map((r) => `<a href="#apps" data-jump="${esc(r.name)}">${esc(r.name)}</a>`).join(", ")}</div>
		${scope !== "crashed" ? '<button class="btn sm" data-show-crashed>Show only these</button>' : ""}
	</div>` : "";
	$("[data-scope] [data-v=crashed]", root).textContent = problems.length ? `Crashed (${problems.length})` : "Crashed";
	$("[data-list]", root).innerHTML = visible.length
		? visible.map(item).join("")
		: `<div class="empty">${rows.length ? (scope === "crashed" ? "Nothing has crashed." : "No projects match.") : "No folders in ~/git."}</div>`;
	if (problems.length) ctx.badge(`${problems.length} crashed`, "bad");
	else ctx.badge(running ? `${running} on` : "");
	pinOutputToBottom();
}

/** Like a terminal, the latest output line is the one in view. */
function pinOutputToBottom() {
	for (const pre of root.querySelectorAll(".activity pre.log")) pre.scrollTop = pre.scrollHeight;
}

let requestId = 0;
async function load(force) {
	const id = ++requestId;
	const next = await api("/api/apps");
	if (id !== requestId) return;
	// Crashes that happened since the last look, including while another page was open.
	if (loadedOnce) {
		for (const r of next) {
			const before = rows.find((o) => o.name === r.name);
			if (r.crash && !before?.crash && !pending.has(r.name)) toast(`${r.name} crashed: ${r.crash.reason}`, "err");
		}
	}
	loadedOnce = true;
	const json = JSON.stringify(next);
	// Do not re-render under someone typing a command.
	const typing = document.activeElement?.closest?.(".detail") && root.contains(document.activeElement);
	if (!typing && (force || json !== lastJson)) {
		rows = next;
		lastJson = json;
		render();
	}
}

/** Every 3s while open; every 15s in the background so a crash still lights up the sidebar. */
function schedule() {
	clearInterval(timer);
	if (document.hidden) return;
	const live = !root.hidden && $("[data-auto]", root).checked;
	timer = setInterval(() => load(false).catch(() => {}), live ? 3000 : 15000);
}

// ------------------------------------------------------------------ log viewer

const ERROR_LINE = /\b(error|err!|exception|fatal|failed|cannot|not found|missing|denied|panic|traceback)\b/i;

// Shared by the live panel and the full log.
function renderLog(pre, text) {
	const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 12;
	pre.innerHTML = text
		? text.split("\n").map((line) => `<span class="log-line${ERROR_LINE.test(line) ? " err" : ""}">${esc(line) || " "}</span>`).join("")
		: '<span class="muted">Nothing written yet.</span>';
	if (atBottom || !pre.dataset.seen) pre.scrollTop = pre.scrollHeight;
	pre.dataset.seen = "1";
}

async function openLog(name) {
	const pre = document.createElement("pre");
	pre.className = "log";
	const copy = Object.assign(document.createElement("button"), { className: "btn sm", textContent: "Copy" });
	const errorsOnly = Object.assign(document.createElement("button"), { className: "btn sm ghost", textContent: "Errors only" });
	let text = "";
	let onlyErrors = false;
	const draw = () => renderLog(pre, onlyErrors ? text.split("\n").filter((l) => ERROR_LINE.test(l)).join("\n") : text);
	copy.addEventListener("click", () => navigator.clipboard.writeText(text).then(() => toast("Log copied", "ok"), () => toast("Copy failed", "err")));
	errorsOnly.addEventListener("click", () => {
		onlyErrors = !onlyErrors;
		errorsOnly.textContent = onlyErrors ? "Show everything" : "Errors only";
		pre.dataset.seen = "";
		draw();
	});
	const row = rows.find((r) => r.name === name);
	const body = document.createElement("div");
	if (row?.activity) {
		body.innerHTML = `<div class="activity-label" style="margin-top:0">What the panel ran · ${row.activity.action} ${new Date(row.activity.startedAt).toLocaleTimeString()}</div>
			<div class="steps">${stepsHtml(row.activity)}</div><div class="activity-label">What ${esc(name)} printed</div>`;
	}
	body.append(pre);
	const drawer = openDrawer({ title: `${esc(name)} <span class="muted" style="font-weight:500">log</span>`, body, actions: [errorsOnly, copy], wide: true });
	const refresh = async () => {
		if (!drawer.isConnected) return clearInterval(poll);
		const res = await api(`/api/apps/log?name=${encodeURIComponent(name)}`).catch(() => null);
		if (!res || !drawer.isConnected) return;
		$("[data-subtitle]", drawer).textContent = `${tilde(res.path)}${res.at ? ` · updated ${ago(res.at)}` : ""}`;
		if (res.text === text && pre.dataset.seen) return;
		text = res.text;
		draw();
	};
	// Live tail, as `tail -f` would.
	const poll = setInterval(refresh, 1500);
	await refresh();
}

// --------------------------------------------------------------------- actions

async function setRunning(name, on) {
	failed.delete(name);
	pending.set(name, on);
	shown.add(name);
	const row = rows.find((r) => r.name === name);
	// The previous run's steps would read as this one's until the server starts the new journal.
	if (row) row.activity = null;
	render();
	// The server records each step as it goes; poll it alongside the request.
	const since = Date.now();
	setTimeout(() => follow(name, since), 150);
	try {
		await post("/api/apps/toggle", { name, enabled: on });
		toast(`${name} ${on ? "started" : "stopped"}`, "ok");
	} catch (err) {
		toast(err.message, "err");
		// A start that died leaves its crash on the server; anything else is only known here.
		if (on && !err.message.includes("stopped right after starting")) failed.set(name, err.message);
	}
	// Still pending while this load runs, so the crash just toasted above is not announced twice.
	await load(true);
	pending.delete(name);
	render();
	setTimeout(() => load(false).catch(() => {}), 1500);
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
			<div data-banner></div>
			<div class="stats" data-stats></div>
			<div class="toolbar">
				<input type="search" data-filter placeholder="Filter projects…" />
				<div class="seg" data-scope><button data-v="all" class="active">All</button><button data-v="running">Running</button><button data-v="crashed">Crashed</button></div>
				<div class="spacer"></div>
				<label class="check"><input type="checkbox" data-auto checked /> Live</label>
			</div>
			<div class="card" data-list></div>`;
		const setScope = (v) => {
			scope = v;
			for (const x of root.querySelectorAll("[data-scope] button")) x.classList.toggle("active", x.dataset.v === v);
			render();
		};
		$("[data-filter]", root).addEventListener("input", render);
		$("[data-auto]", root).addEventListener("change", schedule);
		document.addEventListener("visibilitychange", schedule);
		$("[data-scope]", root).addEventListener("click", (e) => {
			const b = e.target.closest("button");
			if (b) setScope(b.dataset.v);
		});
		$("[data-banner]", root).addEventListener("click", (e) => {
			if (e.target.closest("[data-show-crashed]")) return setScope("crashed");
			const jump = e.target.closest("[data-jump]");
			if (!jump) return;
			e.preventDefault();
			const target = [...root.querySelectorAll("[data-project]")].find((x) => x.dataset.project === jump.dataset.jump);
			target?.scrollIntoView({ block: "center", behavior: "smooth" });
		});
		const list = $("[data-list]", root);
		list.addEventListener("change", (e) => {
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
			setRunning(name, input.checked);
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
			if (act === "log") return openLog(name);
			if (act === "close-activity") {
				shown.delete(name);
				return render();
			}
			if (act === "retry") return setRunning(name, true);
			if (act === "dismiss") {
				// Stopping unloads the dead job, which is what clears its crash.
				failed.delete(name);
				await post("/api/apps/toggle", { name, enabled: false }).catch((err) => toast(err.message, "err"));
				return load(true);
			}
			if (act === "command") {
				editor = editor === name ? null : name;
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
		schedule();
	},
	load,
	show: schedule,
	hide: schedule,
};
