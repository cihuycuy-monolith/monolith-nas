import { el, icon, api, act, button, iconButton, input, form, modal, menu, size, q, viewURL, downloadURL, upload, toast } from "./ui.js";

const ext = n => n.slice(n.lastIndexOf(".") + 1).toLowerCase();
export const kindOf = f => f.dir ? "folder"
  : ["jpg", "jpeg", "png", "gif", "webp"].includes(ext(f.name)) ? "photo"
  : ["mp4", "webm"].includes(ext(f.name)) ? "video"
  : ["mp3", "ogg", "wav", "m4a", "flac"].includes(ext(f.name)) ? "music" : "file";
const isText = f => ["txt", "md", "log", "json", "csv", "yml", "yaml", "ini", "conf", "sh"].includes(ext(f.name)) && f.size < 1 << 20;

export async function preview(f) {
  const k = kindOf(f);
  let body;
  if (k === "photo") body = el("img", { src: viewURL(f.path), alt: f.name });
  else if (k === "video") body = el("video", { src: viewURL(f.path), controls: true, autoplay: true });
  else if (k === "music") body = el("audio", { src: viewURL(f.path), controls: true, autoplay: true });
  else if (isText(f)) {
    const res = await fetch(downloadURL(f.path));
    if (!res.ok) throw new Error("File tidak bisa dibuka");
    body = el("pre", { textContent: await res.text() });
  } else body = el("p", { textContent: "Tidak ada pratinjau untuk tipe ini." });
  modal(f.name, body, el("a", { href: downloadURL(f.path), textContent: "Unduh" }));
}

export function finder(body, win) {
  const state = { cwd: win.arg || "", filter: "all", sort: "name", grid: false, query: "", selected: new Set() };
  const main = el("div", { className: "pane" });
  const side = el("aside", { className: "side" });
  body.classList.add("split");
  body.append(side, main);
  let seq = 0;
  const join = n => state.cwd ? state.cwd + "/" + n : n;
  const go = async p => { state.cwd = p; state.query = ""; state.selected.clear(); await render(); };

  async function dropFiles(files) {
    const dir = state.cwd;
    for (const f of files) await act(() => upload(dir ? dir + "/" + f.name : f.name, f));
    await render();
  }
  main.ondragover = e => { e.preventDefault(); main.classList.add("drop"); };
  main.ondragleave = () => main.classList.remove("drop");
  main.ondrop = e => { e.preventDefault(); main.classList.remove("drop"); act(() => dropFiles([...e.dataTransfer.files])); };

  async function trash(f) {
    if (f.path.startsWith("drives/")) {
      if (!confirm("Disk eksternal tidak punya Recycle Bin. Hapus PERMANEN " + f.name + "?")) return;
      await api("DELETE", "/api/files?path=" + q(f.path));
    } else await api("POST", "/api/trash?path=" + q(f.path));
  }
  async function transfer(f, verb, url) {
    const to = prompt(verb + " " + f.name + " ke (path lengkap, mis. media/" + f.name + ")", f.path);
    if (to && to !== f.path) { await api("POST", url, { from: f.path, to }); await render(); }
  }
  const actions = f => [
    [f.dir ? "Buka" : "Pratinjau", () => f.dir ? go(f.path) : preview(f)],
    ...(f.dir ? [] : [["Unduh", () => { el("a", { href: downloadURL(f.path), download: f.name }).click(); }]]),
    ["Info", () => { modal(f.name, el("p", { textContent: "Lokasi: /" + f.path }), el("p", { textContent: "Ukuran: " + (f.dir ? "—" : size(f.size)) }), el("p", { textContent: "Diubah: " + new Date(f.mod).toLocaleString("id-ID") })); }],
    ["Ubah nama", async () => {
      const n = prompt("Nama baru", f.name);
      if (n && !n.includes("/") && n !== f.name) { await api("POST", "/api/files/rename", { from: f.path, to: f.path.slice(0, -f.name.length) + n }); await render(); }
    }],
    ["Salin ke…", () => transfer(f, "Salin", "/api/files/copy")],
    ["Pindah ke…", () => transfer(f, "Pindah", "/api/files/rename")],
    ["Hapus", async () => { await trash(f); await render(); }],
  ];

  const picker = el("input", { type: "file", multiple: true, hidden: true, onchange: () => act(() => dropFiles([...picker.files]).then(() => { picker.value = ""; })) });
  const search = input("Cari di semua folder…", "search");
  let debounce;
  search.oninput = () => { clearTimeout(debounce); debounce = setTimeout(() => { state.query = search.value.trim(); state.selected.clear(); act(render); }, 300); };
  const sort = el("select", { ariaLabel: "Urutkan", onchange: () => { state.sort = sort.value; act(render); } },
    [["name", "Nama"], ["size", "Ukuran"], ["mod", "Terbaru"]].map(([v, t]) => el("option", { value: v, textContent: t })));
  const title = el("strong");
  const list = el("div", { className: "listing" });
  const bulk = button("Hapus terpilih", async () => {
    const items = [...state.selected];
    if (!confirm("Hapus " + items.length + " item? (item di disk eksternal dihapus permanen)")) return;
    for (const p of items) await act(() => p.startsWith("drives/") ? api("DELETE", "/api/files?path=" + q(p)) : api("POST", "/api/trash?path=" + q(p)));
    state.selected.clear();
    await render();
  }, "danger");
  main.append(
    el("div", { className: "row" }, button("‹ Naik", () => go(state.cwd.split("/").slice(0, -1).join("/"))), title),
    el("div", { className: "row" }, search, sort,
      button("Grid / Daftar", () => { state.grid = !state.grid; return render(); }),
      button("Folder baru", async () => { const n = prompt("Nama folder"); if (n) { await api("POST", "/api/files/mkdir", { path: join(n) }); await render(); } }),
      button("Catatan baru", () => {
        const name = input("Nama", "text", { value: "catatan.txt" }), text = el("textarea", { rows: 10, ariaLabel: "Isi catatan" }), dir = state.cwd;
        const d = modal("Catatan baru", name, text, button("Simpan", async () => {
          await upload(dir ? dir + "/" + name.value : name.value, new Blob([text.value], { type: "text/plain" })); d.close(); await render();
        }, "primary"));
      }),
      button("Unggah", () => picker.click(), "primary"), bulk, picker),
    list);

  for (const [label, path] of [["Home", ""], ["Media", "media"], ["Disk eksternal", "drives"]]) side.append(button(label, () => go(path)));
  side.append(el("div", { className: "mut label", textContent: "Filter" }));
  for (const [label, k] of [["Semua", "all"], ["Folder", "folder"], ["Gambar", "photo"], ["Video", "video"], ["Audio", "music"], ["Dokumen", "file"]])
    side.append(button(label, () => { state.filter = k; return render(); }));

  async function render() {
    const mine = ++seq;
    let items = state.query
      ? await api("GET", "/api/files/search?q=" + q(state.query))
      : (await api("GET", "/api/files?path=" + q(state.cwd))).map(f => ({ ...f, path: join(f.name) }));
    if (mine !== seq) return;
    items = items.filter(f => state.filter === "all" || kindOf(f) === state.filter);
    items.sort((a, b) => (b.dir - a.dir) || (state.sort === "size" ? b.size - a.size : state.sort === "mod" ? b.mod.localeCompare(a.mod) : a.name.localeCompare(b.name)));
    title.textContent = state.query ? "Hasil pencarian" : "/" + state.cwd;
    bulk.hidden = state.selected.size === 0;
    list.className = "listing" + (state.grid ? " as-grid" : "");
    list.replaceChildren(...items.map(f => {
      const check = el("input", { type: "checkbox", ariaLabel: "Pilih " + f.name, checked: state.selected.has(f.path),
        onclick: e => e.stopPropagation(), onchange: () => { state.selected[check.checked ? "add" : "delete"](f.path); bulk.hidden = !state.selected.size; } });
      const open = button("", () => f.dir ? go(f.path) : preview(f), "name");
      open.append(icon(kindOf(f)), el("span", { textContent: state.query ? f.path : f.name }));
      const row = el("div", { className: "item" }, check, open,
        el("span", { className: "mut meta", textContent: f.dir ? "Folder" : size(f.size) }),
        button("⋯", () => { const r = row.getBoundingClientRect(); menu(r.right - 180, r.top, actions(f)); }, "more"));
      row.oncontextmenu = e => { e.preventDefault(); menu(e.clientX, e.clientY, actions(f)); };
      return row;
    }));
    if (!items.length) list.append(el("p", { className: "mut", textContent: "Kosong. Seret file ke sini untuk mengunggah." }));
  }
  win.refresh = render;
  return render();
}

