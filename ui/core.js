// Shared helpers for every page: requests, escaping, toasts, the two-click
// confirm pattern, the side drawer, and small formatting functions.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export async function api(path, options) {
	const res = await fetch(path, options);
	const text = await res.text();
	let data = {};
	try {
		data = text ? JSON.parse(text) : {};
	} catch {
		throw new Error(text || res.statusText);
	}
	if (!res.ok || data.error) throw new Error(data.error ?? res.statusText);
	return data;
}

export function post(path, body) {
	return api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
}

export const esc = (s) =>
	String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const tilde = (p) => String(p ?? "").replace(/^\/Users\/[^/]+/, "~");

export function toast(message, kind = "") {
	const el = document.createElement("div");
	el.className = `toast ${kind}`;
	el.textContent = message;
	$("#toasts").append(el);
	setTimeout(() => el.remove(), kind === "err" ? 6000 : 3000);
}

/**
 * Destructive buttons ask once: the first click turns the button red with a
 * question, a second click within 3s runs the action. A modal would block the
 * page for no benefit.
 */
export function confirmClick(button, question, action) {
	if (button.dataset.armed === "1") {
		clearTimeout(Number(button.dataset.armTimer));
		button.dataset.armed = "0";
		button.classList.remove("armed");
		button.textContent = button.dataset.label;
		return action();
	}
	button.dataset.label = button.textContent;
	button.dataset.armed = "1";
	button.classList.add("armed");
	button.textContent = question;
	button.dataset.armTimer = String(setTimeout(() => {
		button.dataset.armed = "0";
		button.classList.remove("armed");
		button.textContent = button.dataset.label;
	}, 3000));
}

/** Run a request for a control, showing it busy and reporting failure as a toast. */
export async function busy(el, work) {
	el.classList.add("busy");
	if ("disabled" in el) el.disabled = true;
	try {
		return await work();
	} catch (e) {
		toast(e.message, "err");
		return undefined;
	} finally {
		el.classList.remove("busy");
		if ("disabled" in el) el.disabled = false;
	}
}

/** Side panel for reading something long. `actions` are extra header buttons; returns the drawer element. */
export function openDrawer({ title, subtitle = "", body, actions = [], wide = false }) {
	closeDrawer();
	const backdrop = document.createElement("div");
	backdrop.className = "drawer-backdrop";
	const drawer = document.createElement("div");
	drawer.className = `drawer${wide ? " wide" : ""}`;
	drawer.innerHTML = `<header><div class="grow"><div class="title">${title}</div>
		<div class="muted mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" data-subtitle>${esc(subtitle)}</div></div>
		<span data-actions style="display:flex;gap:6px"></span>
		<button class="btn ghost" data-close>Close</button></header><div class="body"></div>`;
	$(".body", drawer).append(body);
	$("[data-actions]", drawer).append(...actions);
	backdrop.addEventListener("click", closeDrawer);
	$("[data-close]", drawer).addEventListener("click", closeDrawer);
	document.body.append(backdrop, drawer);
	return drawer;
}

export function closeDrawer() {
	$$(".drawer, .drawer-backdrop").forEach((el) => el.remove());
}
document.addEventListener("keydown", (e) => {
	if (e.key === "Escape") closeDrawer();
});

export function ago(ms) {
	if (!ms) return "";
	const s = Math.round((Date.now() - ms) / 1000);
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.round(s / 60)}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
}

export function until(ms) {
	if (!ms) return "";
	const m = Math.round((ms - Date.now()) / 60000);
	if (m <= 0) return "now";
	if (m < 60) return `in ${m}m`;
	if (m < 1440) return `in ${Math.floor(m / 60)}h ${m % 60}m`;
	return `in ${Math.round(m / 1440)}d`;
}

/** Text filter shared by the search boxes: every word must appear somewhere. */
export function matches(query, ...parts) {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return true;
	const hay = parts.join(" ").toLowerCase();
	return words.every((w) => hay.includes(w));
}

export function stat(n, label, tone = "") {
	return `<div class="stat ${tone}"><div class="n">${esc(n)}</div><div class="l">${esc(label)}</div></div>`;
}
