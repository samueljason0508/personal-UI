import { $, ago, api, busy, confirmClick, esc, matches, post, stat, toast } from "../core.js";

let root;
let ctx;
let data = null;
const open = new Set();

const chipTitle = {
	on: "Loaded by this app. Click to turn it off here.",
	off: "Listed but turned off in this app. Click to turn it on.",
	absent: "Not in this app’s config. Click to add it.",
};

function testBlock(s) {
	const t = s.test;
	if (!open.has(s.name)) return "";
	if (!t) return '<div class="detail"><span class="muted">Not tested yet.</span></div>';
	return `<div class="detail">
		<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
			${t.ok ? '<span class="pill good">works</span>' : '<span class="pill bad">failed</span>'}
			${t.server ? `<span class="mono">${esc(t.server)}</span>` : ""}
			<span class="muted">${t.ok ? `${t.tools.length} tool${t.tools.length === 1 ? "" : "s"} · ` : ""}tested ${esc(ago(t.at))}</span>
		</div>
		${t.error ? `<pre class="block">${esc(t.error)}</pre>` : ""}
		${t.tools.length ? `<div class="card">${t.tools.map((tool) => `<div class="row tight"><div class="grow">
			<div class="title mono" style="font-weight:550">${esc(tool.name)}</div>
			${tool.description ? `<div class="sub" title="${esc(tool.description)}">${esc(tool.description)}</div>` : ""}
		</div></div>`).join("")}</div>` : ""}
	</div>`;
}

function item(s) {
	const name = esc(s.name);
	const differs = s.differs.map((id) => data.apps.find((a) => a.id === id)?.label ?? id);
	const on = data.apps.filter((a) => s.clients[a.id] === "on").length;
	return `<div class="item" data-server="${name}">
		<div class="row" style="align-items:flex-start">
			<div class="grow">
				<div class="title">${name}
					<span class="pill">${s.kind === "url" ? "HTTP" : "command"}</span>
					${s.test ? (s.test.ok ? `<span class="pill good">${s.test.tools.length} tools</span>` : '<span class="pill bad">test failed</span>') : ""}
					${s.problem ? `<span class="pill warn" title="${esc(s.problem)}">${esc(s.problem)}</span>` : ""}
					${differs.length ? `<span class="pill warn" title="These apps define ${name} with a different command or URL">differs in ${esc(differs.join(", "))}</span>` : ""}
				</div>
				<div class="sub mono" title="${esc(s.target)}">${esc(s.target)}${s.envKeys.length ? ` <span class="muted">· ${s.kind === "url" ? "headers" : "env"} ${esc(s.envKeys.join(", "))}</span>` : ""}</div>
				<div class="chips">${data.apps.map((a) => {
					const state = s.clients[a.id];
					const last = state === "on" && on === 1;
					return `<button class="chip ${state}" data-client="${a.id}" data-state="${state}"
						title="${esc(last && a.id !== "omp" ? "The only app with this server. Use Delete to remove it." : chipTitle[state])}${a.installed ? "" : " (app not installed)"}">${esc(a.label)}</button>`;
				}).join("")}</div>
			</div>
			<div class="actions">
				<button class="btn sm" data-test>${open.has(s.name) && s.test ? "Test again" : "Test"}</button>
				${s.test && !open.has(s.name) ? '<button class="btn sm ghost" data-show>Details</button>' : ""}
				${open.has(s.name) ? '<button class="btn sm ghost" data-hide>Hide</button>' : ""}
				<button class="btn sm danger" data-delete>Delete</button>
			</div>
		</div>${testBlock(s)}
	</div>`;
}

function render() {
	if (!data) return;
	const q = $("[data-filter]", root).value;
	const servers = data.servers.filter((s) => matches(q, s.name, s.target));
	const broken = data.servers.filter((s) => s.problem || s.test?.ok === false).length;
	$("[data-stats]", root).innerHTML = [
		stat(data.servers.length, "servers"),
		stat(data.apps.filter((a) => a.installed).length, "apps with MCP config"),
		stat(data.servers.filter((s) => data.apps.every((a) => !a.installed || s.clients[a.id] === "on")).length, "in every app", "good"),
		stat(broken, "with a problem", broken ? "warn" : "good"),
	].join("");
	$("[data-list]", root).innerHTML = servers.length ? servers.map(item).join("") : '<div class="empty">No MCP servers.</div>';
	$("[data-apps]", root).innerHTML = data.apps.map((a) =>
		`<label class="check"><input type="checkbox" name="client" value="${a.id}" ${a.installed ? "checked" : ""} /> ${esc(a.label)}</label>`).join("");
	ctx.badge(broken || "", broken ? "warn" : "");
}

