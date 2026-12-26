import { el, api, act, button, input, form, size, q, toast, store } from "./ui.js";

// Segarkan berkala selama jendela terbuka, tanpa menimpa isian yang sedang diketik.
function poll(body, win, render, ms) {
  clearInterval(win.timer);
  win.timer = setInterval(() => {
    if (document.hidden || win.node.hidden || (body.contains(document.activeElement) && document.activeElement.tagName === "INPUT")) return;
    act(render);
  }, ms);
}

export async function appCenter(body, win) {
  const render = async () => {
    const d = await api("GET", "/api/apps");
    const cards = d.apps.map(a => {
      const card = el("div", { className: "card" }, el("h3", { textContent: a.name }), el("p", { textContent: a.desc }),
        el("p", { className: "mut", textContent: a.image + " · " + (a.state || "belum terpasang") }),
        a.error ? el("p", { className: "bad", textContent: "Gagal: " + a.error }) : null);
      const run = async (action, data) => { await api("POST", "/api/apps/" + a.id + "/" + action, data); await render(); };
      if (!a.state) {
        const port = input("Port", "number", { value: a.defaultPort, min: 1024, max: 65535 });
        const lan = el("input", { type: "checkbox" });
        card.append(form([port, el("label", {}, lan, " buka ke jaringan")], "Pasang", async () => {
          if (lan.checked && !confirm("Di VPS ini berarti SELURUH INTERNET, melewati UFW, dan pembuka pertama bisa mengambil alih akunnya. Lanjutkan?")) return;
          await run("install", { port: Number(port.value), lan: lan.checked });
        }));
      } else if (!["installing", "start", "stop", "restart", "remove"].includes(a.state)) {
        card.append(el("div", { className: "row" },
          a.hostPort && (a.public || ["localhost", "127.0.0.1"].includes(location.hostname))
            ? el("a", { textContent: "Buka", target: "_blank", rel: "noopener noreferrer", href: "http://" + location.hostname + ":" + a.hostPort }) : null,
          a.state === "running" ? button("Hentikan", () => run("stop")) : button("Jalankan", () => run("start")),
          button("Mulai ulang", () => run("restart")),
          button("Hapus", async () => { if (confirm("Hapus " + a.name + "? Datanya tetap disimpan.")) await run("remove"); }, "danger")));
      }
      return card;
    });
    body.replaceChildren(d.error ? el("p", { className: "bad", textContent: d.error }) : "",
      el("p", { className: "mut", textContent: "Tanpa \"buka ke jaringan\", aplikasi hanya bisa diakses dari server itu sendiri." }),
      el("div", { className: "cards" }, cards));
  };
  win.refresh = render;
  await render();
  poll(body, win, render, 5000);
}

export async function storage(body, win) {
  const render = async () => {
    const [s, vols] = await Promise.all([api("GET", "/api/system"), api("GET", "/api/disks")]);
    body.replaceChildren(
      el("div", { className: "card" }, el("h3", { textContent: "Volume data" }), el("p", { textContent: size(s.diskUsed) + " dari " + size(s.diskTotal) + " terpakai" }),
        el("progress", { max: s.diskTotal || 1, value: s.diskUsed, ariaLabel: "Pemakaian disk" })),
      el("p", { className: "mut", textContent: "Disk yang di-mount muncul di Finder → Disk eksternal. MonolithOS tidak memformat disk." }),
      el("div", { className: "cards" }, vols.map(v => {
        const card = el("div", { className: "card" }, el("h3", { textContent: v.label || v.path }),
          el("p", { className: "mut", textContent: [v.path, v.fstype, size(v.size), v.mount || "belum di-mount"].join(" · ") }));
        if (v.name) card.append(button("Lepas", async () => { await api("POST", "/api/disks/unmount", { name: v.name }); await render(); }));
        else if (!v.mount) {
          const n = input("Nama, mis. usb1", "text", { required: true });
          card.append(form([n], "Mount", async () => { await api("POST", "/api/disks/mount", { uuid: v.uuid, name: n.value }); await render(); }));
        }
        return card;
      })));
  };
  win.refresh = render;
  await render();
}

export async function shares(body, win) {
  const render = async () => {
    const d = await api("GET", "/api/shares");
    const name = input("Nama share", "text", { required: true }), folder = input("Folder, mis. media", "text", { required: true });
    const ro = el("input", { type: "checkbox" });
    const pw = input("Sandi Samba (min. 12)", "password", { minLength: 12, required: true, autocomplete: "new-password" });
    body.replaceChildren(el("p", { textContent: "Pengguna untuk masuk dari komputer lain: " + d.user }),
      form([pw], "Simpan sandi", async () => { await api("POST", "/api/shares/password", { password: pw.value }); pw.value = ""; toast("Sandi disimpan"); }),
      form([name, folder, el("label", {}, ro, " hanya-baca")], "Tambah share", async () => {
        await api("POST", "/api/shares", { name: name.value, folder: folder.value, readOnly: ro.checked }); await render();
      }),
      ...Object.entries(d.shares).map(([n, s]) => el("div", { className: "item" }, el("strong", { textContent: n }),
        el("span", { className: "grow mut", textContent: "/" + s.folder + (s.readOnly ? " (hanya-baca)" : "") }),
        button("Hapus", async () => { await api("DELETE", "/api/shares/" + q(n)); await render(); }, "danger"))));
  };
  win.refresh = render;
  await render();
}

