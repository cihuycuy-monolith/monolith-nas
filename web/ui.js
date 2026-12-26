// Pembantu bersama. Semua teks masuk lewat textContent, tidak pernah innerHTML.
export function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
  return e;
}

const paths = {
  folder: "M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  file: "M6 3h8l5 5v13H6Z M14 3v5h5",
  photo: "M4 4h16v16H4Z M4 16l5-5 4 4 3-3 4 4 M15 8h.01",
  video: "M4 4h16v16H4Z M8 4v16 M16 4v16 M4 9h4 M4 15h4 M16 9h4 M16 15h4",
  music: "M9 18V5l11-2v13 M9 18a3 3 0 1 1-6 0a3 3 0 0 1 6 0 M20 16a3 3 0 1 1-6 0a3 3 0 0 1 6 0",
  share: "M18 8a3 3 0 1 0-3-3 M6 15a3 3 0 1 0 0-6a3 3 0 0 0 0 6 M18 22a3 3 0 1 0 0-6a3 3 0 0 0 0 6 M8.6 10.5l6.8-4 M8.6 13.5l6.8 4",
  store: "M4 9l1-5h14l1 5 M4 9v11h16V9 M4 9h16 M9 20v-6h6v6",
  disk: "M3 13h18v6H3Z M3 13l3-8h12l3 8 M7 16h.01 M11 16h.01",
  pulse: "M3 12h4l3-8 4 16 3-8h4",
  gear: "M12 15a3 3 0 1 0 0-6a3 3 0 0 0 0 6 M12 2v3 M12 19v3 M2 12h3 M19 12h3 M5 5l2 2 M17 17l2 2 M5 19l2-2 M17 7l2-2",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v5 M14 11v5",
  grid: "M4 4h6v6H4Z M14 4h6v6h-6Z M4 14h6v6H4Z M14 14h6v6h-6Z",
  panel: "M4 4h16v16H4Z M15 4v16",
};
export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", paths[name] || paths.file);
  svg.append(p);
  return svg;
}

export const size = n => { const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? 1 : 0) + " " + u[i]; };
export const q = encodeURIComponent;
export const viewURL = p => "/api/files/view?path=" + q(p);
export const downloadURL = p => "/api/files/download?path=" + q(p);

export let onUnauthorized = () => {};
export const setUnauthorized = f => { onUnauthorized = f; };

export async function api(method, url, body, raw) {
  const res = await fetch(url, { method, headers: { "X-MonolithOS": "1" }, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== "/api/login") onUnauthorized();
  if (!res.ok) throw new Error(data.error || "Gagal (" + res.status + ")");
  return data;
}

export function toast(text) {
  let box = document.getElementById("toasts");
  if (!box) document.body.append(box = el("div", { id: "toasts", role: "status", ariaLive: "polite" }));
  const t = el("div", { className: "toast", textContent: text });
  box.append(t);
  setTimeout(() => t.remove(), 6000);
}
export async function act(fn) { try { await fn(); } catch (e) { toast(e.message); } }
export const button = (text, onclick, cls = "") => el("button", { type: "button", textContent: text, className: cls, onclick: e => { e.stopPropagation(); act(onclick); } });
export function iconButton(name, label, onclick, cls = "") {
  const b = button("", onclick, "ib " + cls);
  b.title = b.ariaLabel = label;
  b.append(icon(name));
  return b;
}
export const input = (label, type = "text", props = {}) => el("input", { placeholder: label, type, ariaLabel: label, ...props });
export function form(fields, label, submit) {
  const f = el("form", { className: "row" }, fields, el("button", { textContent: label, className: "primary" }));
  f.onsubmit = e => { e.preventDefault(); act(submit); };
  return f;
}

export function modal(title, ...content) {
  const d = el("dialog", { className: "modal glass" });
  d.append(el("div", { className: "row between" }, el("strong", { textContent: title }), button("Tutup", () => d.close())), ...content);
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
  return d;
}

export function menu(x, y, items) {
  document.querySelector(".menu")?.remove();
  const m = el("div", { className: "menu glass" }, items.map(([label, fn]) => button(label, async () => { m.remove(); await fn(); })));
  document.body.append(m);
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 8) + "px";
  m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + "px";
  setTimeout(() => addEventListener("click", () => m.remove(), { once: true }));
}

export const store = {
  get(k, d) { try { return localStorage.getItem("monolithos." + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("monolithos." + k, v); } catch { /* preferensi saja */ } },
};

// Unggahan memakai XHR karena fetch tidak melaporkan progres.
export const transfers = [];
export function upload(path, blob) {
  const t = { name: path, done: 0, total: blob.size, state: "berjalan" };
  transfers.unshift(t);
  transfers.length = Math.min(transfers.length, 30);
  const changed = () => dispatchEvent(new Event("transfers"));
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", "/api/files/upload?path=" + q(path));
    x.setRequestHeader("X-MonolithOS", "1");
    x.upload.onprogress = e => { t.done = e.loaded; changed(); };
    const fail = msg => { t.state = msg; changed(); reject(new Error(msg)); };
    x.onload = () => {
      if (x.status === 401) onUnauthorized();
      if (x.status !== 201) { let m = "Unggah gagal"; try { m = JSON.parse(x.responseText).error || m; } catch { /* bukan JSON */ } return fail(m); }
      t.done = t.total; t.state = "selesai"; changed(); resolve();
    };
    x.onerror = () => fail("Koneksi terputus");
    x.send(blob);
    changed();
  });
}
