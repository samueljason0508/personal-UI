import { $, api, esc, matches, post, stat, tilde, toast } from "../core.js";

let root;
let ctx;
let view = "vars";
const data = {};
const revealed = new Map();

const endpoints = {
	vars: "/api/env/global", path: "/api/env/global", runtimes: "/api/env/runtimes",
	packages: "/api/env/packages", projects: "/api/env/projects",
};
const hints = {
	vars: "What a new terminal gets. “Set in” is the startup file line that sets it; inherited ones come from macOS.",
	path: "Searched top to bottom; the first folder holding a command wins.",
	runtimes: "What runs when you type the name in a terminal, and who installed it.",
	packages: "What each package manager has installed. Homebrew’s outdated flags come from its last update.",
	projects: "Each project’s virtualenv, env files (names only until you reveal one), and version requirements checked against what is installed.",
};

const q = () => $("[data-filter]", root).value;

function revealButton(id) {
	return `<button class="btn sm ghost" data-reveal="${esc(id)}">${revealed.has(id) ? "Hide" : "Reveal"}</button>`;
}

function renderVars(g) {
	const rows = g.vars.filter((v) => matches(q(), v.name, v.value ?? "", v.source ?? ""));
	return `<div class="stats">${stat(g.vars.length, "variables")}${stat(g.vars.filter((v) => v.secret).length, "secrets, hidden")}</div>
		<div class="card">${rows.map((v) => {
			const id = `g:${v.name}`;
			const value = v.secret ? (revealed.get(id) ?? "••••••••••") : v.value;
			return `<div class="row tight"><div class="grow">
				<div class="title mono">${esc(v.name)} ${v.secret ? '<span class="pill warn">secret</span>' : ""}
					${v.source ? `<span class="pill info mono">${esc(v.source)}</span>` : '<span class="pill" title="Not set in a shell startup file">inherited</span>'}</div>
				<div class="sub mono" title="${esc(value)}">${esc(value) || "&nbsp;"}</div>
			</div>${v.secret ? revealButton(id) : ""}</div>`;
		}).join("") || '<div class="empty">Nothing matches.</div>'}</div>`;
}

function renderPath(g) {
	const rows = g.path.map((p, i) => ({ ...p, i: i + 1 })).filter((p) => matches(q(), p.dir, p.source ?? "", p.shadowed.join(" ")));
	const missing = g.path.filter((p) => !p.exists).length;
	const dupes = g.path.filter((p) => p.duplicate).length;
	return `<div class="stats">${stat(g.path.length, "folders")}${stat(dupes, "duplicates", dupes ? "warn" : "good")}${stat(missing, "don’t exist", missing ? "warn" : "good")}</div>
		<div class="card">${rows.map((p) => `<div class="row tight">
			<span class="muted mono" style="width:22px;text-align:right">${p.i}</span>
			<div class="grow">
				<div class="title mono">${esc(tilde(p.dir))}
					${!p.exists ? '<span class="pill warn" title="This folder does not exist, so the entry does nothing">missing</span>' : ""}
					${p.duplicate ? '<span class="pill warn" title="Already listed above; this one never wins">duplicate</span>' : ""}
					${p.shadowed.length ? `<span class="pill" title="${esc(p.shadowed.join(", "))}">hides ${p.shadowed.length} later commands</span>` : ""}</div>
				<div class="sub">${p.source ? `Added in <span class="mono">${esc(p.source)}</span>` : "Source not found in startup files"}</div>
			</div></div>`).join("") || '<div class="empty">Nothing matches.</div>'}</div>`;
}

function renderRuntimes(list) {
	const rows = list.filter((r) => matches(q(), r.name, r.version ?? "", r.manager ?? "", r.path ?? ""));
	return `<div class="card">${rows.map((r) => `<div class="row tight"><div class="grow">
		<div class="title"><span class="mono">${esc(r.name)}</span>
			${r.path ? `<span class="pill info">${esc(r.manager)}</span>` : '<span class="pill">not installed</span>'}
			${r.others.length ? `<span class="pill warn" title="${esc(r.others.map(tilde).join("\n"))}">${r.others.length} other cop${r.others.length > 1 ? "ies" : "y"} on PATH</span>` : ""}</div>
		${r.path ? `<div class="sub mono" title="${esc(r.real ?? r.path)}">${esc(r.version ?? "")} · ${esc(tilde(r.path))}${r.real ? ` → ${esc(tilde(r.real))}` : ""}</div>` : ""}
	</div></div>`).join("") || '<div class="empty">Nothing matches.</div>'}</div>`;
}

function renderPackages(groups) {
	const deps = $("[data-deps]", root).checked;
	const out = groups.map((g) => {
		const shown = g.packages.filter((p) => (deps || !p.dependency) && matches(q(), g.manager, p.name, p.version));
		if (!shown.length && !g.error && q()) return "";
		const outdated = g.packages.filter((p) => p.outdated).length;
		return `<div class="section"><h2>${esc(g.manager)} <span class="muted">${g.packages.length}${outdated ? ` · ${outdated} outdated` : ""}</span></h2>
			<div class="card">${g.error ? `<div class="row tight"><div class="sub">${esc(g.error)}</div></div>` : shown.map((p) => `<div class="row tight">
				<div class="grow"><div class="title"><span class="mono">${esc(p.name)}</span>${p.outdated ? '<span class="pill warn">update available</span>' : ""}${p.dependency ? '<span class="pill">dependency</span>' : ""}</div></div>
				<span class="mono muted">${esc(p.version)}</span></div>`).join("") || '<div class="empty">Nothing installed.</div>'}</div></div>`;
	}).join("");
	return out || '<div class="empty">Nothing matches.</div>';
}

