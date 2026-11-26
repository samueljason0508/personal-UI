import { $, api, busy, confirmClick, esc, matches, openDrawer, post, stat, tilde, toast } from "../core.js";

let root;
let ctx;
let data = null;
let scope = "all";

const chipFor = {
	linked: ["on", "Linked to the shared copy. Click to unlink from this app."],
	missing: ["absent", "Not in this app. Click to link the shared copy."],
	broken: ["bad", "Broken link: the folder it points to is gone. Click to remove it."],
	copy: ["warn", "This app has its own separate copy, so edits to the shared one do not reach it."],
	other: ["warn", "Linked to some other folder. Click to remove that link."],
};

const problemsOf = (s) => Object.values(s.apps).filter((v) => v === "broken").length;
/** Apps link.sh covers that are not linked yet, for an enabled skill. */
const unsynced = (s) => s.state === "enabled" ? data.apps.filter((a) => a.synced && s.apps[a.id] === "missing").length : 0;

function chips(s) {
	const omp = s.state === "enabled"
		? `<button class="chip ${s.omp ? "on" : "off"}" data-omp="${s.omp ? "0" : "1"}" title="${s.omp ? "omp loads it. Click to hide it from omp only." : "Hidden from omp by skills.ignoredSkills. Click to load it again."}">omp</button>`
		: "";
	return omp + data.apps.map((a) => {
		const state = s.apps[a.id];
		if (s.state !== "enabled" && state === "missing") return "";
		const [cls, title] = chipFor[state];
		const label = state === "copy" ? `${a.label} · own copy` : state === "broken" ? `${a.label} · broken` : a.label;
		return `<button class="chip ${cls}" data-app="${esc(a.id)}" data-state="${state}" title="${esc(title)}" ${state === "copy" ? "disabled" : ""}>${esc(label)}</button>`;
	}).join("");
}

function item(s) {
	const name = esc(s.name);
	const broken = problemsOf(s);
	const where = s.state === "local" ? data.apps.filter((a) => s.apps[a.id] === "copy").map((a) => a.label) : [];
	return `<div class="row" data-skill="${name}" style="align-items:flex-start">
		<label class="sw" style="margin-top:2px" title="${s.state === "local" ? "Only inside an app folder. Share it to manage it here." : s.state === "enabled" ? "On for every app. Turn off to park it." : "Parked in ~/.agents/skills-disabled. Turn on to share it again."}">
			<input type="checkbox" data-enable ${s.state === "enabled" ? "checked" : ""} ${s.state === "local" ? "disabled" : ""} aria-label="${name} on" /><span></span>
		</label>
		<div class="grow">
			<div class="title">${name}
				${s.state === "disabled" ? '<span class="pill">off</span>' : ""}
				${s.state === "local" && where.length ? `<span class="pill warn">only in ${esc(where.join(", "))}</span>` : ""}
				${s.state === "local" && !where.length ? '<span class="pill bad">only broken links left</span>' : ""}
				${broken && s.state !== "local" ? `<span class="pill bad">${broken} broken link${broken > 1 ? "s" : ""}</span>` : ""}
			</div>
			${s.description ? `<div class="desc">${esc(s.description)}</div>` : ""}
			<div class="chips">${chips(s)}</div>
		</div>
		<div class="actions">
			${s.path ? '<button class="btn sm ghost" data-view>View</button>' : ""}
			${s.state === "local" && s.path ? '<button class="btn sm" data-share title="Move it into ~/.agents/skills and link it into every app">Share</button>' : ""}
			<button class="btn sm danger" data-delete>${s.state === "local" && !s.path ? "Remove links" : "Delete"}</button>
		</div>
	</div>`;
}

