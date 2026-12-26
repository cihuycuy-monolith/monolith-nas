import { el, icon, api, act, button, iconButton, input, form, menu, size, toast, transfers, setUnauthorized } from "./ui.js";
import { finder, recycle, library } from "./finder.js";
import { appCenter, storage, shares, activity, settings, applyPrefs } from "./system.js";

const root = document.getElementById("root");
const apps = {
  finder: ["Finder", "folder", finder], photos: ["Foto", "photo", library("image")], videos: ["Video", "video", library("video")],
  music: ["Musik", "music", library("audio")], shares: ["Berbagi", "share", shares], store: ["App Center", "store", appCenter],
  storage: ["Penyimpanan", "disk", storage], activity: ["Aktivitas", "pulse", activity], settings: ["Pengaturan", "gear", settings],
  trash: ["Recycle Bin", "trash", recycle],
};
const windows = new Map();
let session, z = 10, layer, appName, dock, timers = [];

function focus(id) {
  const w = windows.get(id);
  w.node.hidden = false;
  w.node.style.zIndex = ++z;
  appName.textContent = apps[id][0];
  markDock();
}
function markDock() {
  for (const b of dock.querySelectorAll("[data-app]")) b.classList.toggle("running", windows.has(b.dataset.app));
}
function close(id) {
  const w = windows.get(id);
  clearInterval(w.timer);
  w.node.remove();
  windows.delete(id);
  appName.textContent = "Desktop";
  markDock();
}

function open(id, arg) {
  document.querySelector(".launcher")?.remove();
  if (windows.has(id) && arg !== undefined) close(id);
  if (windows.has(id)) { focus(id); const w = windows.get(id); if (w.refresh) act(w.refresh); return; }
  const [title, , render] = apps[id];
  const body = el("div", { className: "body" });
  const bar = el("header", { className: "titlebar" },
    el("div", { className: "lights" }, button("✕", () => close(id), "light-close"), button("–", () => { node.hidden = true; }, "light-min"),
      button("▢", () => { node.classList.toggle("max"); }, "light-max")),
    el("span", { textContent: title }));
  const node = el("section", { className: "window glass", ariaLabel: title }, bar, body);
  const w = { node, arg };
  const n = windows.size % 6;
  node.style.left = 130 + n * 28 + "px";
  node.style.top = 56 + n * 24 + "px";
  node.addEventListener("pointerdown", () => { if (node.style.zIndex != z) focus(id); });
  bar.ondblclick = () => node.classList.toggle("max");
  bar.onpointerdown = e => {
    if (e.target.closest("button") || node.classList.contains("max") || innerWidth < 720) return;
    const dx = e.clientX - node.offsetLeft, dy = e.clientY - node.offsetTop;
    bar.setPointerCapture(e.pointerId);
    bar.onpointermove = m => {
      node.style.left = Math.min(Math.max(m.clientX - dx, 80 - node.offsetWidth), innerWidth - 80) + "px";
      node.style.top = Math.min(Math.max(m.clientY - dy, 32), innerHeight - 80) + "px";
    };
    bar.onpointerup = bar.onpointercancel = () => { bar.onpointermove = null; };
  };
  windows.set(id, w);
  layer.append(node);
  focus(id);
  act(() => render(body, w, session));
}

function appIcon(id, cls) {
  const [title, ic] = apps[id];
  const b = button("", () => open(id), cls);
  b.dataset.app = id;
  b.title = title;
  b.append(el("span", { className: "glyph" }, icon(ic)), el("span", { className: "caption", textContent: title }));
  return b;
}

function launcher() {
  const old = document.querySelector(".launcher");
  if (old) return old.remove();
  const search = input("Cari aplikasi…", "search");
  const grid = el("div", { className: "launchgrid" }, Object.keys(apps).map(id => appIcon(id, "appicon")));
  search.oninput = () => { for (const b of grid.children) b.hidden = !b.title.toLowerCase().includes(search.value.toLowerCase()); };
  search.onkeydown = e => { if (e.key === "Enter") [...grid.children].find(b => !b.hidden)?.click(); };
  const overlay = el("div", { className: "launcher" }, search, grid);
  overlay.onclick = e => { if (e.target === overlay || e.target === grid) overlay.remove(); };
  root.append(overlay);
  search.focus();
}
addEventListener("keydown", e => {
  if (!session?.loggedIn) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); launcher(); }
  if (e.key === "Escape") document.querySelector(".launcher, .menu")?.remove();
});

