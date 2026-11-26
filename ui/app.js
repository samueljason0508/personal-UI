// Sidebar navigation and page lifecycle. Each page module mounts once into
// its own container and reloads on Refresh; the open page lives in the URL
// hash so a full reload (⌘R) comes back to it.
import { $, esc, toast } from "./core.js";
import ports from "./pages/ports.js";
import apps from "./pages/apps.js";
import env from "./pages/env.js";
import accounts from "./pages/accounts.js";
import agents from "./pages/agents.js";
import skills from "./pages/skills.js";
import mcp from "./pages/mcp.js";

const pages = [apps, ports, env, accounts, agents, skills, mcp];
const groups = { machine: "This Mac", agents: "Agents" };
const containers = new Map();
let current = null;

const nav = $("#nav");
for (const [group, label] of Object.entries(groups)) {
	nav.insertAdjacentHTML("beforeend", `<div class="nav-group">${esc(label)}</div>`);
	for (const page of pages.filter((p) => p.group === group)) {
		nav.insertAdjacentHTML("beforeend", `<button class="nav-item" data-page="${page.id}">
			${page.icon}<span>${esc(page.label)}</span><span class="count" data-count="${page.id}"></span>
		</button>`);
	}
}

for (const page of pages) {
	const root = document.createElement("div");
	root.className = "page";
	root.hidden = true;
	$("#view").append(root);
	containers.set(page.id, root);
	page.mount(root, {
		badge(text, tone = "") {
			const el = nav.querySelector(`[data-count="${page.id}"]`);
			el.textContent = text ?? "";
			el.className = `count ${tone}`;
		},
	});
}

function show(id) {
	const page = pages.find((p) => p.id === id) ?? pages[0];
	if (current === page) return;
	const previous = current;
	for (const [pid, root] of containers) root.hidden = pid !== page.id;
	previous?.hide?.();
	for (const item of nav.querySelectorAll(".nav-item")) item.classList.toggle("active", item.dataset.page === page.id);
	$("#page-title").textContent = page.title;
	$("#page-subtitle").textContent = page.subtitle;
	document.title = `${page.label} · personalui`;
	current = page;
	if (location.hash.slice(1) !== page.id) history.replaceState(null, "", `#${page.id}`);
	$("#view").scrollTop = 0;
	page.show?.();
	page.load(false).catch((e) => toast(e.message, "err"));
}

nav.addEventListener("click", (e) => {
	const item = e.target.closest(".nav-item");
	if (item) show(item.dataset.page);
});
window.addEventListener("hashchange", () => show(location.hash.slice(1)));

$("#reload").addEventListener("click", async () => {
	const button = $("#reload");
	if (current?.confirmRefresh && !current.confirmRefresh()) return;
	button.disabled = true;
	try {
		await current?.load(true);
	} catch (e) {
		toast(e.message, "err");
	} finally {
		button.disabled = false;
	}
});

show(location.hash.slice(1));

// Fill in the sidebar counts for the other pages without making the open page wait.
setTimeout(async () => {
	for (const page of pages) {
		if (page !== current && page.preload !== false) await page.load(false).catch(() => {});
	}
}, 300);