function render() {
	if (!data) return;
	const q = $("[data-filter]", root).value;
	const skills = data.skills;
	const brokenTotal = skills.reduce((n, s) => n + problemsOf(s), 0);
	const toLink = skills.reduce((n, s) => n + unsynced(s), 0);
	const visible = skills.filter((s) => {
		if (scope === "on" && s.state !== "enabled") return false;
		if (scope === "off" && s.state === "enabled") return false;
		if (scope === "problems" && !(problemsOf(s) || s.state === "local" || unsynced(s) || Object.values(s.apps).includes("copy"))) return false;
		return matches(q, s.name, s.description);
	});
	$("[data-stats]", root).innerHTML = [
		stat(skills.filter((s) => s.state === "enabled").length, "shared skills", "good"),
		stat(skills.filter((s) => s.state === "disabled").length, "turned off"),
		stat(skills.filter((s) => s.state === "local").length, "outside the hub", skills.some((s) => s.state === "local") ? "warn" : ""),
		stat(brokenTotal, "broken links", brokenTotal ? "bad" : "good"),
	].join("");
	const fix = brokenTotal + toLink;
	const sync = $("[data-sync]", root);
	sync.disabled = !fix;
	sync.textContent = fix ? `Fix ${fix} link${fix > 1 ? "s" : ""}` : "All links in place";
	sync.title = "Does what ~/.agents/link.sh does: links every shared skill into the apps it lists and removes broken links.";
	$("[data-uncovered]", root).innerHTML = data.uncovered.length ? `<div class="callout">
		<div class="grow">${data.uncovered.map((p) => `<code>${esc(tilde(p.dir))}</code>`).join(" ")} ${data.uncovered.length > 1 ? "are" : "is"} not in <code>link.sh</code>, so ${data.uncovered.length > 1 ? "they get" : "it gets"} no shared skills.</div>
		<a class="btn sm" href="#agents">Add on the AGENTS.md page</a></div>` : "";
	$("[data-list]", root).innerHTML = visible.length ? visible.map(item).join("") : '<div class="empty">Nothing matches.</div>';
	ctx.badge(fix || "", brokenTotal ? "bad" : fix ? "warn" : "");
}

async function load(force) {
	if (!force && data) return render();
	data = await api("/api/skills");
	render();
}

async function act(el, path, body, message) {
	await busy(el, async () => {
		await post(path, body);
		if (message) toast(message, "ok");
		data = null;
		await load(true);
	});
}

export default {
	id: "skills",
	group: "agents",
	label: "Skills",
	title: "Skills",
	subtitle: "One shared folder, ~/.agents/skills, linked into every agent app. Switch a skill off to park it everywhere.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 1.8l1.8 3.9 4.2.5-3.1 2.9.8 4.2L8 11.2l-3.7 2.1.8-4.2L2 6.2l4.2-.5z"/></svg>',
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="stats" data-stats></div>
			<div data-uncovered></div>
			<div class="toolbar">
				<input type="search" data-filter placeholder="Filter skills…" />
				<div class="seg" data-scope><button data-v="all" class="active">All</button><button data-v="on">On</button><button data-v="off">Off</button><button data-v="problems">Needs attention</button></div>
				<div class="spacer"></div>
				<button class="btn" data-sync></button>
			</div>
			<div class="card" data-list></div>
			<div class="hint">Each chip is one app. Green reads the shared copy, dashed does not have it, red is a broken link, amber has its own separate copy. omp reads the hub directly; its chip only hides a skill from omp.</div>`;
		$("[data-filter]", root).addEventListener("input", render);
		$("[data-scope]", root).addEventListener("click", (e) => {
			const b = e.target.closest("button");
			if (!b) return;
			scope = b.dataset.v;
			for (const x of root.querySelectorAll("[data-scope] button")) x.classList.toggle("active", x === b);
			render();
		});
		$("[data-sync]", root).addEventListener("click", (e) => busy(e.currentTarget, async () => {
			const { linked, pruned } = await post("/api/skills/sync");
			toast(`Linked ${linked}, removed ${pruned} broken`, "ok");
			data = null;
			await load(true);
		}));
		const list = $("[data-list]", root);
		list.addEventListener("change", (e) => {
			const input = e.target.closest("[data-enable]");
			if (!input) return;
			const name = input.closest("[data-skill]").dataset.skill;
			act(input, "/api/skills/enabled", { name, on: input.checked }, `${name} ${input.checked ? "is shared with every app" : "is parked"}`)
				.then(() => render());
		});
		list.addEventListener("click", async (e) => {
			const row = e.target.closest("[data-skill]");
			if (!row) return;
			const name = row.dataset.skill;
			const target = e.target.closest("button");
			if (!target) return;
			if (target.dataset.omp) return act(target, "/api/skills/omp", { name, on: target.dataset.omp === "1" });
			if (target.dataset.app) {
				return act(target, "/api/skills/app", { name, app: target.dataset.app, on: target.dataset.state === "missing" });
			}
			if (target.hasAttribute("data-share")) return act(target, "/api/skills/share", { name }, `${name} is now shared with every app`);
			if (target.hasAttribute("data-delete")) {
				return confirmClick(target, "Move to Trash?", () => act(target, "/api/skills/delete", { name }, `${name} deleted`));
			}
			if (target.hasAttribute("data-view")) {
				const doc = await api(`/api/skills/read?name=${encodeURIComponent(name)}`).catch((err) => toast(err.message, "err"));
				if (!doc) return;
				const pre = document.createElement("pre");
				pre.textContent = doc.content;
				openDrawer({ title: esc(name), subtitle: tilde(doc.path), body: pre });
			}
		});
	},
	load,
};