function renderProjects(list) {
	const withEnv = list.filter((p) => p.venv || p.envFiles.length || p.pins.length);
	const rows = withEnv.filter((p) => matches(q(), p.name, ...p.envFiles.map((f) => `${f.file} ${f.keys.map((k) => k.name).join(" ")}`), ...p.pins.map((x) => x.tool)));
	const bad = withEnv.filter((p) => p.pins.some((x) => x.ok === false)).length;
	return `<div class="stats">${stat(withEnv.length, "projects with an environment")}${stat(bad, "version mismatches", bad ? "bad" : "good")}</div>
		<div class="card">${rows.map((p) => {
			const pins = p.pins.map((x) => `<div style="display:flex;gap:8px;align-items:center;margin-top:6px;font-size:12.5px">
				${x.ok === true ? '<span class="pill good">ok</span>' : x.ok === false ? '<span class="pill bad">mismatch</span>' : '<span class="pill">unchecked</span>'}
				<span class="mono">${esc(x.tool)} ${esc(x.want)}</span><span class="muted">from ${esc(x.file)} · have ${esc(x.have ?? "none")}</span></div>`).join("");
			const files = p.envFiles.map((f) => `<div class="chips"><span class="muted mono" style="font-size:12px;align-self:center">${esc(f.file)}</span>${f.keys.map((k) => {
				const id = `p:${p.name}\n${f.file}\n${k.name}`;
				const shown = revealed.get(id);
				return `<button class="chip ${k.secret ? "warn" : "off"}" data-reveal="${esc(id)}" title="Click to ${shown === undefined ? "reveal" : "hide"} the value">${esc(k.name)}${shown === undefined ? "" : `=${esc(shown)}`}</button>`;
			}).join("") || '<span class="muted">empty</span>'}</div>`).join("");
			return `<div class="row"><div class="grow">
				<div class="title">${esc(p.name)} ${p.venv ? `<span class="pill info">${esc(p.venv.dir)} · Python ${esc(p.venv.python ?? "?")}</span>` : ""}</div>${pins}${files}
			</div></div>`;
		}).join("") || '<div class="empty">Nothing matches.</div>'}</div>
		${list.length - withEnv.length ? `<div class="hint">${list.length - withEnv.length} folders have no virtualenv, env file or version requirement.</div>` : ""}`;
}

function render() {
	const d = data[endpoints[view]];
	$("[data-hint]", root).textContent = hints[view];
	$("[data-deps-wrap]", root).hidden = view !== "packages";
	if (!d) {
		$("[data-body]", root).innerHTML = '<div class="card"><div class="empty">Loading…</div></div>';
		return;
	}
	$("[data-body]", root).innerHTML = { vars: renderVars, path: renderPath, runtimes: renderRuntimes, packages: renderPackages, projects: renderProjects }[view](d);
}

async function load(force) {
	const v = view;
	const endpoint = endpoints[v];
	if (force) {
		revealed.clear();
		for (const key of Object.keys(data)) delete data[key];
	}
	if (data[endpoint]) return render();
	render();
	data[endpoint] = await api(`${endpoint}${force ? "?refresh=1" : ""}`);
	if (endpoint === "/api/env/global") {
		const problems = data[endpoint].path.filter((p) => p.duplicate).length;
		ctx.badge(problems ? `${problems}` : "", problems ? "warn" : "");
	}
	if (v === view) render();
}

export default {
	id: "env",
	group: "machine",
	label: "Environment",
	title: "Environment",
	subtitle: "Your shell variables, PATH, runtimes, installed packages and each project’s setup.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 4l3 3-3 3M8 11h5"/></svg>',
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="toolbar">
				<div class="seg" data-views>
					<button data-v="vars" class="active">Variables</button><button data-v="path">PATH</button><button data-v="runtimes">Runtimes</button><button data-v="packages">Packages</button><button data-v="projects">Projects</button>
				</div>
				<input type="search" data-filter placeholder="Filter…" />
				<label class="check" data-deps-wrap hidden><input type="checkbox" data-deps /> Show dependencies</label>
			</div>
			<div data-body></div>
			<div class="hint" data-hint></div>`;
		$("[data-views]", root).addEventListener("click", (e) => {
			const b = e.target.closest("button");
			if (!b) return;
			view = b.dataset.v;
			for (const x of root.querySelectorAll("[data-views] button")) x.classList.toggle("active", x === b);
			load(false).catch((err) => toast(err.message, "err"));
		});
		$("[data-filter]", root).addEventListener("input", render);
		$("[data-deps]", root).addEventListener("change", render);
		$("[data-body]", root).addEventListener("click", async (e) => {
			const b = e.target.closest("[data-reveal]");
			if (!b) return;
			const id = b.dataset.reveal;
			if (revealed.has(id)) {
				revealed.delete(id);
				return render();
			}
			const [scope, ...rest] = id.split(":");
			const [project, file, key] = scope === "p" ? rest.join(":").split("\n") : [undefined, undefined, rest.join(":")];
			try {
				const { value } = await post("/api/env/reveal", { project, file, key });
				revealed.set(id, value);
				render();
			} catch (err) {
				toast(err.message, "err");
			}
		});
	},
	load,
};