async function load(force) {
	if (!force && data) return render();
	data = await api("/api/mcp");
	render();
}

async function reload() {
	data = null;
	await load(true);
}

export default {
	id: "mcp",
	group: "agents",
	label: "MCP servers",
	title: "MCP servers",
	subtitle: "Every MCP server any agent app knows about, and which apps load it. Each app keeps its own config; changes go straight into it.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 2v3M10 2v3M4.5 5h7v3a3.5 3.5 0 0 1-7 0zM8 11.5V14"/></svg>',
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="stats" data-stats></div>
			<div class="toolbar">
				<input type="search" data-filter placeholder="Filter servers…" />
				<div class="spacer"></div>
				<button class="btn primary" data-add-toggle>Add server</button>
			</div>
			<div class="card" data-add hidden style="margin-bottom:14px"><form class="form" data-form>
				<label class="field">Name <input type="text" name="name" required placeholder="github" autocomplete="off" /></label>
				<label class="field">Command or URL <input type="text" name="target" required placeholder="npx -y @modelcontextprotocol/server-github   or   https://example.com/mcp" autocomplete="off" /></label>
				<label class="field">Environment variables, or headers for a URL <textarea name="env" rows="3" placeholder="GITHUB_TOKEN=…"></textarea></label>
				<div class="field" style="display:grid;gap:6px"><span class="muted" style="font-size:12.5px;font-weight:500">Add to</span><div style="display:flex;gap:14px;flex-wrap:wrap" data-apps></div></div>
				<div class="row-actions"><button class="btn primary" type="submit">Add</button><button class="btn ghost" type="button" data-add-toggle>Cancel</button></div>
			</form></div>
			<div class="card" data-list></div>
			<div class="hint">Each chip is one app. Green loads the server, grey lists it but has it off, dashed does not have it. Test starts the server the way an app would and lists its tools.</div>`;
		$("[data-filter]", root).addEventListener("input", render);
		for (const b of root.querySelectorAll("[data-add-toggle]")) {
			b.addEventListener("click", () => {
				const card = $("[data-add]", root);
				card.hidden = !card.hidden;
				if (!card.hidden) $("input[name=name]", card).focus();
			});
		}
		$("[data-form]", root).addEventListener("submit", (e) => {
			e.preventDefault();
			const form = e.currentTarget;
			const fd = new FormData(form);
			busy($("button[type=submit]", form), async () => {
				await post("/api/mcp/add", { name: fd.get("name"), target: fd.get("target"), env: fd.get("env"), clients: fd.getAll("client") });
				toast(`Added ${fd.get("name")}`, "ok");
				form.reset();
				$("[data-add]", root).hidden = true;
				await reload();
			});
		});
		$("[data-list]", root).addEventListener("click", (e) => {
			const item = e.target.closest("[data-server]");
			const b = e.target.closest("button");
			if (!item || !b) return;
			const name = item.dataset.server;
			if (b.dataset.client) {
				return busy(b, async () => {
					await post("/api/mcp/client", { name, client: b.dataset.client, on: b.dataset.state !== "on" });
					await reload();
				});
			}
			if (b.hasAttribute("data-test")) {
				return busy(b, async () => {
					b.textContent = "Testing…";
					const result = await post("/api/mcp/test", { name });
					open.add(name);
					toast(result.ok ? `${name} works: ${result.tools.length} tools` : `${name} failed`, result.ok ? "ok" : "err");
					await reload();
				});
			}
			if (b.hasAttribute("data-show")) open.add(name);
			if (b.hasAttribute("data-hide")) open.delete(name);
			if (b.hasAttribute("data-show") || b.hasAttribute("data-hide")) return render();
			if (b.hasAttribute("data-delete")) {
				return confirmClick(b, "Remove from every app?", () => busy(b, async () => {
					await post("/api/mcp/delete", { name });
					toast(`Deleted ${name}`, "ok");
					await reload();
				}));
			}
		});
	},
	load,
};
