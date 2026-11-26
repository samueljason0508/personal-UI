import { api, busy, confirmClick, esc, matches, post, stat, toast } from "../core.js";

let root;
let ctx;
let rows = [];
let scope = "yours";
let timer;

function render() {
	const q = root.querySelector("[data-filter]").value;
	const mine = rows.filter((r) => !r.system);
	const visible = (scope === "yours" ? mine : rows).filter((r) => matches(q, r.port, r.command, r.argv, r.project ?? ""));
	// One row per process, with every port it listens on.
	const byPid = new Map();
	for (const r of visible) {
		const group = byPid.get(r.pid) ?? { ...r, ports: [] };
		group.ports.push(r.port);
		byPid.set(r.pid, group);
	}
	const groups = [...byPid.values()].sort((a, b) => Math.min(...a.ports) - Math.min(...b.ports));

	root.querySelector("[data-stats]").innerHTML = [
		stat(mine.length, "ports you opened"),
		stat(new Set(mine.map((r) => r.pid)).size, "processes"),
		stat(mine.filter((r) => r.project).length, "from ~/git projects", "good"),
		stat(rows.length - mine.length, "macOS system ports"),
	].join("");

	root.querySelector("[data-list]").innerHTML = groups.length
		? groups.map((g) => `<div class="row">
			<div class="grow">
				<div class="title">${esc(g.command)}
					${g.project ? `<a class="pill info" href="#apps" title="Open in Apps">${esc(g.project)}</a>` : ""}
					${g.self ? '<span class="pill warn">this panel</span>' : ""}
					${g.system ? '<span class="pill">macOS</span>' : ""}
					${g.ports.sort((a, b) => a - b).map((p) => `<a class="pill good mono" href="http://localhost:${p}" target="_blank" rel="noreferrer" title="Open localhost:${p}">:${p}</a>`).join("")}
				</div>
				<div class="sub mono" title="${esc(g.argv)}">PID ${g.pid} · ${esc(g.argv || g.address)}</div>
			</div>
			<div class="actions">
				<button class="btn sm danger" data-kill="${g.pid}" ${g.self ? "disabled title=\"The panel cannot stop itself\"" : ""}>Stop</button>
			</div>
		</div>`).join("")
		: `<div class="empty">${rows.length ? "Nothing matches." : "Nothing is listening."}</div>`;
	ctx.badge(mine.length || "");
}

async function load() {
	rows = await api("/api/ports");
	render();
}

function schedule() {
	clearInterval(timer);
	if (!root.hidden && root.querySelector("[data-auto]").checked) timer = setInterval(() => load().catch(() => {}), 3000);
}

export default {
	id: "ports",
	group: "machine",
	label: "Ports",
	title: "Ports",
	subtitle: "Every TCP port something on this Mac is listening on, and the process behind it.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M5 7h2M5 10h6"/></svg>',
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="stats" data-stats></div>
			<div class="toolbar">
				<input type="search" data-filter placeholder="Filter by port, process, project…" />
				<div class="seg" data-scope><button data-v="yours" class="active">Yours</button><button data-v="all">Include macOS</button></div>
				<div class="spacer"></div>
				<label class="check"><input type="checkbox" data-auto checked /> Live</label>
			</div>
			<div class="card" data-list></div>
			<div class="hint">Stop sends SIGTERM, then SIGKILL after 3 seconds if the process is still there.</div>`;
		root.querySelector("[data-filter]").addEventListener("input", render);
		root.querySelector("[data-scope]").addEventListener("click", (e) => {
			const b = e.target.closest("button");
			if (!b) return;
			scope = b.dataset.v;
			for (const x of root.querySelectorAll("[data-scope] button")) x.classList.toggle("active", x === b);
			render();
		});
		root.querySelector("[data-auto]").addEventListener("change", schedule);
		root.querySelector("[data-list]").addEventListener("click", (e) => {
			const b = e.target.closest("[data-kill]");
			if (!b) return;
			confirmClick(b, "Stop it?", () => busy(b, async () => {
				const res = await post("/api/ports/kill", { pid: Number(b.dataset.kill) });
				toast(`Stopped PID ${b.dataset.kill} (${res.signal})`, "ok");
				await load();
			}));
		});
	},
	load,
	show: schedule,
	hide() {
		clearInterval(timer);
	},
};