function controlPanel() {
  const old = document.querySelector(".control");
  if (old) return old.remove();
  const stats = el("div"), list = el("div");
  const panel = el("aside", { className: "control glass" },
    el("div", { className: "card" }, el("strong", { textContent: session.display || session.user }), el("div", { className: "mut", textContent: "Administrator" })),
    el("div", { className: "card" }, stats), el("div", { className: "card" }, el("strong", { textContent: "Transfer" }), list),
    button("Keluar", async () => { await api("POST", "/api/logout"); location.reload(); }));
  const drawTransfers = () => list.replaceChildren(...(transfers.length ? transfers.map(t => el("div", {},
    el("div", { textContent: t.name + " · " + t.state }), el("progress", { max: t.total || 1, value: t.done, ariaLabel: t.name }))) : [el("p", { className: "mut", textContent: "Belum ada transfer." })]));
  const drawStats = async () => {
    const s = await api("GET", "/api/system");
    stats.replaceChildren(el("div", { textContent: "CPU " + s.cpu.toFixed(0) + "%" }), el("progress", { max: 100, value: s.cpu, ariaLabel: "CPU" }),
      el("div", { textContent: "RAM " + size(s.memUsed) + " / " + size(s.memTotal) }), el("progress", { max: s.memTotal || 1, value: s.memUsed, ariaLabel: "RAM" }));
  };
  const timer = setInterval(() => { if (!panel.isConnected) { clearInterval(timer); removeEventListener("transfers", drawTransfers); } else act(drawStats); }, 3000);
  addEventListener("transfers", drawTransfers);
  drawTransfers();
  act(drawStats);
  root.append(panel);
}

function desktop() {
  appName = el("span", { textContent: "Desktop" });
  const disk = el("span", { className: "wide" }), clock = el("span");
  const menubar = el("div", { className: "menubar glass" },
    button("■ MONOLITHOS", launcher, "brand"), appName, el("span", { className: "grow" }), disk,
    el("span", { className: "wide", textContent: session.display || session.user }), clock,
    iconButton("panel", "Panel kontrol", controlPanel));
  const icons = el("div", { className: "desk-icons" }, ["finder", "shares", "photos", "storage", "trash"].map(id => appIcon(id, "appicon")));
  layer = el("div", { className: "layer" });
  dock = el("nav", { className: "dock glass", ariaLabel: "Dock" }, iconButton("grid", "Semua aplikasi (Ctrl+K)", launcher),
    Object.keys(apps).map(id => appIcon(id, "dockicon")));
  const surface = el("main", { className: "surface" }, icons, layer);
  surface.oncontextmenu = e => {
    if (e.target !== surface && e.target !== layer && e.target !== icons) return;
    e.preventDefault();
    menu(e.clientX, e.clientY, [["Buka Finder", () => open("finder")], ["Ganti wallpaper", () => open("settings", "Tampilan")], ["Semua aplikasi", launcher]]);
  };
  const phone = el("nav", { className: "phonebar glass" },
    button("Home", () => { for (const w of windows.values()) w.node.hidden = true; }),
    button("File", () => open("finder")), button("Foto", () => open("photos")), button("Atur", () => open("settings")));
  root.replaceChildren(menubar, surface, dock, phone);
  const tick = () => { clock.textContent = new Date().toLocaleString("id-ID", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); };
  const usage = async () => { const s = await api("GET", "/api/system"); disk.textContent = size(s.diskUsed) + " / " + size(s.diskTotal); };
  tick();
  act(usage);
  timers = [setInterval(tick, 10000), setInterval(() => act(usage), 30000)];
}

function gate() {
  const setup = session.setup;
  const field = (label, type, props) => { const i = input(label, type, props); return [el("label", {}, label, i), i]; };
  const [sl, server] = field("Nama server", "text", { value: "MONOLITHOS", maxLength: 64 });
  const [ul, user] = field("Nama admin", "text", { required: true, autocomplete: "username" });
  const [dl, display] = field("Nama tampilan (opsional)", "text", { maxLength: 64 });
  const [pl, pw] = field(setup ? "Sandi baru (min. 12)" : "Sandi", "password", { required: true, autocomplete: setup ? "new-password" : "current-password" });
  const [cl, confirmPw] = field("Ulangi sandi", "password", { required: true, autocomplete: "new-password" });
  const [tl, token] = field("Token setup (dari installer)", "text", { required: true, autocomplete: "off" });
  const f = form(setup ? [sl, ul, dl, pl, cl, tl] : [ul, pl], setup ? "Buat Administrator" : "Masuk", async () => {
    if (setup && pw.value !== confirmPw.value) throw new Error("Sandi tidak sama");
    await api("POST", setup ? "/api/setup" : "/api/login", { user: user.value, password: pw.value,
      token: setup ? token.value.trim() : "", display: setup ? display.value : "", server: setup ? server.value : "" });
    await start();
  });
  f.className = "gate glass";
  f.prepend(el("div", { className: "mut", textContent: (session.server || "MONOLITHOS").toUpperCase() }), el("h1", { textContent: setup ? "Penyiapan Awal Sistem" : "Masuk" }));
  root.replaceChildren(f);
}

async function start() {
  timers.forEach(clearInterval);
  for (const id of [...windows.keys()]) close(id);
  document.querySelectorAll("dialog, .menu").forEach(n => n.remove());
  session = await api("GET", "/api/status");
  if (session.loggedIn) desktop(); else gate();
}
let restarting = false;
setUnauthorized(() => {
  if (!session?.loggedIn || restarting) return;
  restarting = true;
  toast("Sesi berakhir, silakan masuk lagi.");
  act(start).finally(() => { restarting = false; });
});
applyPrefs();
act(start);