export async function recycle(body, win) {
  const render = async () => {
    const items = await api("GET", "/api/trash");
    body.replaceChildren(
      el("div", { className: "row between" }, el("span", { className: "mut", textContent: items.length + " item" }),
        button("Kosongkan", async () => { if (confirm("Hapus permanen semua isi Recycle Bin?")) { await api("DELETE", "/api/trash"); await render(); } }, "danger")),
      ...items.map(t => el("div", { className: "item" }, icon(t.dir ? "folder" : "file"),
        el("span", { className: "grow", textContent: "/" + t.path }),
        el("span", { className: "mut meta", textContent: new Date(t.deleted).toLocaleDateString("id-ID") }),
        button("Pulihkan", async () => { await api("POST", "/api/trash/" + q(t.id) + "/restore"); toast("Dipulihkan"); await render(); }),
        button("Hapus", async () => { if (confirm("Hapus permanen?")) { await api("DELETE", "/api/trash/" + q(t.id)); await render(); } }, "danger"))));
  };
  win.refresh = render;
  await render();
}

// Foto, Video, dan Musik: semua file berjenis sama dari seluruh folder.
export const library = kind => async (body, win) => {
  const render = async () => {
    const items = (await api("GET", "/api/files/search?kind=" + kind)).sort((a, b) => b.mod.localeCompare(a.mod));
    if (!items.length) return body.replaceChildren(el("p", { className: "mut", textContent: "Belum ada file. Unggah lewat Finder." }));
    if (kind === "audio") {
      const player = el("audio", { controls: true });
      let now = 0;
      const rows = items.map((f, i) => button(f.name, () => play(i), "track"));
      const play = i => { now = i; player.src = viewURL(items[i].path); rows.forEach((r, j) => r.ariaCurrent = j === i ? "true" : null); return player.play(); };
      player.onended = () => { if (now + 1 < items.length) act(() => play(now + 1)); };
      return body.replaceChildren(player, ...rows);
    }
    body.replaceChildren(el("div", { className: "tiles" }, items.map(f => {
      const b = button("", () => preview(f), "tile");
      b.append(kind === "image" ? el("img", { src: viewURL(f.path), alt: f.name, loading: "lazy" }) : icon("video"), el("span", { textContent: f.name }));
      return b;
    })));
  };
  win.refresh = render;
  await render();
};
