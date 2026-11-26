import { $, ago, api, esc, matches, stat, toast, until } from "../core.js";

let root;
let ctx;
let accounts = [];

const providers = {
	claude: { title: "Claude", note: "Claude Code profiles and omp’s Anthropic logins" },
	codex: { title: "Codex", note: "ChatGPT logins used by Codex profiles and omp" },
	gemini: { title: "Gemini", note: "Gemini CLI profiles" },
};

/** What to type to sign a login back in. */
function fixFor(account, login) {
	if (login.where === "omp") return { text: "In omp, run /login", copy: "/login" };
	if (account.provider === "codex") return { text: `Run ${login.command} login`, copy: `${login.command} login` };
	if (account.provider === "claude") return { text: `Run ${login.command}, then /login`, copy: login.command };
	return { text: `Add the API key to the Keychain item named in ~/.zshrc`, copy: null };
}

function meter(u) {
	// A reading taken before the window reset says nothing about now.
	const stale = u.resetsAt && u.resetsAt < Date.now();
	const pct = stale ? 0 : Math.round(u.used * 100);
	const tone = pct >= 90 ? "bad" : pct >= 70 ? "warn" : "";
	return `<div class="meter">
		<div class="top"><span>${esc(u.label.replace(/^Claude /, ""))}</span>${stale
			? '<span class="muted">reset since last reading</span>'
			: `<span>${pct}% used <span class="muted">${u.resetsAt ? `· resets ${until(u.resetsAt)}` : ""}</span></span>`}</div>
		<div class="bar"><span class="${tone}" style="width:${Math.max(pct, 1)}%"></span></div>
	</div>`;
}

/** omp keeps old rows after a re-login; a dead one beside a working one is clutter, not a problem. */
const isLeftover = (a, l) => l.where === "omp" && l.status !== "ok" && a.logins.some((o) => o.where === "omp" && o.status === "ok");
const needsLogin = (a) => a.logins.some((l) => l.status !== "ok" && !isLeftover(a, l));

function card(a) {
	const ok = a.logins.filter((l) => l.status === "ok");
	const broken = a.logins.filter((l) => l.status !== "ok" && !isLeftover(a, l));
	const leftovers = a.logins.filter((l) => isLeftover(a, l)).length;
	const usedBy = ok.map((l) => `<span class="pill good mono" title="${esc(l.dir ?? "omp’s account store")}">${esc(l.command)}</span>`).join("");
	const problems = broken.map((l) => {
		const fix = fixFor(a, l);
		return `<div style="display:flex;gap:8px;align-items:center;margin-top:8px;font-size:12.5px;flex-wrap:wrap">
			<span class="pill bad mono">${esc(l.command)}</span>
			<span>${esc(l.status === "signed-out" ? "Not signed in" : l.problem ?? "Login no longer works")}</span>
			<span class="muted">· ${esc(fix.text)}</span>
			${fix.copy ? `<button class="btn sm ghost" data-copy="${esc(fix.copy)}">Copy</button>` : ""}
		</div>`;
	}).join("");
	const newest = Math.max(0, ...a.usage.map((u) => u.at));
	return `<div class="row" style="align-items:flex-start"><div class="grow">
		<div class="title">${esc(a.email ?? (a.logins.every((l) => l.status === "signed-out") ? "Not signed in" : "Unknown account"))}
			${leftovers ? `<span class="pill" title="omp still has ${leftovers} expired login${leftovers > 1 ? "s" : ""} for this account next to the working one; it uses the working one">+${leftovers} old omp login${leftovers > 1 ? "s" : ""}</span>` : ""}
			${a.name ? `<span class="muted" style="font-weight:500">${esc(a.name)}</span>` : ""}
			${a.plan ? `<span class="pill info">${esc(a.plan)}</span>` : ""}
		</div>
		${ok.length ? `<div class="chips" style="align-items:center"><span class="muted" style="font-size:12px">Signed in for</span>${usedBy}</div>` : ""}
		${problems}
		${a.usage.length ? `<div class="meters">${a.usage.map(meter).join("")}</div><div class="muted" style="font-size:11.5px;margin-top:6px">Usage as of ${esc(ago(newest))}</div>` : ""}
	</div></div>`;
}

function render() {
	const q = $("[data-filter]", root).value;
	const needs = accounts.filter(needsLogin);
	const hot = accounts.filter((a) => a.usage.some((u) => u.used >= 0.8 && !(u.resetsAt && u.resetsAt < Date.now())));
	$("[data-stats]", root).innerHTML = [
		stat(accounts.filter((a) => a.email).length, "accounts"),
		stat(accounts.reduce((n, a) => n + a.logins.filter((l) => l.status === "ok").length, 0), "working logins", "good"),
		stat(needs.length, "need signing in again", needs.length ? "bad" : "good"),
		stat(hot.length, "near a usage limit", hot.length ? "warn" : ""),
	].join("");
	$("[data-body]", root).innerHTML = Object.entries(providers).map(([id, p]) => {
		const list = accounts.filter((a) => a.provider === id && matches(q, a.email ?? "", a.plan ?? "", ...a.logins.map((l) => l.command)));
		if (!list.length) return "";
		return `<div class="section"><h2>${esc(p.title)} <span class="muted">${list.length} · ${esc(p.note)}</span></h2>
			<div class="card">${list.map(card).join("")}</div></div>`;
	}).join("") || '<div class="empty">Nothing matches.</div>';
	ctx.badge(needs.length || "", needs.length ? "bad" : "");
}

async function load() {
	accounts = await api("/api/accounts");
	render();
}

export default {
	id: "accounts",
	group: "agents",
	label: "Accounts",
	title: "Accounts",
	subtitle: "Every Claude, Codex and Gemini login on this Mac, which commands use it, and how much of its limit is left.",
	icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.8-2.4 2.7-3.5 5-3.5s4.2 1.1 5 3.5"/></svg>',
	mount(el, c) {
		root = el;
		ctx = c;
		root.innerHTML = `
			<div class="stats" data-stats></div>
			<div class="toolbar"><input type="search" data-filter placeholder="Filter by email, plan, command…" /></div>
			<div data-body></div>
			<div class="hint">Profiles come from the <code>claude2</code>, <code>codex2</code>… functions in <code>~/.zshrc</code>; omp’s logins come from its own account store. Login tokens never leave this Mac’s files and are not shown here.</div>`;
		$("[data-filter]", root).addEventListener("input", render);
		$("[data-body]", root).addEventListener("click", async (e) => {
			const b = e.target.closest("[data-copy]");
			if (!b) return;
			await navigator.clipboard.writeText(b.dataset.copy).then(
				() => toast(`Copied: ${b.dataset.copy}`, "ok"),
				() => toast("Copy failed", "err"),
			);
		});
	},
	load,
};
