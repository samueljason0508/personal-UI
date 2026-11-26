import { $, api, busy, esc, post, tilde, toast } from "../core.js";

let root;
let ctx;
let saved = "";
let data = null;

const states = {
	linked: ["good", "Shared", "Reads this file through a link."],
	missing: ["warn", "Not linked", "The app is installed but does not read this file yet."],
	file: ["warn", "Own file", "Has its own separate file. Linking backs it up first."],
	other: ["warn", "Points elsewhere", "Linked to a different file."],
	"no-app": ["", "Not installed", "The app’s folder does not exist."],
};

const dirty = () => data && $("[data-editor]", root).value !== saved;

function markDirty() {
	const d = dirty();
	$("[data-dirty]", root).hidden = !d;
	$("[data-save]", root).disabled = !d;
}

function renderTargets() {
	const pending = data.targets.filter((t) => t.state !== "linked" && t.state !== "no-app").length;
	$("[data-targets]", root).innerHTML = data.targets.map((t) => {
		const [tone, label, title] = states[t.state];
		return `<div class="row tight" title="${esc(title)}"><div class="grow">
			<div class="title" style="font-weight:550">${esc(t.label)}</div>
			<div class="sub mono" title="${esc(t.path)}">${esc(tilde(t.path))}</div>
		</div><span class="pill ${tone}">${label}</span></div>`;
	}).join("");
	const sync = $("[data-sync]", root);
	sync.disabled = !pending;
	sync.textContent = pending ? `Link ${pending} app${pending > 1 ? "s" : ""}` : "All linked";
	$("[data-uncovered]", root).innerHTML = data.uncovered.length ? `<div class="callout" style="margin:14px 0 0;display:grid;gap:8px">
		<div>These profiles are not in <code>link.sh</code>, so they get neither this file nor shared skills.</div>
		${data.uncovered.map((p) => `<div style="display:flex;align-items:center;gap:8px"><span class="grow mono" style="flex:1">${esc(tilde(p.dir))}</span><button class="btn sm" data-cover="${esc(p.dir)}">Add</button></div>`).join("")}
	</div>` : "";
	ctx.badge(pending || data.uncovered.length ? pending + data.uncovered.length : "", "warn");
}

async function load(force) {
	if (!force && data) return;
	data = await api("/api/agents");
	saved = data.content;
	$("[data-editor]", root).value = data.content;
	$("[data-path]", root).textContent = tilde(data.path);
	markDirty();
	renderTargets();
}

async function save() {
	if (!dirty()) return;
	const value = $("[data-editor]", root).value;
	await busy($("[data-save]", root), async () => {
		await api("/api/agents", { method: "PUT", body: value });
		saved = value;
		toast("Saved. Every linked app sees it now.", "ok");
	});
	markDirty();
}

export default {
	id: "agents",
	group: "agents",
	label: "AGENTS.md",
	title: "AGENTS.md",
	subtitle: "One instruction file every agent reads. Edit it here; each app reads it through a link.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2h5.5L12 4.5V14H4z"/><path d="M6 7h4M6 9.5h4M6 12h2"/></svg>',
	confirmRefresh: () => !dirty() || confirm("Discard your unsaved edits?"),
	preload: true,
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="split">
				<div>
					<div class="toolbar">
						<span class="mono muted" data-path></span>
						<span class="pill warn" data-dirty hidden>unsaved</span>
						<div class="spacer"></div>
						<button class="btn primary" data-save disabled>Save <span style="opacity:.6">⌘S</span></button>
					</div>
					<textarea class="editor" data-editor spellcheck="false"></textarea>
				</div>
				<div>
					<div class="section"><h2>Read by</h2>
						<div class="card" data-targets></div>
						<button class="btn" data-sync style="margin-top:10px;width:100%;justify-content:center"></button>
						<div data-uncovered></div>
						<div class="hint">The list of apps comes from <code>~/.agents/link.sh</code>. Linking does what that script does.</div>
					</div>
				</div>
			</div>`;
		const editor = $("[data-editor]", root);
		editor.addEventListener("input", markDirty);
		editor.addEventListener("keydown", (e) => {
			if ((e.metaKey || e.ctrlKey) && e.key === "s") {
				e.preventDefault();
				save();
			}
			if (e.key === "Tab") {
				e.preventDefault();
				document.execCommand("insertText", false, "\t");
			}
		});
		$("[data-save]", root).addEventListener("click", save);
		window.addEventListener("beforeunload", (e) => {
			if (dirty()) e.preventDefault();
		});
		$("[data-sync]", root).addEventListener("click", (e) => busy(e.currentTarget, async () => {
			const { linked } = await post("/api/agents/sync");
			toast(`Linked ${linked} app${linked === 1 ? "" : "s"}`, "ok");
			data = null;
			await load(false);
		}));
		$("[data-uncovered]", root).addEventListener("click", (e) => {
			const b = e.target.closest("[data-cover]");
			if (!b) return;
			busy(b, async () => {
				await post("/api/profiles/cover", { dir: b.dataset.cover });
				toast(`Added ${tilde(b.dataset.cover)} to link.sh and linked it`, "ok");
				data = null;
				await load(false);
			});
		});
	},
	load,
};