export async function activity(body, win) {
  let last, history = [];
  const render = async () => {
    const [s, a] = await Promise.all([api("GET", "/api/system"), api("GET", "/api/activity")]);
    const dt = last ? (a.time - last.time) / 1000 : 0;
    const down = dt ? Math.max(0, a.rx - last.rx) / dt : 0, up = dt ? Math.max(0, a.tx - last.tx) / dt : 0;
    last = a;
    history = [...history, down + up].slice(-40);
    const peak = Math.max(...history, 1);
    const bars = el("div", { className: "spark" }, history.map(v => { const b = el("i"); b.style.height = Math.max(2, 100 * v / peak) + "%"; return b; }));
    const stat = (t, v, ratio) => el("div", { className: "card" }, el("div", { className: "mut", textContent: t }), el("div", { className: "big", textContent: v }),
      ratio === undefined ? null : el("progress", { max: 1, value: ratio || 0, ariaLabel: t }));
    body.replaceChildren(el("div", { className: "cards" }, stat("CPU", s.cpu.toFixed(0) + "%", s.cpu / 100),
      stat("RAM " + size(s.memTotal), size(s.memUsed), s.memUsed / s.memTotal),
      stat("Unduh", size(down) + "/s"), stat("Unggah", size(up) + "/s"),
      stat("Menyala", Math.floor(s.uptime / 86400) + " h " + Math.floor(s.uptime % 86400 / 3600) + " j")),
      bars, el("h3", { textContent: "Proses dengan memori terbesar" }),
      ...a.processes.map(p => el("div", { className: "item" }, el("span", { className: "grow", textContent: p.name }),
        el("span", { className: "mut meta", textContent: "PID " + p.pid }), el("span", { textContent: size(p.rss) }))));
  };
  await render();
  poll(body, win, render, 3000);
}

export const walls = [["obsidian", "Obsidian Monolith"], ["alabaster", "Alabaster Gallery"], ["strata", "Basalt Strata"], ["graphite", "Pure Graphite"], ["chalk", "Studio Chalk"]];
const media = matchMedia("(prefers-color-scheme: dark)");
export function applyPrefs() {
  const theme = store.get("theme", "dark");
  const dark = theme === "dark" || (theme === "system" && media.matches);
  document.body.className = [dark ? "dark" : "light", "wall-" + store.get("wall", "obsidian"), "dock-" + store.get("dock", "bottom"),
    store.get("motion", "full") === "reduced" ? "reduce-motion" : ""].join(" ");
}
media.addEventListener("change", applyPrefs);

export function settings(body, win, session) {
  const side = el("aside", { className: "side" }), pane = el("div", { className: "pane" });
  body.classList.add("split");
  body.append(side, pane);
  const choice = (label, key, def, options) => [el("h3", { textContent: label }), el("div", { className: "row" },
    options.map(([v, t]) => button(t, () => { store.set(key, v); applyPrefs(); tabs.Tampilan(); }, store.get(key, def) === v ? "primary" : "")))];
  const tabs = {
    Umum: () => pane.replaceChildren(el("h2", { textContent: "Umum" }), el("p", { textContent: "Nama server: " + (session.server || "MonolithOS") }),
      el("p", { textContent: "Alamat: " + location.origin })),
    Tampilan: () => pane.replaceChildren(el("h2", { textContent: "Tampilan" }),
      ...choice("Tema", "theme", "dark", [["light", "Terang"], ["dark", "Gelap"], ["system", "Ikuti sistem"]]),
      el("h3", { textContent: "Wallpaper" }),
      el("div", { className: "tiles" }, walls.map(([id, name]) => {
        const b = button("", () => { store.set("wall", id); applyPrefs(); tabs.Tampilan(); }, "tile");
        b.ariaPressed = String(store.get("wall", "obsidian") === id);
        b.append(el("div", { className: "swatch wall-" + id }), el("span", { textContent: name }));
        return b;
      })),
      ...choice("Posisi dock", "dock", "bottom", [["bottom", "Bawah"], ["left", "Kiri"]]),
      ...choice("Gerakan", "motion", "full", [["full", "Normal"], ["reduced", "Dikurangi"]])),
    Akun: () => {
      const old = input("Sandi lama", "password", { required: true, autocomplete: "current-password" });
      const neu = input("Sandi baru (min. 12)", "password", { required: true, minLength: 12, autocomplete: "new-password" });
      const again = input("Ulangi sandi baru", "password", { required: true, autocomplete: "new-password" });
      pane.replaceChildren(el("h2", { textContent: "Akun" }), el("p", { textContent: (session.display || session.user) + " · " + session.user + " · Administrator" }),
        form([old, neu, again], "Ganti sandi", async () => {
          if (neu.value !== again.value) throw new Error("Sandi baru tidak sama");
          await api("POST", "/api/password", { old: old.value, new: neu.value });
          old.value = neu.value = again.value = "";
          toast("Sandi diganti. Perangkat lain sudah dikeluarkan.");
        }));
    },
    Tentang: () => pane.replaceChildren(el("h2", { textContent: "Tentang" }), el("p", { textContent: "MonolithOS " + session.version + " (alpha)" })),
  };
  for (const name of Object.keys(tabs)) side.append(button(name, tabs[name]));
  tabs[win.arg || "Tampilan"]();
}
