/* 中转站 page */
(function () {
  "use strict";
  const R = window.Relay, { db, cache } = R;
  const VERSION = "2.4.0";
  const UNDO = 5000;
  const TEXT_PEEK = 64 * 1024, NOTE_MAX = 200 * 1024;
  const MAX_PIXELS = 16e6;
  const URL_RE = /https?:\/\/[^\s<>"'，。；：！？、（）【】「」『』“”]+/g;

  // ================================================================ helpers
  const $ = (id) => document.getElementById(id);
  const sleep = R.sleep;
  const pad = (n) => String(n).padStart(2, "0");
  const finePointer = !!(window.matchMedia && matchMedia("(hover: hover) and (pointer: fine)").matches);
  const isHarmony = /OpenHarmony|HarmonyOS|ArkWeb/i.test(navigator.userAgent), isDroid = /Android/i.test(navigator.userAgent);
  const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (!finePointer) document.body.classList.add("touch");
  const canClip = !!(navigator.clipboard && navigator.clipboard.write && window.ClipboardItem);
  const canShareFiles = (() => {
    try { return !!(navigator.canShare && navigator.canShare({ files: [new File(["a"], "a.txt", { type: "text/plain" })] })); } catch (e) { return false; }
  })();
  // three shapes: phone (or a small floating window), one column, and list + preview side by side
  const slimMQ = matchMedia("(max-width: 639px)"), wideMQ = matchMedia("(min-width: 1000px)");
  const narrow = () => slimMQ.matches;

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const k in props || {}) {
      const v = props[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k in el && k !== "list" && typeof v !== "string") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
    return el;
  }
  function icon(name) {
    const NS = "http://www.w3.org/2000/svg";
    const s = document.createElementNS(NS, "svg"), u = document.createElementNS(NS, "use");
    s.setAttribute("class", "i");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("aria-hidden", "true");
    u.setAttribute("href", "#i-" + name);
    s.append(u);
    return s;
  }
  function setIcon(btn, name) { const u = btn.querySelector("use"); if (u) u.setAttribute("href", "#i-" + name); }
  function setText(el, t) { if (el.textContent !== t) el.textContent = t; }

  function fmtSize(b) {
    if (b < 1024) return b + " B";
    if (b < 1048576) return Math.round(b / 1024) + " KB";
    if (b < 1073741824) return (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + " MB";
    return +(b / 1073741824).toFixed(2) + " GB";
  }
  const dayKey = (d) => d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  function dayLabel(d) {
    const now = new Date(), y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (dayKey(d) === dayKey(now)) return "今天";
    if (dayKey(d) === dayKey(y)) return "昨天";
    return (d.getFullYear() !== now.getFullYear() ? d.getFullYear() + " 年 " : "") + (d.getMonth() + 1) + " 月 " + d.getDate() + " 日  周" + "日一二三四五六"[d.getDay()];
  }
  const clock = (t) => { const d = new Date(t); return pad(d.getHours()) + ":" + pad(d.getMinutes()); };
  const nowTag = () => { const d = new Date(); return (d.getMonth() + 1) + "-" + d.getDate() + " " + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); };
  const who = (dev) => (/[\w)]$/.test(dev) ? dev + " " : dev);      // a space between "Mate 80" and Chinese
  const short = (s, n) => { s = s.replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; };

  function guessDevice() {
    const ua = navigator.userAgent, d = navigator.userAgentData;
    if (/iPad|Tablet|PlayBook/i.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1)) return "平板";
    if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return "平板";
    if ((d && d.mobile) || /iPhone|iPod|Android|Mobile|Phone/i.test(ua)) return "手机";
    return "电脑";
  }

  // what went wrong, in plain words
  function say(e) {
    const c = e && e.code;
    if (c === "network") return navigator.onLine === false ? "没有网络" : "连不上 GitHub";
    if (c === "auth") return "令牌无效或过期了";
    if (c === "forbidden") return "令牌没有这个仓库的读写权限";
    if (c === "missing") return "找不到这个仓库，或者令牌没有它的权限";
    if (c === "limit") return "GitHub 限速了，" + clock(e.retryAt) + " 以后再试";
    if (c === "conflict") return "另一台设备正在改，再试一次";
    if (c === "large") return "文件太大";
    if (c === "public") return "这个仓库是公开的，任何人都能看到里面的文件。到仓库的 Settings 最下面点 Change visibility 改成私有，或者换一个私有仓库";
    if (c === "readonly") return "这个令牌只能读，不能写。生成令牌时 Contents 要选 Read and write";
    if (c === "reject") return "GitHub 没接受这次修改";
    if (c === "lib") return "工具没加载出来，检查网络";
    return "GitHub 出错了" + (e && e.status ? "（" + e.status + "）" : "");
  }
  const failWords = { empty: "文件是空的", large: "超过 500 MB", read: "原文件读不到了，重新选一次", reject: "GitHub 没接受这个文件", storage: "这台设备的存储空间不够" };

  const scripts = new Map();
  function loadScript(src) {
    if (!scripts.has(src)) {
      const p = new Promise((ok, no) => {
        document.head.append(h("script", { src, onload: ok, onerror: () => { scripts.delete(src); no(R.fail("lib")); } }));
      });
      scripts.set(src, p);
    }
    return scripts.get(src);
  }

  // ================================================================ back button closes what is open
  const layers = [];
  let leaving = null;                        // a "go back" on its way
  if (history.state && history.state.d) history.replaceState(null, "");
  function openLayer(close) { layers.push(close); history.pushState({ d: layers.length }, ""); return close; }
  function closeTo(layer) {                  // this one, and whatever is open above it
    const i = layers.indexOf(layer);
    return i < 0 ? Promise.resolve() : closeLayer(layers.length - i);
  }
  function dropTo(d) {
    while (layers.length > d) layers.pop()();
    const l = leaving;
    leaving = null;
    if (l) { clearTimeout(l.t); l.ok(); }
  }
  function closeLayer(n) {
    if (!layers.length) return Promise.resolve();
    if (leaving) return leaving.p;
    const to = Math.max(0, layers.length - (n || 1));
    leaving = {};
    leaving.p = new Promise((ok) => { leaving.ok = ok; });
    leaving.t = setTimeout(() => dropTo(to), 700);
    const p = leaving.p;
    history.go(to - layers.length);
    return p;
  }
  window.addEventListener("popstate", (e) => dropTo((e.state && e.state.d) || 0));
  function lockScroll() { document.body.classList.toggle("locked", (!$("viewer").hidden && !docked()) || !$("sheet").hidden || !$("menuwrap").hidden); }

  // ================================================================ toast, banner
  const toastEl = $("toast"), toastText = $("toastText"), toastBtn = $("toastBtn");
  let toastTimer = 0, toastDo = null;
  function toast(msg, o) {
    o = o || {};
    clearTimeout(toastTimer);
    toastText.textContent = msg;
    toastEl.classList.toggle("err", !!o.err);
    toastEl._soft = !!o.soft;
    toastDo = o.go || null;
    toastBtn.hidden = !o.go;
    toastBtn.textContent = o.label || "";
    toastEl.hidden = false;
    if (!o.stay) toastTimer = setTimeout(hideToast, o.ms || (o.err ? 6500 : 2600));
  }
  function hideToast() { clearTimeout(toastTimer); toastEl.hidden = true; toastDo = null; }
  toastBtn.addEventListener("click", (e) => { e.stopPropagation(); const f = toastDo; hideToast(); if (f) f(); });
  toastEl.addEventListener("click", () => { if (!toastDo) hideToast(); });

  const banners = new Map();                 // key -> {text, label, go, bad}
  function banner(key, b) {
    if (b) banners.set(key, b); else banners.delete(key);
    const top = [...banners.values()].sort((a, b2) => (b2.bad ? 1 : 0) - (a.bad ? 1 : 0))[0];
    $("banner").hidden = !top;
    if (!top) return;
    $("banner").classList.toggle("bad", !!top.bad);
    setText($("bannerText"), top.text);
    setText($("bannerBtn"), top.label || "");
    $("bannerBtn").hidden = !top.label;
    $("bannerBtn").onclick = top.go || null;
  }

  // ================================================================ sheet and questions
  const sheet = $("sheet"), panel = $("panel");
  const pages = [];                          // a page opened from settings goes back to settings
  function openSheet(build, onClose, o) {
    const back = document.activeElement, under = pages[pages.length - 1], me = Object.assign({ page: false }, o);
    if (under) { under.kids = [...panel.childNodes]; under.top = panel.scrollTop; }
    const show = (p) => { sheet.className = "sheet" + (p.page ? " page" : ""); };
    pages.push(me);
    show(me);
    panel.replaceChildren(...build());
    sheet.hidden = false;
    me.close = openLayer(() => {
      pages.pop();
      if (under) {
        show(under);
        panel.replaceChildren(...under.kids);
        panel.scrollTop = under.top;
        if (under.again) under.again();
      } else { sheet.hidden = true; panel.replaceChildren(); }
      lockScroll();
      if (back && back.focus && document.contains(back)) back.focus({ preventScroll: true });
      if (onClose) onClose();
    });
    lockScroll();
    const first = panel.querySelector("[data-first]");
    (first || panel).focus({ preventScroll: true });
    panel.scrollTop = 0;
    return me;
  }
  const pageHead = (t) => h("div", { class: "panelhead" },
    h("button", { class: "act back", type: "button", "aria-label": "返回", title: "返回", onclick: () => closeLayer() }, icon("left")), h("h2", { text: t }));
  function again() { const p = pages[pages.length - 1]; if (p && p.again) p.again(); }
  sheet.addEventListener("click", (e) => { if (e.target === sheet) closeLayer(); });
  function trapTab(box, e) {
    if (e.key !== "Tab") return;
    const f = [...box.querySelectorAll("button, input, select, a[href], textarea")].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  sheet.addEventListener("keydown", (e) => trapTab(panel, e));
  function ask(o) {                          // {title, text, input, value, ok, danger} -> string | true | null
    return new Promise((done) => {
      let answer = null;
      openSheet(() => {
        const field = o.input ? h("input", { type: o.input, value: o.value || "", "data-first": true, "aria-label": o.title, autocapitalize: "off", spellcheck: "false", placeholder: o.hint || "" }) : null;
        const yes = () => { answer = field ? field.value.trim() : true; closeLayer(); };
        if (field) {
          field.value = o.value || "";
          field.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); yes(); } });
          if (o.select) setTimeout(() => { try { field.setSelectionRange(0, o.select); } catch (e) { /* no matter */ } }, 30);
        }
        return [h("div", { class: "ask" }, h("h2", { text: o.title }), o.text ? h("p", { text: o.text }) : null, field,
          h("div", { class: "askbtns" },
            h("button", { class: "btn", type: "button", text: "取消", "data-first": !field, onclick: () => closeLayer() }),
            h("button", { class: "btn " + (o.danger ? "danger" : "solid"), type: "button", text: o.ok || "确定", onclick: yes })))];
      }, () => done(answer));
    });
  }

  // ================================================================ state
  let client = null, up = null;
  let device = "";                           // what this device calls itself
  let ops = [], opSeq = 0, flushing = false; // deletes, pins, renames: shown at once, sent when possible
  let online = true, loaded = false;
  let filter = "all", query = "", finding = false, selecting = false;
  const selected = new Set();
  const mine = new Set();                    // sent from here: no "new arrival" notice
  const freshIds = new Set();
  const rows = new Map(), days = new Map();
  const texts = new Map(), textJobs = new Map();   // id -> text of notes and small text files
  const thumbsHere = new Map();              // id -> data url of what this device just sent
  const busy = new Map();                    // id -> download progress 0..1
  let shared = {};                           // relay.json
  let unseen = 0;

  const saveOps = () => db.put("kv", ops, "ops").catch(() => {});

  // the list as it should look now: what GitHub has, plus changes still on their way
  function view() {
    const st = client && client.state;
    if (!st) return { items: [], byId: new Map(), entries: [] };
    if (view.st !== st) { view.st = st; view.base = R.parse(st.entries); }
    const v = view.base;
    let items = v.items;
    for (const o of ops) {
      if (o.k === "del") items = items.filter((it) => !o.ids.includes(it.id));
      if (o.k === "pin") items = items.map((it) => (o.ids.includes(it.id) ? Object.assign({}, it, { pinned: o.on }) : it));
      if (o.k === "name") items = items.map((it) => (it.id === o.id ? Object.assign({}, it, { name: o.name, kind: R.kindOf(o.name) }) : it));
    }
    return { items, byId: new Map(items.map((it) => [it.id, it])) };
  }

  // ================================================================ sending deletes, pins, renames, shared settings
  function pushOp(o) {
    o.n = ++opSeq + "-" + Date.now();
    ops.push(o);
    saveOps();
    draw();
    flushSoon(o.due ? o.due - Date.now() : 0);
    return o;
  }
  let flushTimer = 0;
  function flushSoon(ms) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, Math.max(0, ms || 0));
  }
  async function flush() {
    if (flushing || !client || !client.state) return;
    let due = ops.filter((o) => !o.due || o.due <= Date.now() + 20);
    const sweep = due.findIndex((o) => o.clear);         // alone in its commit: the one before it is exactly what an undo brings back
    if (sweep >= 0) due = sweep ? due.slice(0, sweep) : due.slice(0, 1);
    if (!due.length) {
      const next = Math.min(...ops.map((o) => o.due || 0));
      if (ops.length) flushSoon(next - Date.now());
      return;
    }
    flushing = true;
    let saved = null;
    try {
      await client.commit("relay: edit", async (v, st) => {
        const ch = new Map();
        const s = await client.settings(st);
        const before = JSON.stringify(s);
        const have = new Set(st.entries.map((e) => e.path));
        for (const o of due) {
          if (o.k === "del") {
            for (const id of o.ids) {
              const it = v.byId.get(id);
              if (!it) continue;
              for (const p of it.parts) ch.set(p.path, { path: p.path, remove: true });
              if (it.thumb) ch.set(it.thumb.path, { path: it.thumb.path, remove: true });
              if (it.pinned) ch.set("pins/" + id, { path: "pins/" + id, remove: true });
              s.garbage = (s.garbage || 0) + it.size;
              client.recent.delete(id);
              v.byId.delete(id);
              s.cleared = o.clear ? { tree: st.tree, at: Date.now() } : null;
            }
          } else if (o.k === "pin") {
            for (const id of o.ids) {
              if (!v.byId.has(id) || v.byId.get(id).pinned === o.on) continue;
              v.byId.get(id).pinned = o.on;
              const path = "pins/" + id;
              ch.set(path, o.on ? { path, content: "1" } : { path, remove: true });
            }
          } else if (o.k === "name") {
            const it = v.byId.get(o.id);
            if (!it || it.note || it.name === o.name) continue;
            for (const p of it.parts) {
              const bits = p.path.split("/");
              bits[2] = o.name;
              const to = bits.join("/");
              ch.set(p.path, { path: p.path, remove: true });
              ch.set(to, { path: to, sha: p.sha, size: p.size });
              p.path = to;
            }
            it.name = o.name;
          } else if (o.k === "set") {
            Object.assign(s, o.patch);
          }
        }
        if (!s.cleared) delete s.cleared;
        saved = s;
        if (JSON.stringify(s) !== before) ch.set(R.SETTINGS, { path: R.SETTINGS, content: JSON.stringify(s) });
        return [...ch.values()].filter((c) => !c.remove || have.has(c.path));
      });
      ops = ops.filter((o) => !due.includes(o));
      saveOps();
      setOnline(true);
      if (saved) shared = saved;
      readShared();
    } catch (e) {
      if (e.code === "network" || e.code === "server" || e.code === "limit" || e.code === "conflict") {
        if (e.code === "network") setOnline(false);
        flushSoon(e.code === "limit" ? e.retryAt - Date.now() : 6000);
      } else if (e.code === "auth" || e.code === "forbidden" || e.code === "missing") {
        needToken(e);
      } else {
        ops = ops.filter((o) => !due.includes(o));
        saveOps();
        toast("没改成（" + say(e) + "），已经还原。", { err: true });
      }
    } finally {
      flushing = false;
      draw();
      if (ops.some((o) => !due.includes(o))) flushSoon(100);
    }
  }
  function removeItems(list) {
    if (!list.length) return;
    const o = pushOp({ k: "del", ids: list.map((it) => it.id), due: Date.now() + UNDO });
    toast(list.length === 1 ? "已删除 " + nameOf(list[0]) : "已删除 " + list.length + " 个", {
      label: "撤销", ms: UNDO,
      go: () => {
        if (flushing && o.due <= Date.now()) return;
        ops = ops.filter((x) => x !== o);
        saveOps();
        draw();
      }
    });
  }
  // ---- everything at once, no questions; the same button then brings it all back until something new arrives.
  // relay.json remembers the tree from before, so the undo works on every device and does not run out.
  let clearing = false, clearAt = 0;
  const canUnclear = () => ops.some((o) => o.clear) || !!shared.cleared;
  function drawClear() {
    const b = $("clearBtn"), v = view(), any = v.items.length > 0 || !!(up && up.items.length), undo = clearing || (!any && canUnclear());
    b.disabled = clearing || (undo ? false : !v.items.length);
    if (b._undo !== undo) {
      b._undo = undo;
      b.classList.toggle("undo", undo);
      b.title = undo ? "撤回刚才的清空" : "一键清空";
      b.setAttribute("aria-label", b.title);
      b.querySelector("use").setAttribute("href", undo ? "#i-undo" : "#i-trash");
      setText(b.querySelector(".lbl"), undo ? "撤回" : "清空");
    }
    if (undo && loaded) setText($("empty"), clearing ? "正在放回来…" : "已经清空了。\n点上面的“撤回”，能全部放回来。");
  }
  function clearAll() {
    const list = view().items, left = up ? up.items.length : 0;
    if (!list.length) return;
    for (const o of ops) delete o.due;                   // what was just deleted one by one is not part of this
    pushOp({ k: "del", clear: true, ids: list.map((it) => it.id) });
    toast("已清空 " + list.length + " 个。" + (left ? "正在传的 " + left + " 个还会传完。" : ""), left ? { label: "撤回", ms: 8000, go: unclear } : {});
  }
  async function unclear() {
    if (clearing) return;
    clearing = true;
    drawClear();
    try {
      while (flushing) await sleep(80);
      const o = ops.find((x) => x.clear);
      if (o) { ops = ops.filter((x) => x !== o); saveOps(); toast("已撤回。"); return; }     // never left this device
      const n = await client.unclear();
      await readShared();
      toast(n ? "已撤回，" + n + " 个都放回来了。" : "没有可以撤回的。");
    } catch (e) {
      if (e.code === "gone") { shared.cleared = null; pushOp({ k: "set", patch: { cleared: null } }); toast("撤不回来了，那批东西已经从 GitHub 上清掉了。", { err: true }); }
      else toast("没撤回来，" + say(e) + "。再点一次试试。", { err: true });
    } finally { clearing = false; clearAt = Date.now(); draw(); }
  }
  $("clearBtn").addEventListener("click", () => {
    if (Date.now() - clearAt < 600) return;              // a double tap must not undo what it just did
    clearAt = Date.now();
    if ($("clearBtn")._undo) unclear(); else clearAll();
  });
  function pinItems(list, on) {
    pushOp({ k: "pin", ids: list.map((it) => it.id), on });
    toast(on ? "已置顶，自动清理时也会留着。" : "已取消置顶。");
  }
  const nameOf = (it) => (it.note ? "“" + short(texts.get(it.id) || "文字", 14) + "”" : short(it.name, 40));

  // ================================================================ keeping up with GitHub
  let pollTimer = 0, polling = false, lastTouch = Date.now(), misses = 0;
  function nextPoll() {
    if (misses) return Math.min(30000, 2500 * Math.pow(2, Math.min(misses, 4) - 1));
    if (document.hidden) return 15000;
    const idle = Date.now() - lastTouch;
    return coming.size || idle < 2 * 60000 ? 1500 : idle > 10 * 60000 ? 8000 : 2500;
  }
  function schedule(ms) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, ms === undefined ? nextPoll() : ms); }
  async function poll() {
    if (!client || polling) return;
    polling = true;
    let wait;
    try {
      await client.poll();
      misses = 0;
      setOnline(true);
      banner("token", null);
      if (!loaded) { loaded = true; draw(); }
      afterPoll();
    } catch (e) {
      if (e.code === "auth" || e.code === "forbidden" || e.code === "missing") { needToken(e); wait = 60000; }
      else if (e.code === "limit") wait = Math.max(5000, e.retryAt - Date.now());
      else { misses++; setOnline(false); }
    } finally {
      polling = false;
      schedule(wait);
    }
  }
  function setOnline(v) {
    if (online === v) return;
    online = v;
    if (v && up) up.resume();
    if (v && ops.length) flushSoon();
    drawMeta();
  }
  function needToken(e) {
    banner("token", { bad: true, text: say(e) + "。", label: "换令牌", go: changeToken });
  }
  async function afterPoll() {
    await readShared();
    client.repair().catch(() => {});
    tidy();
    autosave();
  }
  async function readShared() {
    try { shared = await client.settings(); } catch (e) { /* next time */ }
    drawClear();
  }
  // old things go away by themselves (if asked to), and the leftovers in git's history now and then
  let tidyAt = 0;
  async function tidy() {
    if (Date.now() < tidyAt || document.hidden || ops.length || !up || up.items.length) return;
    tidyAt = Date.now() + 10 * 60000;
    if (shared.autoDays) {
      const old = view().items.filter((it) => !it.pinned && it.stamp < Date.now() - shared.autoDays * 86400000);
      if (old.length) {
        pushOp({ k: "del", ids: old.map((it) => it.id) });
        toast("自动清理了 " + old.length + " 个 " + shared.autoDays + " 天前的。");
        tidyAt = Date.now() + 60000;
        return;
      }
    }
    const g = shared.garbage || 0;
    if (shared.cleared && !view().items.length) return;  // "撤回" is still on offer and lives in the history
    if (g > 200 * 1048576 || (g > 0 && Date.now() - (shared.squashed || 0) > 7 * 86400000)) {
      await sleep(2000 + Math.random() * 8000);
      if (ops.length || up.items.length) return;
      try { if (((await client.settings()).garbage || 0) > 0) await client.squash(); await readShared(); } catch (e) { /* another day */ }
    }
  }
  function onState(next, prev, quiet) {
    if (channel && !quiet) channel.postMessage({ type: "state" });
    if (prev) {
      const before = new Set(R.parse(prev.entries).items.map((it) => it.id));
      const got = R.parse(next.entries).items.filter((it) => !before.has(it.id) && !mine.has(it.id) && it.dev !== device && next.message !== "relay: restore");
      if (got.length) arrived(got);
    }
    draw();
    readLive();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {                   // let the browser finish uploads without the page, where it knows how
      if (up && up.items.some((q) => q.state !== "fail") && navigator.serviceWorker) {
        navigator.serviceWorker.ready.then((r) => r.sync && r.sync.register("relay-upload")).catch(() => {});
      }
      return;
    }
    lastTouch = Date.now();
    if (unseen) { unseen = 0; document.title = "中转站"; if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {}); }
    if (client) { misses = 0; schedule(0); }
    draw();
  });
  window.addEventListener("online", () => { misses = 0; if (client) schedule(0); if (up) up.resume(); });
  window.addEventListener("offline", () => setOnline(false));
  for (const ev of ["pointerdown", "keydown"]) window.addEventListener(ev, () => { lastTouch = Date.now(); }, { passive: true });

  // ---- something came from another device
  async function arrived(got) {
    got.forEach((it) => freshIds.add(it.id));
    if (document.hidden) {
      unseen += got.length;
      document.title = "(" + unseen + ") 中转站";
      if (navigator.setAppBadge) navigator.setAppBadge(unseen).catch(() => {});
    }
    const it = got[got.length - 1], from = it.dev ? who(it.dev) + "发来" : "收到";
    let what = got.length > 1 ? from + " " + got.length + " 个" : from + " " + short(it.name, 40), opt = { ms: 6000 };
    if (got.length === 1) {
      if (it.note) {
        let t = "";
        try { t = await textOf(it); } catch (e) { /* shown without the words */ }
        what = from + "文字" + (t ? "：" + short(t, 60) : "");
        opt = { ms: 9000, label: "复制", go: () => copyOne(it) };
      } else if (it.kind === "image") opt = { ms: 9000, label: "复制", go: () => copyOne(it) };
      else opt = { ms: 9000, label: isApple ? "保存" : "下载", go: () => saveItems([it]) };
    }
    if (document.hidden && (await db.get("kv", "notify").catch(() => false)) && window.Notification && Notification.permission === "granted" && navigator.serviceWorker) {
      const reg = await navigator.serviceWorker.ready;
      reg.showNotification("中转站", { body: what, icon: "icon-192.png", badge: "icon-192.png", tag: "relay-new", renotify: true }).catch(() => {});
    }
    toast(what, Object.assign({ soft: true }, opt));
  }

  // ================================================================ rows
  const listEl = $("list");
  // previews and words are fetched a little before they scroll into view, whichever box does the scrolling
  let watcher = null;
  function watch() {
    if (!window.IntersectionObserver) return;
    if (watcher) watcher.disconnect();
    watcher = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) { const f = e.target._fill; e.target._fill = null; watcher.unobserve(e.target); if (f) f(); }
    }, { root: wideMQ.matches ? $("app") : null, rootMargin: "700px 0px" });
    for (const r of rows.values()) if (r.li._fill) watcher.observe(r.li);
  }
  watch();
  function whenSeen(el, fill) { if (watcher) { el._fill = fill; watcher.observe(el); } else fill(); }

  function badge(name, kind) {
    const zh = { audio: "音频", video: "视频" }[kind], ext = R.extOf(name);
    return h("span", { class: "badge" + (zh || !ext ? " zh" : ""), text: zh || (ext ? ext.toUpperCase().slice(0, 5) : "文件") });
  }
  function act(ic, label, go, cls) {
    return h("button", { class: "act" + (cls ? " " + cls : ""), type: "button", "aria-label": label, title: label, onclick: (e) => { e.stopPropagation(); go(e.currentTarget); } },
      icon(ic), h("span", { class: "lbl", text: label }));
  }
  function flash(btn, ok, ic) {
    if (!btn || !btn.isConnected) return;
    clearTimeout(btn._t);
    btn.classList.toggle("ok", ok);
    btn.classList.toggle("bad", !ok);
    setIcon(btn, ok ? "check" : "x");
    btn._t = setTimeout(() => { btn.classList.remove("ok", "bad"); setIcon(btn, ic); }, 1600);
  }
  const canCopy = (it) => it.note || it.kind === "image" || it.kind === "text" || it.kind === "pdf";

  function makeRow(id, note, kind, name) {
    const r = { id, note, kind };
    r.li = h("li", { class: "row" + (note ? " note" : ""), "data-id": id });
    r.check = h("span", { class: "check" }, icon("check"));
    r.track = h("div", { class: "track", hidden: true }, h("i"));
    r.sub = h("div", { class: "sub" });
    r.acts = h("div", { class: "acts" });
    if (note) {
      r.text = h("div", { class: "text wait", text: "…" });
      r.li.append(r.check, r.text, r.sub, r.acts, r.track);
    } else {
      r.thumb = h("div", { class: "thumb" + (kind === "pdf" ? " page1" : "") }, badge(name, kind));
      r.name = h("div", { class: "name" });
      r.pv = h("div", { class: "pv", hidden: true });
      r.li.append(r.check, r.thumb, h("div", { class: "info" }, r.name, r.sub, r.pv), r.acts, r.track);
    }
    r.li.addEventListener("click", (e) => {
      if (e.target.closest("a")) return;
      if (r.pending) return;
      if (selecting) toggle(r.id); else openViewer(r.id);
    });
    r.li.addEventListener("contextmenu", (e) => {
      if (e.target.closest("a") || r.pending || selecting) return;
      e.preventDefault();
      if (!finePointer && holdable(r)) return;                // a finger resting here picks the thing up instead
      openMenu(r.id, e.clientX, e.clientY);
    });
    if (finePointer) {
      r.li.addEventListener("pointerenter", () => readyDrag(r.id));
      r.li.addEventListener("dragstart", (e) => dragOut(e, r));
      r.li.addEventListener("dragend", () => { draggingOut = false; });
    } else {
      r.li.addEventListener("pointerdown", () => { const it = view().byId.get(r.id); if (it && !selecting) lift(r, it); }, { passive: true });
      r.li.addEventListener("dragstart", (e) => pickUp(e, r));
    }
    return r;
  }
  function setThumb(r, src) {
    if (r.pic) return;
    r.pic = true;
    const img = h("img", { alt: "", draggable: "false" });
    img.onload = () => {
      const kids = [img];
      if (r.kind === "video") kids.push(h("span", { class: "play" }, icon("play")));
      r.thumb.replaceChildren(...kids);
    };
    img.onerror = () => { r.pic = false; };
    img.src = src;
  }
  async function fillRow(r) {
    const it = view().byId.get(r.id);
    if (!it) return;
    try {
      if (it.note || (it.kind === "text" && it.size <= TEXT_PEEK)) {
        showText(r, await textOf(it));
      } else if (!r.pic && !thumbsHere.has(it.id) && it.thumb) {
        const b = await client.getPart(it.thumb.sha, it.thumb.size);
        setThumb(r, it.thumb.b64 ? "data:image/jpeg;base64," + (await b.text()) : URL.createObjectURL(b));
      } else if (!r.pic && it.kind === "image" && it.size < 1.5e6 && !["heic", "heif"].includes(R.extOf(it.name))) {
        setThumb(r, URL.createObjectURL(await client.getFile(it)));
      }
    } catch (e) {
      setTimeout(() => { if (r.li.isConnected) whenSeen(r.li, () => fillRow(r)); }, 8000);
    }
  }
  function showText(r, t) {
    const words = t.replace(/\s+$/, "");
    if (r.note) { r.text.classList.remove("wait"); linkify(r.text, words.slice(0, 1200)); }
    else { linkify(r.pv, words.slice(0, 600).replace(/\n\s*\n/g, "\n").trim()); r.pv.hidden = !words; }
  }
  function linkify(el, text) {
    el.textContent = "";
    let last = 0;
    for (const m of text.matchAll(URL_RE)) {
      const url = m[0].replace(/[.,;:!?)\]}'"]+$/, "");
      if (url.length < 11) continue;
      el.append(text.slice(last, m.index), h("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: url }));
      last = m.index + url.length;
    }
    el.append(text.slice(last));
  }
  function textOf(it) {
    if (texts.has(it.id)) return Promise.resolve(texts.get(it.id));
    if (!textJobs.has(it.id)) {
      const p = client.getText(it).then((t) => { texts.set(it.id, t); if (query) drawSoon(); return t; });
      p.catch(() => {}).then(() => textJobs.delete(it.id));
      textJobs.set(it.id, p);
    }
    return textJobs.get(it.id);
  }

  // ================================================================ drawing the list
  let drawing = false;
  function drawSoon() { if (!drawing) { drawing = true; requestAnimationFrame(() => { drawing = false; draw(); }); } }

  function inFilter(it) {
    if (filter === "all") return true;
    const k = it.note ? "note" : it.kind;
    if (filter === "pics") return k === "image" || k === "video";
    if (filter === "words") return k === "note" || k === "text";
    return !["image", "video", "note", "text"].includes(k);
  }
  function matches(it) {
    if (!query) return true;
    const hay = ((it.name || "") + "\n" + (texts.get(it.id) || it.text || "") + "\n" + (it.dev || "")).toLowerCase();
    return query.split(/\s+/).every((w) => hay.includes(w));
  }
  function draw() {
    if (!client || $("app").hidden) return;
    const v = view();
    const sending = up ? up.items.filter((q) => !v.byId.has(q.id)) : [];
    const all = v.items.concat(sending.map((q) => ({
      id: q.id, stamp: q.stamp, dev: "", note: q.note, name: q.name, size: q.size, kind: q.note ? "note" : R.kindOf(q.name), q, text: q.text, pinned: false
    })));
    all.sort((a, b) => b.stamp - a.stamp || (a.id < b.id ? 1 : -1));
    for (const id of selected) if (!v.byId.has(id)) selected.delete(id);
    if (selecting && !v.items.length) setSelecting(false);

    // filter row
    const count = { all: all.length, pics: 0, words: 0, files: 0 };
    let videos = 0;
    for (const it of all) {
      if (it.note || it.kind === "text") count.words++;
      else if (it.kind === "image" || it.kind === "video") { count.pics++; if (it.kind === "video") videos++; }
      else count.files++;
    }
    const cats = ["pics", "words", "files"].filter((k) => count[k]);
    if (filter !== "all" && !count[filter] && !finding) {
      const l = filterLayer;
      filter = "all";
      filterLayer = null;
      if (l && layers[layers.length - 1] === l) closeLayer();
    }
    FILTERS.pics = videos ? "图片视频" : "图片";
    const images = v.items.filter((it) => it.kind === "image");
    const showBar = (cats.length > 1 && all.length > 4) || filter !== "all";
    $("bar").hidden = finding || (!showBar && images.length < 2);
    $("chips").hidden = !showBar;
    if (showBar) {
      const names = Object.assign({ all: "全部" }, FILTERS);
      const want = ["all"].concat(cats).map((k) => k + ":" + names[k] + ":" + (filter === k)).join();
      if ($("chips")._want !== want) {
        $("chips")._want = want;
        $("chips").replaceChildren(...["all"].concat(cats).map((k) => h("button", {
          class: "chip", type: "button", "aria-pressed": String(filter === k), onclick: () => setFilter(k)
        }, h("span", { text: names[k] }))));
      }
    }
    $("copyAll").hidden = images.length < 2 || selecting;
    const shown = all.filter((it) => (finding ? matches(it) : inFilter(it)));
    const grid = !finding && filter === "pics";
    listEl.classList.toggle("grid", grid);

    // rows, newest first, pinned on top
    const want = [], used = new Set(), usedDays = new Set();
    const head = (key, label, ids) => {
      let d = days.get(key);
      if (!d) {
        d = { ids };
        d.lab = h("span");
        d.btn = h("button", { class: "link", type: "button", onclick: () => {
          const on = !d.ids.every((id) => selected.has(id));
          d.ids.forEach((id) => (on ? selected.add(id) : selected.delete(id)));
          draw();
        } });
        d.li = h("li", { class: "day" }, d.lab, d.btn);
        days.set(key, d);
      }
      d.ids = ids;
      setText(d.lab, label);
      setText(d.btn, ids.length && ids.every((id) => selected.has(id)) ? "取消" : "全选");
      d.btn.hidden = !ids.length;
      usedDays.add(key);
      want.push(d.li);
    };
    const put = (it) => {
      let r = rows.get(it.id);
      if (!r || r.note !== it.note || (!it.note && r.kind !== it.kind)) {
        if (r) r.li.remove();
        r = makeRow(it.id, it.note, it.kind, it.name);
        rows.set(it.id, r);
      }
      updateRow(r, it);
      used.add(it.id);
      want.push(r.li);
    };
    const ids = (l) => l.filter((it) => !it.q).map((it) => it.id);
    const pinned = shown.filter((it) => it.pinned), rest = shown.filter((it) => !it.pinned);
    if (pinned.length) { head("pinned", "置顶", ids(pinned)); pinned.forEach(put); }
    let i = 0;
    while (i < rest.length) {
      const key = dayKey(new Date(rest[i].stamp));
      let j = i;
      while (j < rest.length && dayKey(new Date(rest[j].stamp)) === key) j++;
      const part = rest.slice(i, j);
      head(key, dayLabel(new Date(part[0].stamp)), ids(part));
      part.forEach(put);
      i = j;
    }
    for (const [id, r] of rows) {
      if (used.has(id)) continue;
      r.li.remove();
      if (!v.byId.has(id) && !ops.some((o) => o.k === "del" && o.ids.includes(id))) { rows.delete(id); dropDrag(id); }
    }
    for (const [k, d] of days) if (!usedDays.has(k)) { d.li.remove(); days.delete(k); }
    want.forEach((el, n) => { if (listEl.children[n] !== el) listEl.insertBefore(el, listEl.children[n] || null); });
    while (listEl.children.length > want.length) listEl.lastElementChild.remove();

    const empty = $("empty");
    empty.hidden = !!shown.length || (!loaded && !all.length && online);
    if (!empty.hidden) {
      setText(empty, all.length ? (query ? "没有找到“" + query + "”。" : "没有这一类。")
        : "还没有东西。\n" + (narrow() ? "在下面输入文字，或者选图片、文件" : "在上面输入文字，或者粘贴、拖入图片和文件") + "，\n其他设备几秒内就能拿到。");
    }
    $("findBtn").disabled = !all.length;
    $("selectBtn").disabled = !v.items.length;
    drawClear();
    document.body.classList.toggle("selecting", selecting);
    drawSel();
    drawHead();
    drawMeta();
    if (vId && !v.byId.has(vId)) closeViewer();
  }
  function updateRow(r, it) {
    const q = it.q;
    r.pending = !!q;
    r.li.classList.toggle("pending", !!q);
    r.li.classList.toggle("selected", selecting && selected.has(it.id));
    if (finePointer && !q && !it.note) r.li.draggable = true;
    if (freshIds.has(it.id) && !document.hidden) { freshIds.delete(it.id); r.li.classList.add("fresh"); setTimeout(() => r.li.classList.remove("fresh"), 3200); }
    if (r.name) setText(r.name, it.name);
    r.li.setAttribute("aria-label", it.note ? "文字" : it.name);
    // buttons
    r.li.classList.toggle("open", vId === it.id && docked());
    const brief = narrow() || !finePointer;  // fingers: fewer, and everything else behind "更多"
    const mode = q ? "q:" + q.state : "ok:" + it.kind + (it.pinned ? "p" : "") + brief;
    if (r.mode !== mode) {
      r.mode = mode;
      const get = () => view().byId.get(r.id);
      if (q) {
        r.acts.replaceChildren(...[
          q.state === "fail" && !["empty", "large"].includes(q.error) ? act("again", "重试", () => up.retry(r.id)) : null,
          q.state === "commit" ? null : act("x", q.state === "fail" ? "移除" : "取消", () => up.cancel(r.id))
        ].filter(Boolean));
      } else {
        // the system's share sheet, one tap away on phones and tablets whose browser can hand files to it
        const canCopyHere = canCopy(it) && !(brief && it.kind === "pdf"), share = canShareFiles && !finePointer && !isApple && !it.note;
        r.acts.replaceChildren(...[
          canCopyHere ? act("copy", it.kind === "pdf" ? "复制文字" : "复制", (b) => copyOne(get(), b)) : null,
          !brief && (it.kind === "video" || it.kind === "audio") ? act("play", "播放", () => openViewer(r.id)) : null,
          share ? act("share", "分享", (b) => shareItems([get()], b)) : null,
          it.note || (brief && share && canCopyHere) ? null : act("down", isApple ? "保存" : "下载", (b) => saveItems([get()], b)),
          brief ? act("more", "更多", (b) => { const x = b.getBoundingClientRect(); openMenu(r.id, x.right - 200, x.bottom + 4); })
            : act("trash", "删除", () => removeItems([get()].filter(Boolean)), "del")
        ].filter(Boolean));
      }
    }
    // picture and words
    const local = thumbsHere.get(it.id) || (q && q.thumb ? "data:image/jpeg;base64," + q.thumb : null);
    if (local && r.thumb) setThumb(r, local);
    if (q && it.note && !r.said) { r.said = true; texts.set(it.id, q.text); showText(r, q.text); }
    if (!q && !r.asked) { r.asked = true; whenSeen(r.li, () => { fillRow(r); liftSoon(r); }); }
    if (!finePointer && !q) {
      r.li.draggable = !!(it.note || (it.kind === "text" && it.size <= TEXT_PEEK));
      if (r.grab && r.grab._name !== it.name) letGo(r);
    }
    updateSub(r, it);
  }
  function updateSub(r, it) {
    const q = it.q;
    let p = null;
    if (q) {
      p = up.progress(q);
      let t, cls = "busy";
      if (q.state === "fail") { t = failWords[q.error] || "没传上去"; cls = "bad"; }
      else if (up.stopped) t = "等着重新连接";
      else if (up.pause === "limit") t = "GitHub 限速，" + clock(up.wakeAt) + " 继续";
      else if (up.pause === "network" || !online) t = "没有网络，连上后自动继续";
      else if (client.hold > Date.now() && p === 0) t = "排队中，GitHub 一分钟只收几十个";
      else if (q.state === "commit") t = "保存中…";
      else if (q.state === "up") t = p >= 1 ? "保存中…" : "上传中 " + Math.floor(p * 100) + "%";
      else t = q.note ? "发送中…" : "等待上传";
      const s = (it.note ? "" : fmtSize(it.size) + "  ·  ");
      if (r.subT !== s + t) { r.subT = s + t; r.sub.replaceChildren(s, h("span", { class: cls, text: t })); }
    } else {
      p = busy.has(it.id) ? busy.get(it.id) : null;
      const bits = [];
      if (!it.note) bits.push(fmtSize(it.size));
      bits.push(it.pinned ? dayLabel(new Date(it.stamp)).replace(/  周.$/, "") + " " + clock(it.stamp) : clock(it.stamp));
      if (it.dev && it.dev !== device) bits.push(it.dev);
      const s = bits.join("  ·  ") + (p !== null ? "  ·  读取中 " + Math.floor(p * 100) + "%" : "");
      const key = s + it.pinned;
      if (r.subT !== key) {
        r.subT = key;
        r.sub.replaceChildren(...(it.pinned ? [h("span", { class: "pinmark" }, icon("pin")), " "] : []), s);
      }
    }
    const on = p !== null && !(q && (q.state === "fail" || (q.state === "wait" && !p) || q.note));
    r.track.hidden = !on;
    if (on) setTrack(r.track, p);
  }
  function setTrack(el, p) {                 // full but not finished: it breathes
    el.firstChild.style.transform = "scaleX(" + Math.min(1, Math.max(.015, p)) + ")";
    el.classList.toggle("wait", p >= 1);
  }

  // ================================================================ one bar for everything on its way out
  let upTimer = 0, upSeen = false, upDone = 0;
  const spell = (sec) => (sec < 60 ? Math.max(1, sec < 20 ? Math.round(sec) : Math.round(sec / 5) * 5) + " 秒" : Math.round(sec / 60) + " 分钟");
  function drawUp() {
    if (!up) return;
    const s = up.sum(), going = s.n > s.ready, bar = $("upbar"), now = Date.now();
    clearTimeout(upTimer);
    if (going) {
      upTimer = setTimeout(drawUp, 300);
      upDone = 0;
      if (!upSeen && now - s.since < 250) return;       // most texts are gone before a bar would help
      upSeen = true;
      const files = s.files > 0, count = s.n > 1 ? s.n + " 个" : files ? short(s.name, 26) : "文字";
      const stuck = up.stopped ? "等着换令牌" : !online || up.pause === "network" ? "没有网络，连上后自动继续" : up.pause === "limit" ? "GitHub 限速，" + clock(up.wakeAt) + " 继续" : "";
      setText($("upText"), stuck || (s.saving ? "正在保存 " : "正在上传 ") + count);
      setText($("upNum"), Math.floor(s.p * 100) + "%" + (!stuck && s.left >= 3 && !s.saving ? "  ·  还要约 " + spell(s.left) : ""));
      setTrack($("upTrack"), s.p);
      $("upTrack").classList.toggle("wait", !stuck && s.saving);
      const hint = !stuck && !finePointer && s.left > 10;
      $("upHint").hidden = !hint;
      if (hint) setText($("upHint"), "切到别的 App 会暂停，回到这里自动接着传。");
      bar.classList.toggle("bad", !!stuck);
      bar.hidden = false;
      return;
    }
    if (upSeen && !upDone) {
      upDone = now;
      const failed = up.items.some((q) => q.state === "fail");
      if (s.ready && !failed) {
        setText($("upText"), s.files ? "已传好" + (s.n > 1 ? " " + s.n + " 个" : "") : "已发送");
        setText($("upNum"), "");
        setTrack($("upTrack"), 1);
        $("upTrack").classList.remove("wait");
        $("upHint").hidden = true;
        bar.classList.remove("bad");
      } else upDone = 1;
    }
    if (upSeen && now - upDone < 1600) { upTimer = setTimeout(drawUp, 200); return; }
    upSeen = false;
    bar.hidden = true;
  }

  // ---- what the other devices are sending right now. They say so every half minute; in between it is worked out
  const coming = new Map();                  // device id -> {sha, seen, dev, n, name, size, sent, rate, at}
  let comingTimer = 0;
  async function readLive() {
    const list = ((view.base && view.base.live) || []).filter((l) => !up || l.uid !== up.uid);
    for (const id of [...coming.keys()]) if (!list.some((l) => l.uid === id)) coming.delete(id);
    await Promise.all(list.map(async (l) => {
      if (coming.has(l.uid) && coming.get(l.uid).sha === l.sha) return;
      try {
        const j = JSON.parse(await (await client.getPart(l.sha, l.size)).text());
        if (Math.abs(Date.now() - j.at) < 10 * 60000) coming.set(l.uid, Object.assign({}, coming.get(l.uid), j, { sha: l.sha, seen: Date.now(), dev: l.dev }));
      } catch (e) { /* next time */ }
    }));
    drawComing();
  }
  function drawComing() {
    clearTimeout(comingTimer);
    const box = $("coming"), now = Date.now(), want = [];
    for (const [id, c] of coming) {
      if (now - c.seen > 75000) { coming.delete(id); continue; }       // it went quiet: phone locked, page closed
      const p = c.p = Math.max(c.p || 0, Math.min(.98, (c.sent + (c.rate * (now - c.seen + 1500)) / 1000) / (c.size || 1)) || 0);
      if (!c.li) {
        c.track = h("div", { class: "track" }, h("i"));
        c.t = h("div", { class: "name" });
        c.s = h("div", { class: "sub" });
        c.li = h("li", { class: "row coming1" }, h("div", { class: "thumb" }, icon("in")), h("div", { class: "info" }, c.t, c.s), c.track);
      }
      setText(c.t, who(c.dev || "另一台设备") + "正在上传 " + (c.n > 1 ? c.n + " 个" : short(String(c.name || "文件"), 40)));
      setText(c.s, fmtSize(+c.size || 0) + "  ·  " + (p < .98 ? "约 " + Math.floor(p * 100) + "%" : "马上就好"));
      setTrack(c.track, p);
      want.push(c.li);
    }
    box.hidden = !want.length;
    if (want.length !== box.children.length || want.some((el, i) => box.children[i] !== el)) box.replaceChildren(...want);
    if (want.length) comingTimer = setTimeout(drawComing, 500);
  }

  let upSig = "";
  function uploadChanged() {
    const sig = up.items.map((q) => q.id + q.state + (q.thumb ? 1 : 0)).join() + up.pause + !!up.stopped;
    if (sig !== upSig) { upSig = sig; drawSoon(); drawUp(); keepAwake(); return; }
    if (!uploadChanged.t) {
      uploadChanged.t = requestAnimationFrame(() => {
        uploadChanged.t = 0;
        for (const q of up.items) { const r = rows.get(q.id); if (r && r.pending) updateSub(r, { q, note: q.note, size: q.size, id: q.id }); }
        drawUp();
      });
    }
  }
  const FILTERS = { pics: "图片视频", words: "文字", files: "文件" };
  function drawMeta() {
    if (!client) return;
    const v = view();
    let t, warn = false;
    const tell = (l) => l.length + " 个  ·  " + fmtSize(l.reduce((a, it) => a + it.size, 0));
    if (selecting) { const l = chosen(); t = l.length ? fmtSize(l.reduce((a, it) => a + it.size, 0)) : "点一下就选中"; }
    else if (!online) { t = v.items.length ? "离线，显示的是上次的内容" : "连不上 GitHub，正在重试"; warn = true; }
    else if (!loaded && !v.items.length) t = "正在连接…";
    else t = tell(filter === "all" || finding ? v.items : v.items.filter(inFilter));
    setText($("meta"), t);
    $("meta").classList.toggle("warn", warn);
  }
  // the title line says where you are, with a way back whenever that isn't the start
  function drawHead() {
    const sub = selecting || finding || filter !== "all";
    $("backBtn").hidden = !sub;
    $("title").hidden = finding && !selecting;
    $("finder").hidden = !finding || selecting;
    $("topact").hidden = selecting || finding;
    $("selAll").hidden = !selecting;
    setText($("hTitle"), selecting ? "已选 " + selected.size + " 个" : filter !== "all" ? FILTERS[filter] : "中转站");
    document.body.classList.toggle("finding", finding);
  }
  $("backBtn").addEventListener("click", () => { if (selecting) setSelecting(false); else if (finding) setFinding(false); else setFilter("all"); });
  let filterLayer = null;
  function setFilter(k) {
    if (k === filter) return;
    if (k === "all") {
      const l = filterLayer;
      if (l && layers[layers.length - 1] === l) { closeLayer(); return; }
      filterLayer = null;                    // something is open above it: its step in the history just does nothing later
    }
    filter = k;
    if (k !== "all" && !filterLayer) {
      const l = openLayer(() => { if (filterLayer !== l) return; filterLayer = null; filter = "all"; draw(); });
      filterLayer = l;
    }
    draw();
    toTop();
  }
  function toTop(soft) { (wideMQ.matches ? $("app") : window).scrollTo({ top: 0, behavior: soft ? "smooth" : "auto" }); }

  // ================================================================ choosing several
  let selLayer = null, findLayer = null;
  function setSelecting(on) {
    if (selecting === on) return;
    if (!on) { closeTo(selLayer); return; }
    selecting = true;
    selLayer = openLayer(() => { selecting = false; selected.clear(); $("selbar").hidden = true; clearPile(); draw(); });
    $("selbar").hidden = false;
    draw();
  }
  function toggle(id) { if (selected.has(id)) selected.delete(id); else selected.add(id); draw(); }
  function chosen() { return view().items.filter((it) => selected.has(it.id)); }
  function shownIds() { return [...listEl.querySelectorAll(".row:not(.pending)")].map((li) => li.dataset.id); }
  function drawSel() {
    if (!selecting) return;
    const list = chosen(), on = shownIds();
    setText($("selAll"), on.length && on.every((id) => selected.has(id)) ? "全不选" : "全选");
    $("selCopy").disabled = !list.some(canCopy);
    for (const b of ["selDown", "selPin", "selDel"]) $(b).disabled = !list.length;
    drawPile(list);
    const off = list.length && list.every((it) => it.pinned);
    $("selPin").querySelector(".lbl").textContent = off ? "取消置顶" : "置顶";
  }
  $("selectBtn").addEventListener("click", () => setSelecting(!selecting));
  $("selDone").addEventListener("click", () => setSelecting(false));
  $("selAll").addEventListener("click", () => {
    const on = shownIds(), all = on.every((id) => selected.has(id));
    on.forEach((id) => (all ? selected.delete(id) : selected.add(id)));
    draw();
  });
  $("selCopy").addEventListener("click", () => copyMany(chosen()));
  $("selDown").addEventListener("click", () => saveItems(chosen(), $("selDown")));
  $("selPin").addEventListener("click", () => { const l = chosen(); const off = l.every((it) => it.pinned); setSelecting(false); pinItems(l, !off); });
  $("selDel").addEventListener("click", () => { const l = chosen(); setSelecting(false); removeItems(l); });

  // ================================================================ search
  function setFinding(on) {
    if (finding === on) return;
    if (!on) { closeTo(findLayer); return; }
    finding = true;
    findLayer = openLayer(() => { finding = false; query = ""; $("find").value = ""; draw(); });
    draw();
    toTop();
    $("find").focus();
    // newest first, a few at a time: GitHub doesn't like hundreds of requests at once
    const need = view().items.filter((it) => (it.note || (it.kind === "text" && it.size <= TEXT_PEEK)) && !texts.has(it.id)).reverse();
    const read = async () => { while (finding && need.length) await textOf(need.shift()).catch(() => {}); };
    for (let i = 0; i < 6; i++) read();
  }
  $("findBtn").addEventListener("click", () => setFinding(!finding));
  $("findClose").addEventListener("click", () => {
    if (!$("find").value) { setFinding(false); return; }
    $("find").value = query = "";
    draw();
    $("find").focus();
  });
  $("find").addEventListener("input", () => { query = $("find").value.trim().toLowerCase(); draw(); });

  // ================================================================ menu (long press, right click)
  const menuwrap = $("menuwrap"), menu = $("menu");
  function openMenu(id, x, y, inViewer) {
    const it = view().byId.get(id);
    if (!it) return;
    if (!toastDo || toastEl._soft) hideToast();
    const rowsOf = [
      inViewer ? null : ["open", "打开", () => openViewer(id), "after"],
      canCopy(it) ? ["copy", it.kind === "image" || it.note ? "复制" : "复制文字", () => copyOne(it)] : null,
      it.note ? null : ["down", isApple ? "保存" : "下载", () => saveItems([it])],
      canShareFiles || (it.note && navigator.share) ? ["share", "分享到其他 App", () => shareItems([it])] : null,
      ["pin", it.pinned ? "取消置顶" : "置顶", () => pinItems([it], !it.pinned)],
      it.note ? null : ["pen", "重命名", () => rename(it), "after"],
      inViewer ? null : ["pick", "多选", () => { setSelecting(true); toggle(id); }, "after"],
      ["trash", "删除", () => removeItems([it]), "after", "del"]
    ].filter(Boolean);
    menu.replaceChildren(h("div", { class: "mname", text: it.note ? short(texts.get(id) || "文字", 30) : it.name }),
      ...rowsOf.map(([ic, label, go, after, cls]) => h("button", { type: "button", role: "menuitem", class: cls || "", onclick: () => {
        if (after === "after") closeLayer().then(go);
        else { go(); closeLayer(); }
      } }, icon(ic), label)));
    if (!finePointer) {
      const say = canLift(it) ? "按住这张图，可以直接拖到别的 App 或系统的中转站。" + (heavy(it) ? "它超过 10MB，鸿蒙拖不动，拖出去的会是压小一点的 JPG；要原图请点下载。" : "") : it.note || it.kind === "text" ? "按住它，可以把文字直接拖到别的 App。"
        : isHarmony && !canShareFiles ? "鸿蒙的网页拖不出这种文件，也拉不起系统的分享。先点下载，再到浏览器的“下载管理”或“文件管理”里点它的分享。" : "";
      if (say) menu.append(h("p", { class: "mhint", text: say }));
    }
    const low = narrow();
    if (low) menu.append(h("button", { class: "stop", type: "button", onclick: () => closeLayer() }, "取消"));
    menuwrap.classList.toggle("low", low);
    menuwrap.hidden = false;
    menu.style.left = menu.style.top = "";
    if (!low) {
      menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + "px";
    }
    openLayer(() => { menuwrap.hidden = true; menu.replaceChildren(); lockScroll(); });
    lockScroll();
    menuOpened = Date.now();
    if (!low) menu.querySelector("button").focus({ preventScroll: true });
  }
  let menuOpened = 0;
  menuwrap.addEventListener("click", (e) => { if (e.target === menuwrap && Date.now() - menuOpened > 350) closeLayer(); });
  menuwrap.addEventListener("contextmenu", (e) => { e.preventDefault(); });
  menu.addEventListener("keydown", (e) => {
    const b = [...menu.querySelectorAll("button")], i = b.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); b[(i + 1) % b.length].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); b[(i - 1 + b.length) % b.length].focus(); }
    trapTab(menu, e);
  });
  async function rename(it) {
    const ext = R.extOf(it.name);
    const name = await ask({ title: "重命名", input: "text", value: it.name, select: it.name.length - (ext ? ext.length + 1 : 0), ok: "改名" });
    if (!name) return;
    let n = R.cleanName(name);
    if (ext && !R.extOf(n)) n += "." + ext;
    if (n !== it.name) pushOp({ k: "name", id: it.id, name: n });
  }

  // ================================================================ getting a file, with progress on its row
  async function fetchItem(it, quiet) {
    if (quiet) return client.getFile(it);
    busy.set(it.id, 0);
    const show = () => { const r = rows.get(it.id); if (r) updateSub(r, view().byId.get(it.id) || it); if (vId === it.id) viewerSub(); };
    try {
      return await client.getFile(it, (p) => { busy.set(it.id, p); if (!show.t) show.t = requestAnimationFrame(() => { show.t = 0; show(); }); });
    } finally {
      busy.delete(it.id);
      show();
    }
  }

  // ================================================================ copying
  async function putText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return; } catch (e) { /* older way below */ }
    }
    const t = h("textarea", { class: "offscreen" });
    t.value = text;
    t.style.position = "fixed";
    t.style.opacity = "0";
    document.body.append(t);
    t.select();
    const ok = document.execCommand("copy");
    t.remove();
    if (!ok) throw new Error("denied");
  }
  // the browser wants the copy to begin inside the tap, so it is handed a promise
  function putClip(parts) {
    try {
      return navigator.clipboard.write([new ClipboardItem(parts)]);
    } catch (e) {
      return Promise.all(Object.values(parts)).then((v) => {
        const o = {};
        Object.keys(parts).forEach((k, i) => { o[k] = v[i]; });
        return navigator.clipboard.write([new ClipboardItem(o)]);
      });
    }
  }
  async function wordsOf(it) { return it.kind === "pdf" && !it.note ? pdfText(it) : textOf(it); }
  async function copyOne(it, btn) {
    if (!it) return;
    const good = () => { flash(btn, true, "copy"); toast("已复制 " + nameOf(it) + (it.kind === "pdf" ? " 里的文字" : "") + "。"); };
    const bad = (msg) => { flash(btn, false, "copy"); toast(msg, { err: true }); };
    if (it.kind === "image") {
      if (!canClip) { bad("这个浏览器不能复制图片。点开图片后长按，选“复制图片”，或者直接下载。"); return; }
      const png = fetchItem(it).then(toPng);
      let why = null;
      png.catch((e) => { why = e; });
      try { await putClip({ "image/png": png }); good(); } catch (e) {
        await png.catch(() => {});
        bad(why && why.code ? "复制失败，" + say(why) + "。" : why ? "浏览器读不了这种图片，可以下载原图。" : "浏览器没让写剪贴板，再点一次试试。");
      }
      return;
    }
    try {
      if (texts.has(it.id) || !canClip) { await putText(await wordsOf(it)); good(); return; }
      let why = null;
      const job = wordsOf(it).then((t) => new Blob([t], { type: "text/plain" }));
      job.catch((e) => { why = e; });
      try { await putClip({ "text/plain": job }); good(); } catch (e) { await job.catch(() => {}); throw why || e; }
    } catch (e) {
      bad(e && e.message === "notext" ? "这个 PDF 是扫描件或图片，里面没有文字可以复制。" : e && e.code ? "复制失败，" + say(e) + "。" : "浏览器没让写剪贴板，再点一次试试。");
    }
  }
  async function decode(blob) {
    if (window.createImageBitmap && blob.type !== "image/svg+xml") {
      try { const b = await createImageBitmap(blob); return { src: b, w: b.width, h: b.height, free: () => b.close && b.close() }; } catch (e) { /* try <img> */ }
    }
    const u = URL.createObjectURL(blob), im = new Image();
    im.src = u;
    try { await im.decode(); } catch (e) { URL.revokeObjectURL(u); throw new Error("decode"); }
    return { src: im, w: im.naturalWidth || 1024, h: im.naturalHeight || 1024, free: () => URL.revokeObjectURL(u) };
  }
  function canvasOf(pic, w, hh) {
    const c = h("canvas");
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(hh));
    const g = c.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    if (pic) g.drawImage(pic.src, 0, 0, c.width, c.height);
    return c;
  }
  const toBlob = (c, type, q) => new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("encode"))), type, q));
  async function toPng(blob) {
    if (blob.type === "image/png") return blob;
    const pic = await decode(blob);
    try {
      const k = Math.min(1, Math.sqrt(MAX_PIXELS / (pic.w * pic.h)));
      const c = h("canvas");
      c.width = Math.max(1, Math.round(pic.w * k));
      c.height = Math.max(1, Math.round(pic.h * k));
      c.getContext("2d").drawImage(pic.src, 0, 0, c.width, c.height);
      return await toBlob(c, "image/png");
    } finally { pic.free(); }
  }
  // several pictures at once: separate ones for documents, one tall one for chat boxes
  async function sheetOf(list) {
    const pics = [];
    try {
      for (const it of list) { try { pics.push(await decode(await fetchItem(it))); } catch (e) { if (e.code) throw e; } }
      if (!pics.length) throw new Error("decode");
      const html = [];
      for (const p of pics) {
        const k = Math.min(1, 1600 / Math.max(p.w, p.h)), c = canvasOf(p, p.w * k, p.h * k);
        html.push('<p><img src="' + c.toDataURL("image/jpeg", 0.88) + '" width="' + c.width + '" height="' + c.height + '"></p>');
      }
      const W0 = Math.min(1440, Math.max(...pics.map((p) => p.w))), GAP = 24;
      const size = pics.map((p) => { const k = Math.min(1, W0 / p.w); return [p.w * k, p.h * k]; });
      const H0 = size.reduce((a, s) => a + s[1], 0) + GAP * (pics.length - 1);
      const k = Math.min(1, 16000 / H0, Math.sqrt(MAX_PIXELS / (W0 * H0)));
      const c = canvasOf(null, W0 * k, H0 * k), g = c.getContext("2d");
      let y = 0;
      pics.forEach((p, i) => { const w = size[i][0] * k, hh = size[i][1] * k; g.drawImage(p.src, (c.width - w) / 2, y, w, hh); y += hh + GAP * k; });
      return { png: await toBlob(c, "image/png"), html: new Blob([html.join("")], { type: "text/html" }) };
    } finally { pics.forEach((p) => p.free()); }
  }
  async function copyMany(list) {
    list = list.slice().sort((a, b) => a.stamp - b.stamp);
    const pics = list.filter((it) => it.kind === "image");
    if (list.length === 1) { copyOne(list[0]); return; }
    if (pics.length) {
      if (!canClip) { toast("这个浏览器不能复制图片，可以下载。", { err: true }); return; }
      const rest = list.length - pics.length;
      if (pics.length === 1) { copyOne(pics[0]); return; }
      toast("正在复制 " + pics.length + " 张图片…", { stay: true });
      const job = sheetOf(pics);
      job.catch(() => {});
      const png = job.then((r) => r.png), html = job.then((r) => r.html);
      png.catch(() => {}); html.catch(() => {});
      try {
        await putClip({ "image/png": png, "text/html": html });
        toast("已复制 " + pics.length + " 张。粘到 Word、邮件里是分开的图，粘到聊天框里是按先后拼好的一张长图。" + (rest ? "另外 " + rest + " 个不是图片，没有复制。" : ""), { ms: 6000 });
      } catch (e) { toast("复制失败。图片太多或太大时，分几次复制。", { err: true }); }
      return;
    }
    const words = list.filter(canCopy);
    if (!words.length) return;
    try {
      const job = Promise.all(words.map((it) => wordsOf(it).catch((e) => { if (e.code) throw e; return ""; }))).then((a) => a.map((s) => s.trim()).filter(Boolean).join("\n\n"));
      if (words.every((it) => texts.has(it.id)) || !canClip) await putText(await job);
      else await putClip({ "text/plain": job.then((t) => new Blob([t], { type: "text/plain" })) });
      toast("已复制 " + words.length + " 个的文字。");
    } catch (e) { toast("复制失败" + (e.code ? "，" + say(e) : "") + "。", { err: true }); }
  }
  $("copyAll").addEventListener("click", () => copyMany(view().items.filter((it) => it.kind === "image")));

  // ================================================================ saving to this device
  function download(blob, name) {
    const u = URL.createObjectURL(blob), a = h("a", { href: u, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  }
  function unique(name, used) {
    const dot = name.lastIndexOf("."), base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    let n = name, k = 2;
    while (used.has(n.toLowerCase())) n = base + " (" + (k++) + ")" + ext;
    used.add(n.toLowerCase());
    return n;
  }
  const winSafe = (n) => n.replace(/[:*?"<>|]/g, "_");
  async function noteFile(it) {
    const t = await textOf(it);
    return new File([t], R.cleanName(winSafe(short(t.split("\n").find((l) => l.trim()) || "文字", 24).replace(/https?:\/\//g, ""))) + ".txt", { type: "text/plain" });
  }
  async function fileOf(it) {
    if (it.note) return noteFile(it);
    return new File([await fetchItem(it)], it.name, { type: R.mimeOf(it.name) });
  }
  let armed = null;                          // files fetched for a share whose tap has gone stale
  async function shareItems(list, btn) {
    list = list.slice().sort((a, b) => a.stamp - b.stamp);
    const key = list.map((it) => it.id).join();
    try {
      if (list.length === 1 && list[0].note && !(armed && armed.key === key)) {
        await navigator.share({ text: await textOf(list[0]) });
        return;
      }
      if (!(armed && armed.key === key)) {
        const files = [];
        for (const it of list) files.push(await fileOf(it));
        armed = { key, files };
      }
      const files = armed.files;
      if (!navigator.canShare({ files })) { armed = null; throw new Error("kind"); }
      await navigator.share({ files });
      armed = null;
    } catch (e) {
      if (e.name === "AbortError") { armed = null; return; }
      if (e.name === "NotAllowedError" && armed) { toast("准备好了。", { label: isApple ? "保存" : "分享", ms: 12000, go: () => shareItems(list, btn) }); return; }
      if (e.code) { toast("读取失败，" + say(e) + "。", { err: true }); return; }
      if (isApple && !list[0].note) { for (const it of list) download(await fileOf(it), it.name); return; }
      toast("系统不让分享这种文件，可以下载。", { err: true });
    }
  }
  async function saveItems(list, btn) {
    list = list.filter(Boolean).sort((a, b) => a.stamp - b.stamp);
    if (!list.length) return;
    if (isApple && canShareFiles) { shareItems(list, btn); return; }     // iPhone: the share sheet is how things reach Photos
    if (btn) btn.disabled = true;
    try {
      if (list.length > 1 && canBatch && batchOff !== VERSION && await saveBatch(list)) return;
      const total = list.reduce((a, it) => a + it.size, 0);
      const media = list.every((it) => it.kind === "image" || it.kind === "video");
      if (list.length === 1 || (!finePointer && media && list.length <= 30) || total > 600e6) {
        for (const it of list) { const f = await fileOf(it); download(f, winSafe(f.name)); if (list.length > 1) await sleep(400); }
        if (list.length > 1) toast("已下载 " + list.length + " 个。" + (isHarmony && !finePointer ? "到“文件管理”的下载里全选，就能一起拖进系统的中转站。" : ""), { ms: isHarmony ? 7000 : 2600 });
        else if (btn) flash(btn, true, "down");
        return;
      }
      toast("正在打包 " + list.length + " 个…", { stay: true });
      const zip = await zipOf(await Promise.all(list.map(async (it) => { const f = await fileOf(it); return { name: f.name, blob: f, date: new Date(it.stamp) }; })));
      const name = "中转站 " + nowTag() + ".zip";
      download(zip, name);
      toast("已打包成 " + name + "，里面有 " + list.length + " 个。");
    } catch (e) {
      toast("下载失败，" + say(e) + "。", { err: true });
    } finally { if (btn) btn.disabled = false; }
  }
  // HarmonyOS: a batch goes into a new folder of its own. In "文件管理" that is one tap on "全选", and the lot can be
  // dragged into the system's tray together, PDFs included.
  const canBatch = isHarmony && !finePointer && !!window.showDirectoryPicker;
  let batchDir = null, batchOff = "";
  async function saveBatch(list) {           // true: dealt with. false: download them the ordinary way
    let dir = batchDir;
    if (dir) {
      try { if ((await dir.queryPermission({ mode: "readwrite" })) !== "granted" && (await dir.requestPermission({ mode: "readwrite" })) !== "granted") dir = null; } catch (e) { dir = null; }
    }
    if (!dir) {
      toast("选一个文件夹放这 " + list.length + " 个，比如“下载”。以后就不用再选了。", { stay: true });
      const t = Date.now();
      try { dir = await window.showDirectoryPicker({ id: "relay", mode: "readwrite", startIn: "downloads" }); }
      catch (e) {
        if (e.name === "AbortError" && Date.now() - t > 1200) { hideToast(); return true; }      // closed by hand
        return noBatch(e);
      }
    }
    const name = "中转站 " + nowTag(), used = new Set();
    let sub = null, n = 0;
    try { sub = await dir.getDirectoryHandle(name, { create: true }); }
    catch (e) {
      if (e.name === "NotFoundError" && batchDir) { batchDir = null; db.del("kv", "batch").catch(() => {}); toast("上次选的文件夹不在了，再点一次下载，重新选一个。", { err: true }); return true; }
      return noBatch(e);
    }
    try {
      for (const it of list) {
        toast("正在存第 " + (++n) + " 个，共 " + list.length + " 个…", { stay: true });
        const f = await fileOf(it), fh = await sub.getFileHandle(unique(winSafe(f.name), used), { create: true }), w = await fh.createWritable();
        await w.write(f);
        await w.close();
        if ((await fh.getFile()).size !== f.size) throw new DOMException("short", "DataError");
      }
    } catch (e) {
      await dir.removeEntry(name, { recursive: true }).catch(() => {});
      if (e.code && typeof e.code === "string") throw e;                 // GitHub or the network, not the folder
      return noBatch(e);
    }
    batchDir = dir;
    db.put("kv", dir, "batch").catch(() => {});
    toast(list.length + " 个已存进“" + dir.name + "”里的“" + name + "”。打开“文件管理”，全选后一起拖进系统的中转站。", { ms: 12000 });
    return true;
  }
  function noBatch(e) {                      // this browser cannot after all: do not ask for a folder every time
    batchOff = VERSION;
    batchDir = null;
    db.put("kv", VERSION, "batchOff").catch(() => {});
    toast("这个浏览器存不进文件夹（" + (e.name || "未知") + "），改成普通下载。", { ms: 3000 });
    return false;
  }
  async function zipOf(files) {
    await loadScript("lib/jszip.js");
    const zip = new window.JSZip(), used = new Set();
    for (const f of files) zip.file(unique(winSafe(f.name).replace(/^\/+/, ""), used), f.blob, { date: f.date || new Date(), binary: true });
    return zip.generateAsync({ type: "blob", compression: "STORE" });
  }

  // ---- a folder on the computer that new files drop into by themselves (Chrome, Edge)
  const canFolder = !!window.showDirectoryPicker && finePointer;
  let folder = null, saving = false;        // {handle, since}
  async function autosave() {
    if (!folder || saving || !client || !client.state) return;
    const due = view().items.filter((it) => !it.note && !it.broken && it.stamp > folder.since && it.dev !== device && !mine.has(it.id));
    if (!due.length) return;
    saving = true;
    try {
      await R.withLock("relay-autosave", async (lock) => {
        if (!lock) return;
        if ((await folder.handle.queryPermission({ mode: "readwrite" })) !== "granted") {
          banner("folder", { text: due.length + " 个新文件等着存进“" + folder.handle.name + "”。", label: "允许", go: async () => {
            try { if ((await folder.handle.requestPermission({ mode: "readwrite" })) === "granted") { banner("folder", null); autosave(); } } catch (e) { /* asked again next time */ }
          } });
          return;
        }
        banner("folder", null);
        let n = 0;
        for (const it of due) {
          const blob = await client.getFile(it);
          const used = new Set();
          let name = winSafe(it.name);
          for (;;) {
            name = unique(winSafe(it.name), used);
            try { await folder.handle.getFileHandle(name); } catch (e) { if (e.name === "NotFoundError") break; if (e.name !== "TypeMismatchError") throw e; }
          }
          const w = await (await folder.handle.getFileHandle(name, { create: true })).createWritable();
          await w.write(blob);
          await w.close();
          folder.since = it.stamp;
          await db.put("kv", folder, "folder");
          n++;
        }
        toast(n === 1 ? short(due[0].name, 40) + " 已存进“" + folder.handle.name + "”。" : n + " 个文件已存进“" + folder.handle.name + "”。", { ms: 4000 });
      }, { ifAvailable: true });
    } catch (e) {
      if (e.name === "NotFoundError") { folder = null; db.del("kv", "folder"); toast("自动保存的文件夹不见了，去设置里重新选一个。", { err: true }); }
    } finally { saving = false; }
  }

  // ---- drag a row out to the desktop or a folder
  const drags = new Map();
  let draggingOut = false;
  function readyDrag(id) {
    const it = view().byId.get(id);
    if (!it || it.note || it.size > 20e6 || drags.has(id)) return;
    const p = { url: null };
    drags.set(id, p);
    setTimeout(() => {
      if (!rows.get(id) || !rows.get(id).li.matches(":hover")) { drags.delete(id); return; }
      client.getFile(it).then((b) => { p.url = URL.createObjectURL(b); p.file = new File([b], it.name, { type: b.type }); }, () => drags.delete(id));
    }, 150);
  }
  function dropDrag(id) { const p = drags.get(id); if (p && p.url) URL.revokeObjectURL(p.url); drags.delete(id); }
  function dragOut(e, r) {
    const it = view().byId.get(r.id), p = drags.get(r.id);
    if (!it || !p || !p.url) { e.preventDefault(); toast(it && it.size > 20e6 ? "这个文件大，点“下载”更稳。" : "还在准备，停一下再拖。"); return; }
    draggingOut = true;
    e.dataTransfer.setData("DownloadURL", R.mimeOf(it.name) + ":" + winSafe(it.name) + ":" + p.url);
    try { e.dataTransfer.items.add(p.file); } catch (err) { /* not everywhere */ }
    e.dataTransfer.effectAllowed = "copy";
    e.dataTransfer.setDragImage(r.thumb, 28, 28);
  }

  // ================================================================ picking things up with a finger
  // Holding something draggable starts a system drag on HarmonyOS, Android and iPad. What a web page can hand over
  // that way is a picture (as a real file) or text, nothing else. The picture has to be the <img> under the finger,
  // so every picture row gets an invisible copy of the original lying over it.
  // HarmonyOS never writes a dragged picture of more than 10 MB, yet still hands the other app a link to it: it
  // arrives broken. So a heavier one goes out as a JPG that fits.
  const GRABS = 30, held = [];              // rows that carry their original, oldest first
  const DRAG_MAX = isHarmony ? 10e6 : Infinity, FITS = "relay-fit-1";
  const heavy = (it) => it.size > DRAG_MAX;
  const canLift = (it) => it.kind === "image" && !it.broken && it.size < (isHarmony ? 60e6 : 30e6) && !["heic", "heif"].includes(R.extOf(it.name))
    && !(heavy(it) && ["gif", "svg"].includes(R.extOf(it.name)));
  const holdable = (r) => {
    const it = view().byId.get(r.id);
    if (!it) return false;
    if (canLift(it)) {
      if (!(r.grab && r.grab._ready)) {
        toast(heavy(it) ? "这张超过 10MB，正在压一份能拖的…" : "正在取原图…", { stay: true });
        lift(r, it).then((ok) => toast(ok ? "好了，再按住就能拖走。" : "这张图没准备好，检查网络再试。", { err: !ok }));
      }
      return true;
    }
    return r.li.draggable && texts.has(it.id);
  };
  async function original(it) {              // where the browser can load it from, under its real name if possible
    const blob = await client.getFile(it), sw = navigator.serviceWorker;
    if (heavy(it)) return fitted(it, blob);
    return sw && sw.controller ? "pic/" + it.id + "/" + encodeURIComponent(it.name) : URL.createObjectURL(blob);
  }
  async function dropFits(which) {           // the copies kept on this device: all of them, or the ones asked for
    try {
      if (!which) { await caches.delete(FITS); return; }
      const box = await caches.open(FITS), all = await box.keys();
      for (const [i, k] of all.entries()) if (which(k.url.split("/pic/")[1].split("/")[0], i, all.length)) await box.delete(k);
    } catch (e) { /* no cache here */ }
  }
  async function fitted(it, blob) {
    const name = it.name.replace(/\.[^.]*$/, "") + ".jpg", path = "pic/" + it.id + "/fit/" + encodeURIComponent(name), sw = navigator.serviceWorker;
    const box = window.caches && sw && sw.controller ? await caches.open(FITS) : null;
    if (box && await box.match(path)) return path;
    const pic = await decode(blob);
    let out = null, c = null, at = 0;
    try {
      for (const [k, q] of [[1, .92], [1, .85], [.8, .85], [.6, .85], [.4, .8]]) {
        if (k !== at) { if (c) c.width = 0; c = canvasOf(pic, pic.w * k, pic.h * k); at = k; }
        out = await toBlob(c, "image/jpeg", q).catch(() => null);
        if (out && out.size <= DRAG_MAX) break;
        out = null;
      }
    } finally { pic.free(); if (c) c.width = 0; }
    if (!out) throw new Error("fit");
    if (!box) return URL.createObjectURL(out);
    await dropFits((id, i, n) => !view().byId.has(id) || i < n - 5);
    await box.put(path, new Response(out, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=31536000, immutable", "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*!]/g, (x) => "%" + x.charCodeAt(0).toString(16).toUpperCase()) } }));
    return path;
  }
  function letGo(r) {
    if (!r.grab) return;
    if (r.grab.src.startsWith("blob:")) URL.revokeObjectURL(r.grab.src);
    r.grab.remove();
    r.grab = r.lifting = null;
    const i = held.indexOf(r);
    if (i >= 0) held.splice(i, 1);
  }
  function lift(r, it) {
    if (!canLift(it)) return Promise.resolve(false);
    if (!r.lifting) {
      const img = r.grab = h("img", { class: "grab", alt: "", "aria-hidden": "true" });
      img._name = it.name;
      r.lifting = (async () => {
        try {
          const url = await original(it);
          await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = url; });   // loaded, not decoded: it is never painted
          img._ghost = ghostOf(smallOf(r) || img);
          img._ready = true;
          if (r.grab !== img) return false;
          r.li.append(img);
          held.push(r);
          while (held.length > GRABS) letGo(held[0]);
          return true;
        } catch (e) { if (r.grab === img) r.grab = r.lifting = null; return false; }
      })();
    }
    return r.lifting;
  }
  const smallOf = (r) => { const s = r && r.thumb && r.thumb.querySelector("img"); return s && s.complete && s.naturalWidth ? s : null; };
  // what follows the finger: the picture, small, with round corners
  function ghostOf(img) {
    const k = Math.min(1, 200 / Math.max(img.naturalWidth, img.naturalHeight, 1)), c = h("canvas"), g = c.getContext("2d");
    const w = c.width = Math.max(24, Math.round(img.naturalWidth * k)), hh = c.height = Math.max(24, Math.round(img.naturalHeight * k));
    if (g.roundRect) { g.roundRect(0, 0, w, hh, 14); g.clip(); }
    g.drawImage(img, 0, 0, w, hh);
    const o = new Image();
    o.src = c.toDataURL("image/png");
    return o;
  }
  // originals of the pictures in view are fetched ahead, one by one, unless data is being saved
  let liftQueue = [], liftBusy = false;
  function liftSoon(r) {
    const c = navigator.connection;
    if (finePointer || (c && (c.saveData || c.type === "cellular"))) return;
    liftQueue.push(r);
    if (!liftBusy) { liftBusy = true; setTimeout(liftNext, 900); }
  }
  async function liftNext() {
    const r = document.hidden || (up && up.busy()) ? null : liftQueue.shift();
    const it = r && r.li.isConnected && view().byId.get(r.id);
    if (it && it.size < 12e6 && held.length < GRABS) await lift(r, it);
    if (liftQueue.length) setTimeout(liftNext, r ? 60 : 1500); else liftBusy = false;
  }
  let outT = 0;
  function outgoing() {                      // our own drag must not come back in as an upload
    draggingOut = true;
    clearTimeout(outT);
    outT = setTimeout(() => { draggingOut = false; }, 20000);      // in case the end of it is never reported
  }
  if (!finePointer) for (const ev of ["pointerdown", "dragend"]) window.addEventListener(ev, () => { draggingOut = false; }, true);
  function asFile(e, img) {                  // leave only the file: a link to it would be no use to another app
    const d = e.dataTransfer, g = img._ghost;
    d.clearData("text/html");
    d.clearData("text/uri-list");
    d.effectAllowed = "copy";
    if (g && g.complete && g.naturalWidth) d.setDragImage(g, g.naturalWidth / 2, g.naturalHeight / 2);
    outgoing();
  }
  function pickUp(e, r) {
    const it = view().byId.get(r.id);
    if (!it || selecting) { e.preventDefault(); return; }
    if (r.grab && e.target === r.grab) { asFile(e, r.grab); return; }
    if (e.target.closest && e.target.closest("a")) { outgoing(); return; }
    const t = texts.get(it.id);
    if (!r.li.draggable || !t) { e.preventDefault(); return; }
    e.dataTransfer.setData("text/plain", t);
    e.dataTransfer.effectAllowed = "copy";
    outgoing();
  }

  // ---- several pictures, one flick each. HarmonyOS accepts a single file per drag from a page, whatever the page
  // offers, so the chosen ones lie on a pile: drag the top one away and the next is already under the finger.
  const canPile = isHarmony && !finePointer;
  const pile = { sent: [], imgs: new Map(), top: null, flying: null, home: false };
  function clearPile() { pile.sent = []; pile.flying = null; for (const id of [...pile.imgs.keys()]) dropPic(id); drawPile([]); }
  function dropPic(id) {
    const p = pile.imgs.get(id);
    pile.imgs.delete(id);
    if (p && p.img) { if (p.img.src.startsWith("blob:")) URL.revokeObjectURL(p.img.src); p.img.remove(); p.img.removeAttribute("src"); }
  }
  function pilePic(it) {                     // the original, loaded and with something to show under the finger
    let p = pile.imgs.get(it.id);
    if (p) return p;
    p = { img: null, bad: false };
    pile.imgs.set(it.id, p);
    (async () => {
      const img = h("img", { class: "grab", alt: "" });
      const url = await original(it);
      await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = url; });
      img._ghost = ghostOf(smallOf(rows.get(it.id)) || img);
      await img._ghost.decode().catch(() => {});
      if (pile.imgs.get(it.id) !== p) { if (url.startsWith("blob:")) URL.revokeObjectURL(url); return; }
      p.img = img;
    })().catch(() => { p.bad = true; }).then(() => { if (selecting) drawPile(chosen()); });
    return p;
  }
  function drawPile(list) {
    if (!canPile) return;
    const box = $("pile"), any = selecting && view().items.filter(canLift).length > 1;
    box.hidden = !any;
    if (!any) return;
    const pics = list.filter(canLift), rest = list.length - pics.length, left = pics.filter((it) => !pile.sent.includes(it.id));
    const it = pics.length > 1 ? left[0] : null, next = it ? left.slice(0, 3) : [];
    for (const id of [...pile.imgs.keys()]) if (id !== pile.flying && !next.some((x) => x.id === id)) dropPic(id);
    const p = it && pilePic(it);
    if (p && (p.img || p.bad)) next.slice(1).forEach(pilePic);           // one after the other, the top one first
    pile.top = it ? it.id : null;
    const done = pics.length > 1 && !left.length;
    setText($("pileTitle"), done ? pics.length + " 张都拖过去了" : it ? "第 " + (pics.length - left.length + 1) + " 张，共 " + pics.length + " 张" : "一次拖好几张");
    setText($("pileHint"), done ? "点“完成”退出。"
      : !it ? "在下面选两张以上的图片，就能在这里连着拖。"
      : p.bad ? "这张没取到，检查网络再点一下它。"
      : !p.img ? (heavy(it) ? "这张超过 10MB，正在压一份能拖的…" : "正在取原图…")
      : "按住右边这张拖进系统的中转站，松手就换下一张。" + (rest ? "另外 " + rest + " 个不是能拖的图片，请点下载。" : ""));
    $("pileBack").hidden = !pile.sent.some((id) => pics.some((x) => x.id === id));
    const card = $("pileCard"), was = card._id;
    card.classList.toggle("wait", !!it && !p.img);
    card.classList.toggle("done", done);
    card.classList.toggle("two", left.length > 1);
    card.classList.toggle("more", left.length > 2);
    card.hidden = !it && !done;
    if (it && p.img && was !== it.id) { card.replaceChildren(h("img", { class: "face", alt: "", src: p.img._ghost.src }), p.img); card._id = it.id; }
    else if (!it || !p.img) { card.replaceChildren(done ? icon("check") : h("span", { class: "dots", text: it ? "…" : "" })); card._id = null; }
  }
  if (canPile) {
    const card = $("pileCard"), place = () => (wideMQ.matches ? document.body : $("coming").parentNode).append($("pile"));
    place();                                                              // wide: at the top right of the screen, next to the system's tray
    wideMQ.addEventListener("change", place);
    card.addEventListener("contextmenu", (e) => e.preventDefault());      // the browser's own picture menu; the drag still starts
    card.addEventListener("click", () => { const p = pile.imgs.get(pile.top); if (p && p.bad) { pile.imgs.delete(pile.top); drawPile(chosen()); } });
    card.addEventListener("dragstart", (e) => {
      const p = pile.imgs.get(pile.top);
      if (!p || !p.img || e.target !== p.img) { e.preventDefault(); return; }
      pile.flying = pile.top;
      pile.home = false;
      asFile(e, p.img);
      clearTimeout(pileT);
      pileT = setTimeout(landed, 5000);                                   // in case the end of it is never reported
    });
    let pileT = 0;
    const landed = () => {
      const id = pile.flying;
      clearTimeout(pileT);
      if (!id) return;
      pile.flying = null;
      if (pile.home) toast("还在网页里，没拖出去，还是这张。");          // let go over this very page
      else if (!pile.sent.includes(id)) pile.sent.push(id);
      if (selecting) drawPile(chosen());
    };
    window.addEventListener("drop", () => { pile.home = true; }, true);
    window.addEventListener("dragend", landed);
    window.addEventListener("pointerdown", landed, true);
    $("pileBack").addEventListener("click", () => {
      const on = new Set(chosen().map((it) => it.id)), k = pile.sent.findLastIndex((id) => on.has(id));
      if (k >= 0) pile.sent.splice(k, 1);
      drawPile(chosen());
    });
  }

  // ================================================================ PDF
  let pdfLib = null;
  function loadPdf() {
    if (!pdfLib) {
      pdfLib = import("./lib/pdf.js").then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = new URL("lib/pdf.worker.js", location.href.split("#")[0].split("?")[0]).href;
        return lib;
      });
      pdfLib.catch(() => { pdfLib = null; });
    }
    return pdfLib.catch(() => { throw R.fail("lib"); });
  }
  // the tables that turn Chinese PDF codes into characters, all in one file
  let cmaps = null;
  class CMaps {
    async fetch({ name }) {
      if (!cmaps) {
        cmaps = fetch("lib/cmaps.bin").then((r) => r.arrayBuffer()).then((buf) => {
          const n = new DataView(buf).getUint32(0, true);
          return { at: 4 + n, idx: JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n))), buf };
        });
        cmaps.catch(() => { cmaps = null; });
      }
      const c = await cmaps, e = c.idx[name];
      if (!e) throw new Error("no cmap " + name);
      return { cMapData: new Uint8Array(c.buf.slice(c.at + e[0], c.at + e[0] + e[1])), isCompressed: true };
    }
  }
  async function readPdf(blob) {
    const lib = await loadPdf();
    return lib.getDocument({
      data: new Uint8Array(await blob.arrayBuffer()), CMapReaderFactory: CMaps, cMapUrl: "lib/", cMapPacked: true, useWorkerFetch: false,
      isEvalSupported: false, enableXfa: false, useSystemFonts: true
    }).promise;
  }
  const pdfs = new Map();
  function pdfOf(it) {
    if (!pdfs.has(it.id)) {
      const p = fetchItem(it).then(readPdf);
      p.catch(() => pdfs.delete(it.id));
      pdfs.set(it.id, p);
      if (pdfs.size > 3) { const [old, job] = pdfs.entries().next().value; pdfs.delete(old); job.then((d) => d.destroy(), () => {}); }
    }
    return pdfs.get(it.id);
  }
  async function pdfText(it) {
    const doc = await pdfOf(it), out = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      out.push(tc.items.map((x) => (x.str || "") + (x.hasEOL ? "\n" : "")).join("").trim());
    }
    const t = out.join("\n\n").trim();
    if (!t) throw new Error("notext");
    return t;
  }

  // ================================================================ small previews, made on the sending device
  async function makeThumb(q, file) {
    const kind = R.kindOf(q.name);
    let c = null;
    if (kind === "image" && file.size < 60e6) {
      const pic = await decode(file);
      try { const k = Math.min(1, 320 / Math.min(pic.w, pic.h)); c = canvasOf(pic, Math.min(pic.w * k, 960), Math.min(pic.h * k, 960)); if (pic.w * k > 960 || pic.h * k > 960) { const g = c.getContext("2d"); g.fillRect(0, 0, c.width, c.height); g.drawImage(pic.src, 0, 0, pic.w * k, pic.h * k); } } finally { pic.free(); }
    } else if (kind === "video") {
      const u = URL.createObjectURL(file), v = h("video", { muted: true, playsInline: true, preload: "auto" });
      try {
        await new Promise((ok, no) => {
          v.onloadeddata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 3); };
          v.onseeked = ok;
          v.onerror = no;
          setTimeout(no, 9000);
          v.src = u;
        });
        const k = Math.min(1, 320 / Math.min(v.videoWidth, v.videoHeight));
        c = canvasOf({ src: v }, v.videoWidth * k, v.videoHeight * k);
      } finally { v.removeAttribute("src"); v.load(); URL.revokeObjectURL(u); }
    } else if (kind === "pdf" && file.size < 40e6) {
      const doc = await readPdf(file);
      try {
        const page = await doc.getPage(1), base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: 320 / base.width });
        c = canvasOf(null, vp.width, Math.min(vp.height, 460));
        await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
      } finally { doc.destroy(); }
    }
    if (!c) return null;
    const b64 = await R.b64Blob(await toBlob(c, "image/jpeg", 0.72));
    thumbsHere.set(q.id, "data:image/jpeg;base64," + b64);
    return b64;
  }

  // ================================================================ adding things
  function enqueue(files, o) {
    const list = Array.from(files || []).filter(Boolean).map((f) => {
      let name = f.name || "";
      if (!name || /^image\.\w+$/i.test(name)) name = "图片 " + nowTag() + "." + (R.extOf(name) || (f.type.split("/")[1] || "png").replace("jpeg", "jpg").replace("svg+xml", "svg"));
      else if (!R.extOf(name) && f.type.startsWith("image/")) name += "." + f.type.split("/")[1].replace("jpeg", "jpg");
      return { file: f, name, dev: device };
    });
    if (!list.length || !up) return;
    const used = new Set();
    list.forEach((x) => { x.name = unique(x.name, used); });
    up.add(list).forEach((q) => mine.add(q.id));
    if (!(o && o.quiet)) toTop(true);
  }
  function sendText(text) {
    if (!text.trim() || !up) return;
    if (text.length > NOTE_MAX) { enqueue([new File([text], "文字 " + nowTag() + ".txt", { type: "text/plain" })]); return; }
    up.add([{ text, dev: device }]).forEach((q) => mine.add(q.id));
    toTop(true);
  }

  const input = $("input"), sendBtn = $("send");
  function fit() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, Math.round(window.innerHeight * (narrow() ? .3 : .38))) + "px";
    sendBtn.disabled = !input.value.trim();
    try { if (input.value) localStorage.setItem("relay.draft", input.value.slice(0, 100000)); else localStorage.removeItem("relay.draft"); } catch (e) { /* only a convenience */ }
  }
  function insert(text) {
    input.focus();
    const s = input.selectionStart, e = input.selectionEnd;
    input.value = input.value.slice(0, s) + text + input.value.slice(e);
    input.setSelectionRange(s + text.length, s + text.length);
    fit();
  }
  function send() {
    const t = input.value;
    if (!t.trim()) return;
    input.value = "";
    fit();
    sendText(t.replace(/\s+$/, ""));
  }
  input.addEventListener("input", fit);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });
  sendBtn.addEventListener("click", send);
  for (const [btn, pick] of [["pickImg", "fileImg"], ["pickFile", "fileAny"]]) {
    $(btn).addEventListener("click", () => $(pick).click());
    $(pick).addEventListener("change", () => { enqueue($(pick).files); $(pick).value = ""; });
  }
  $("pasteBtn").addEventListener("click", async () => {
    if (navigator.clipboard && navigator.clipboard.read) {
      try {
        const files = [];
        let text = "";
        for (const item of await navigator.clipboard.read()) {
          const type = item.types.find((t) => t.startsWith("image/"));
          if (type) files.push(new File([await item.getType(type)], "", { type }));
          else if (item.types.includes("text/plain")) text += await (await item.getType("text/plain")).text();
        }
        if (files.length) enqueue(files);
        else if (text.trim()) {                // one tap is enough: send it, and offer a way back
          if (input.value.trim()) insert(text);
          else { sendText(text); const q = up.items[up.items.length - 1]; toast("已发送剪贴板里的文字。", { label: "撤销", ms: 5000, go: () => undoSend(q) }); }
        } else toast("剪贴板是空的。");
        return;
      } catch (e) { /* not allowed: use the box */ }
    }
    input.focus();
    toast(finePointer ? "浏览器没给读剪贴板的权限，直接按 Ctrl+V 就行。" : "浏览器没给读剪贴板的权限。在输入框里长按，点“粘贴”。", { ms: 4500 });
  });
  function undoSend(q) {
    if (up.cancel(q.id)) return;
    const it = view().byId.get(q.id);
    if (it) pushOp({ k: "del", ids: [q.id] });
    else setTimeout(() => { if (view().byId.has(q.id)) pushOp({ k: "del", ids: [q.id] }); }, 3000);
  }
  const editable = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  document.addEventListener("paste", (e) => {
    if ($("app").hidden || !sheet.hidden) return;
    const dt = e.clipboardData;
    if (!dt) return;
    const hasText = Array.from(dt.types || []).includes("text/plain");
    if (editable(e.target) && hasText) return;        // Word also puts a picture of the text there: the text wins
    const files = Array.from(dt.items || []).filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter(Boolean);
    if (files.length) { e.preventDefault(); enqueue(files); return; }
    if (hasText && !editable(e.target)) { e.preventDefault(); insert(dt.getData("text/plain")); }
  });

  // ---- drop anywhere; a folder arrives as one zip
  let depth = 0;
  const carries = (e) => !draggingOut && !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  window.addEventListener("dragenter", (e) => { if (carries(e) && !$("app").hidden) { depth++; $("veil").hidden = false; } });
  window.addEventListener("dragleave", () => { if (!$("veil").hidden && --depth <= 0) { depth = 0; $("veil").hidden = true; } });
  window.addEventListener("dragover", (e) => { if (carries(e) || draggingOut) e.preventDefault(); });
  window.addEventListener("drop", async (e) => {
    depth = 0;
    $("veil").hidden = true;
    if (draggingOut) { e.preventDefault(); draggingOut = false; return; }
    if (!carries(e) || $("app").hidden) return;
    e.preventDefault();
    const entries = Array.from(e.dataTransfer.items || []).map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    const loose = Array.from(e.dataTransfer.files).filter((_, i) => !(entries[i] && entries[i].isDirectory));
    enqueue(loose);
    for (const d of entries.filter((x) => x && x.isDirectory)) await sendFolder(d);
  });
  async function sendFolder(dir) {
    toast("正在打包文件夹 " + dir.name + "…", { stay: true });
    try {
      const files = [];
      let total = 0;
      const walk = async (d, path) => {
        const rd = d.createReader();
        for (;;) {
          const got = await new Promise((ok, no) => rd.readEntries(ok, no));
          if (!got.length) break;
          for (const x of got) {
            if (x.isDirectory) await walk(x, path + x.name + "/");
            else {
              const f = await new Promise((ok, no) => x.file(ok, no));
              total += f.size;
              if (total > R.MAX_FILE) throw new Error("large");
              files.push({ name: path + f.name, blob: f, date: new Date(f.lastModified) });
            }
          }
        }
      };
      await walk(dir, "");
      if (!files.length) { toast("文件夹是空的。", { err: true }); return; }
      const zip = await zipOf(files);
      hideToast();
      enqueue([new File([zip], dir.name + ".zip", { type: "application/zip" })]);
    } catch (e) { toast(e.message === "large" ? "文件夹超过 500 MB，分几次传。" : "文件夹没读成，换成先压缩再传。", { err: true }); }
  }
  let awake = null;
  async function keepAwake() {               // the screen stays on while something big is going out
    const left = up ? up.items.filter((q) => q.state !== "fail").reduce((a, q) => a + q.size * (1 - up.progress(q)), 0) : 0;
    try {
      if (left > 5e6 && !awake && navigator.wakeLock && !document.hidden) { awake = await navigator.wakeLock.request("screen"); awake.addEventListener("release", () => { awake = null; }); }
      else if (left <= 0 && awake) { await awake.release(); awake = null; }
    } catch (e) { awake = null; }
  }

  // ================================================================ viewer
  const viewer = $("viewer"), vBody = $("vBody");
  let vId = null, vSeq = 0, vUrls = [];
  const order = () => shownIds();
  let expanded = false, vLayer = null;       // expanded: the right half blown up to the whole window
  const docked = () => wideMQ.matches && !expanded;
  function openViewer(id) {
    const it = view().byId.get(id);
    if (!it) return;
    if (toastEl._soft) hideToast();
    const first = viewer.hidden;
    viewer.hidden = false;
    frame();
    if (first && !docked()) $("vClose").focus({ preventScroll: true });
    showItem(it);
  }
  function frame() {
    const side = docked(), over = !viewer.hidden && !side;
    viewer.classList.toggle("side", side);
    if (side) viewer.removeAttribute("aria-modal"); else viewer.setAttribute("aria-modal", "true");
    document.body.classList.toggle("viewing", over);
    setIcon($("vClose"), side ? "x" : "left");
    $("vClose").title = side ? "关闭" : "返回";
    $("vClose").setAttribute("aria-label", $("vClose").title);
    $("vFull").hidden = !wideMQ.matches;
    setIcon($("vFull"), expanded ? "small" : "full");
    $("vFull").title = expanded ? "缩回右边" : "铺满窗口";
    $("vFull").setAttribute("aria-label", $("vFull").title);
    if (over && !vLayer) {
      const l = openLayer(() => {
        if (vLayer !== l) return;
        vLayer = null;
        if (expanded && wideMQ.matches) { expanded = false; frame(); refit(); } else hideViewer();
      });
      vLayer = l;
    } else if (!over && vLayer) {            // the list is in view again: nothing to go back from
      const l = vLayer;
      vLayer = null;
      closeTo(l);
    }
    lockScroll();
  }
  function hideViewer() {
    const back = vId && rows.get(vId) && rows.get(vId).li;
    vSeq++;
    vId = null;
    expanded = false;
    viewer.hidden = true;
    clearView();
    frame();
    if (back && back.isConnected) { back.classList.remove("open"); back.scrollIntoView({ block: "nearest" }); }
  }
  function closeViewer() {
    if (viewer.hidden) return Promise.resolve();
    const l = vLayer;
    if (docked() || !l || expanded) { vLayer = null; hideViewer(); return l ? closeTo(l) : Promise.resolve(); }
    return closeTo(l);
  }
  // the window changed shape under an open file: a PDF is laid out for its width
  let fitW = 0;
  function refit() {
    if (viewer.hidden || !vId) return;
    const it = view().byId.get(vId), w = vBody.clientWidth;
    if (!it || it.kind !== "pdf" || Math.abs(w - fitW) < 24) return;
    const at = vBody.scrollTop / Math.max(1, vBody.scrollHeight);
    showItem(it, at);
  }
  function clearView() { vBody.replaceChildren(); vUrls.forEach((u) => URL.revokeObjectURL(u)); vUrls = []; }
  function blobUrl(b) { const u = URL.createObjectURL(b); vUrls.push(u); return u; }
  function viewerSub() {
    const it = view().byId.get(vId);
    if (!it) return;
    const d = new Date(it.stamp), p = busy.get(it.id);
    setText($("vSub"), [it.note ? null : fmtSize(it.size), dayLabel(d).replace(/  周.$/, "") + " " + clock(it.stamp), it.dev || null, p !== undefined && p < 1 ? "读取中 " + Math.floor(p * 100) + "%" : null].filter(Boolean).join("  ·  "));
  }
  function showItem(it, at) {
    const seq = ++vSeq;
    vId = it.id;
    for (const r of rows.values()) r.li.classList.toggle("open", docked() && r.id === vId);
    clearView();
    vBody.scrollTop = 0;
    vBody.className = "vbody" + (it.note || it.kind === "text" ? " paper" : "");
    setText($("vName"), it.note ? "文字" : it.name);
    viewerSub();
    const ids = order(), i = ids.indexOf(it.id);
    $("vPrev").disabled = i <= 0;
    $("vNext").disabled = i < 0 || i >= ids.length - 1;
    $("vCopy").hidden = !canCopy(it);
    $("vSave").hidden = it.note;
    $("vSave").querySelector(".lbl").textContent = isApple ? "保存" : "下载";
    $("vShare").hidden = !(canShareFiles || (it.note && navigator.share)) || (isApple && !it.note);
    const info = (t) => { if (seq === vSeq) vBody.replaceChildren(h("p", { class: "vinfo", text: t })); };
    const broke = (e) => info(e && e.code ? "读取失败，" + say(e) + "。" : "浏览器打不开这个文件，可以下载后用别的软件看。");
    if (it.broken) { info("这个文件缺了一部分，重新传一次吧。"); return; }
    if (it.kind === "image") { showPicture(it, seq, broke); return; }
    if (it.note || it.kind === "text") {
      info("读取中…");
      textOf(it).then((t) => {
        if (seq !== vSeq) return;
        const code = !it.note && !["txt", "md", "markdown", "log", "srt"].includes(R.extOf(it.name));
        const el = h("div", { class: "vtext" + (code ? " code" : "") });
        linkify(el, t.length > 400000 ? t.slice(0, 400000) + "\n\n…（太长，只显示前 40 万字，复制和下载都是完整的）" : t);
        vBody.replaceChildren(el);
      }, broke);
      return;
    }
    if (it.kind === "video" || it.kind === "audio") {
      const el = h(it.kind, { controls: true, playsInline: true, preload: "metadata" });
      // big ones play while they load, piece by piece, through the service worker
      if (it.parts.length > 1 && navigator.serviceWorker && navigator.serviceWorker.controller) {
        let whole = false;
        el.src = "stream/" + it.id + "/" + encodeURIComponent(it.name);
        el.onerror = () => {
          if (whole || seq !== vSeq) return;
          whole = true;
          info("读取中…");
          fetchItem(it).then((b) => { if (seq !== vSeq) return; el.onerror = () => broke(); el.src = blobUrl(b); vBody.replaceChildren(el); }, broke);
        };
        vBody.replaceChildren(el);
        return;
      }
      info("读取中…");
      fetchItem(it).then((b) => { if (seq !== vSeq) return; el.src = blobUrl(b); el.onerror = () => broke(); vBody.replaceChildren(el); }, broke);
      return;
    }
    if (it.kind === "pdf") { showPdf(it, seq, broke, at); return; }
    info("这种文件不能在网页里打开。\n点“" + (isApple ? "保存" : "下载") + "”拿到原文件。");
  }
  async function showPicture(it, seq, broke) {
    const img = h("img", { alt: it.name, draggable: finePointer ? "false" : null, class: "soft" });
    const stage = h("div", { class: "stage" }, img);
    vBody.replaceChildren(stage);
    zoomable(stage, img);
    const r = rows.get(it.id), small = r && r.thumb && r.thumb.querySelector("img");
    if (small) img.src = small.src;
    try {
      let url = blobUrl(await fetchItem(it));
      if (!finePointer && canLift(it)) {
        if (!heavy(it)) url = await original(it);
        if (url.startsWith("blob:")) vUrls.push(url);
        stage.addEventListener("dragstart", (e) => { if (img._ghost) asFile(e, img); else e.preventDefault(); });
      }
      if (seq !== vSeq) return;
      const full = new Image();
      full.src = url;
      await full.decode();
      if (seq !== vSeq) return;
      img.src = url;
      img.classList.remove("soft");
      const ghost = () => { img._ghost = ghostOf(smallOf(r) || full); };
      if (!finePointer && canLift(it)) {
        if (!heavy(it)) ghost();
        else original(it).then(async (u) => {
          if (u.startsWith("blob:")) vUrls.push(u);
          const light = new Image();
          light.src = u;
          await light.decode();
          if (seq === vSeq) { img.src = u; ghost(); }
        }).catch(() => {});
      }
      const ids = order(), i = ids.indexOf(it.id);          // have the neighbours ready
      for (const n of [ids[i + 1], ids[i - 1]]) { const x = n && view().byId.get(n); if (x && x.kind === "image" && x.size < 12e6) client.getFile(x).catch(() => {}); }
    } catch (e) { if (seq === vSeq) broke(e); }
  }
  // pinch, wheel, double tap to zoom; swipe sideways for the next one, down to close
  function zoomable(stage, img) {
    let s = 1, x = 0, y = 0, start = null, moved = 0, lastTap = 0;
    const pts = new Map();
    const paint = (soft) => {
      img.style.transition = soft ? "transform .18s" : "none";
      img.style.transform = "translate(" + x + "px," + y + "px) scale(" + s + ")";
      stage.classList.toggle("zoomed", s > 1);
    };
    const bound = () => {
      const w = stage.clientWidth, hh = stage.clientHeight;
      x = Math.min(0, Math.max(w - w * s, x));
      y = Math.min(0, Math.max(hh - hh * s, y));
    };
    const zoomTo = (n, cx, cy, soft) => {
      n = Math.max(1, Math.min(8, n));
      x = cx - ((cx - x) * n) / s;
      y = cy - ((cy - y) * n) / s;
      s = n;
      bound();
      paint(soft);
    };
    const at = (e) => { const b = stage.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
    const pair = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
    stage.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      try { stage.setPointerCapture(e.pointerId); } catch (err) { /* fine without */ }
      pts.set(e.pointerId, at(e));
      moved = pts.size > 1 ? 99 : 0;
      start = pts.size === 2 ? { pinch: pair(), s, x, y } : { p: at(e), x, y, t: Date.now() };
    });
    stage.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId) || !start) return;
      pts.set(e.pointerId, at(e));
      if (pts.size === 2 && start.pinch) {
        const n = pair();
        s = start.s; x = start.x; y = start.y;
        const k = Math.max(1, Math.min(8, start.s * (n.d / start.pinch.d)));
        x = n.x - ((start.pinch.x - start.x) * k) / start.s;
        y = n.y - ((start.pinch.y - start.y) * k) / start.s;
        s = k;
        bound();
        paint();
      } else if (start.p) {
        const p = at(e), dx = p.x - start.p.x, dy = p.y - start.p.y;
        moved = Math.max(moved, Math.hypot(dx, dy));
        if (s > 1) { x = start.x + dx; y = start.y + dy; bound(); paint(); }
        else if (moved > 8) { img.style.transition = "none"; img.style.transform = "translate(" + (Math.abs(dx) > Math.abs(dy) ? dx : 0) + "px," + (Math.abs(dy) > Math.abs(dx) ? Math.max(0, dy) : 0) + "px)"; }
      }
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      const p = at(e);
      pts.delete(e.pointerId);
      if (pts.size === 1) { const [r] = pts.values(); start = { p: r, x, y, t: 0 }; moved = 99; return; }
      if (!start || !start.p) { start = null; return; }
      const dx = p.x - start.p.x, dy = p.y - start.p.y, quick = start.t;
      start = null;
      if (s === 1 && quick && moved > 8) {
        if (Math.abs(dx) > Math.max(56, Math.abs(dy))) { if (step(dx < 0 ? 1 : -1)) return; }
        else if (dy > 110) { closeViewer(); return; }
        paint(true);
        return;
      }
      if (moved <= 8 && quick) {
        const now = Date.now();
        if (e.pointerType === "mouse" || now - lastTap < 300) { zoomTo(s > 1 ? 1 : 2.5, p.x, p.y, true); lastTap = 0; } else lastTap = now;
      }
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", (e) => { pts.delete(e.pointerId); start = null; if (s === 1) paint(true); });
    stage.addEventListener("wheel", (e) => { e.preventDefault(); const p = at(e); zoomTo(s * Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .0022)), p.x, p.y); }, { passive: false });
  }
  async function showPdf(it, seq, broke, at) {
    fitW = vBody.clientWidth;
    const note = h("p", { class: "vnote", text: "正在打开…" });
    vBody.replaceChildren(note);
    let doc;
    try { doc = await pdfOf(it); } catch (e) { broke(e && e.code ? e : null); return; }
    if (seq !== vSeq) return;
    setText(note, "共 " + doc.numPages + " 页");
    const width = Math.min(vBody.clientWidth - 16, 1100), dpr = Math.min(window.devicePixelRatio || 1, 2);
    const p1 = await doc.getPage(1), v1 = p1.getViewport({ scale: 1 });
    // every page gets its place at once; it is painted when it scrolls near, and let go when far away
    const seen = new IntersectionObserver((es) => {
      for (const e of es) { e.target._near = e.isIntersecting; if (e.isIntersecting) paintPage(e.target); else if (e.target._done) { e.target.width = 1; e.target.height = 1; e.target._done = false; } }
    }, { root: vBody, rootMargin: "1200px 0px" });
    const paintPage = async (c) => {
      if (c._done || c._busy) return;
      c._busy = true;
      try {
        const page = await doc.getPage(c._n), base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: (width / base.width) * dpr });
        c.style.height = (width * base.height) / base.width + "px";
        c.width = Math.floor(vp.width);
        c.height = Math.floor(vp.height);
        await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
        c._done = true;
      } catch (e) { /* that page stays white */ }
      c._busy = false;
      if (seq !== vSeq) seen.disconnect();
    };
    for (let i = 1; i <= doc.numPages; i++) {
      const c = h("canvas");
      c._n = i;
      c.width = c.height = 1;
      c.style.width = width + "px";
      c.style.height = (width * v1.height) / v1.width + "px";
      vBody.append(c);
      seen.observe(c);
    }
    if (at) vBody.scrollTop = at * vBody.scrollHeight;
  }
  function step(d) {
    const ids = order(), n = ids[ids.indexOf(vId) + d], it = n && view().byId.get(n);
    if (!it) return false;
    showItem(it);
    const r = docked() && rows.get(it.id);
    if (r) r.li.scrollIntoView({ block: "nearest" });
    return true;
  }
  $("vClose").addEventListener("click", () => { if (vLayer) closeTo(vLayer); else closeViewer(); });
  $("vFull").addEventListener("click", () => { if (expanded) { closeTo(vLayer); return; } expanded = true; frame(); refit(); });
  $("vPrev").addEventListener("click", () => step(-1));
  $("vNext").addEventListener("click", () => step(1));
  const vItem = () => view().byId.get(vId);
  $("vCopy").addEventListener("click", () => copyOne(vItem(), $("vCopy")));
  $("vSave").addEventListener("click", () => saveItems([vItem()], $("vSave")));
  $("vShare").addEventListener("click", () => shareItems([vItem()]));
  $("vDel").addEventListener("click", () => {
    const it = vItem(), ids = order(), i = ids.indexOf(vId), next = ids[i + 1] || ids[i - 1];
    if (next) { showItem(view().byId.get(next)); removeItems([it]); } else closeViewer().then(() => removeItems([it]));
  });
  $("vMore").addEventListener("click", (e) => { const b = e.currentTarget.getBoundingClientRect(); openMenu(vId, b.right - 200, b.bottom + 6, true); });
  viewer.addEventListener("keydown", (e) => { if (!docked()) trapTab(viewer, e); });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && layers.length) { e.preventDefault(); closeLayer(); return; }
    if (e.key === "Escape" && !viewer.hidden) { closeViewer(); return; }
    if ($("app").hidden || editable(e.target)) return;
    if (!viewer.hidden && sheet.hidden && menuwrap.hidden) {
      if (e.target.tagName === "VIDEO" || e.target.tagName === "AUDIO") return;
      if (e.key === "ArrowLeft") step(-1);
      if (e.key === "ArrowRight") step(1);
      if (docked() && (e.key === "ArrowUp" || e.key === "ArrowDown") && !vBody.contains(e.target)) { e.preventDefault(); step(e.key === "ArrowUp" ? -1 : 1); }
      if (e.key === "Delete") $("vDel").click();
      if (!docked()) return;
    }
    if (e.key === "/" && !layers.length) { e.preventDefault(); setFinding(true); }
  });

  // ================================================================ settings
  function opt(title, text, ...side) {
    return h("div", { class: "opt" }, h("div", {}, h("b", { text: title }), text ? h("p", text.nodeType ? {} : { text }, text.nodeType ? text : null) : null), side.length ? h("div", { class: "side" }, side) : null);
  }
  function toggleBtn(label, on, go) {
    const b = h("button", { class: "switch", type: "button", role: "switch", "aria-checked": String(!!on), "aria-label": label });
    b.addEventListener("click", async () => { const want = b.getAttribute("aria-checked") !== "true"; b.setAttribute("aria-checked", String(!!(await go(want)))); });
    return b;
  }
  async function openSettings() {
    const kids = await settingsKids();
    const me = openSheet(() => kids, null, { page: true, again: async () => {      // back from a page further in: fresh numbers
      const next = await settingsKids(), top = panel.scrollTop;
      if (pages[pages.length - 1] !== me) return;
      panel.replaceChildren(...next);
      panel.scrollTop = top;
    } });
  }
  const group = (t) => h("p", { class: "group", text: t });
  async function settingsKids() {
    const [cacheSize, notify, repo] = [await cache.size(), await db.get("kv", "notify").catch(() => false), client.cfg];
    await readShared();
    const v = view(), total = v.items.reduce((a, it) => a + it.size, 0);
    const name = h("input", { type: "text", value: device, maxlength: 24, "aria-label": "这台设备的名字" });
    name.value = device;
    name.addEventListener("change", () => { device = R.cleanDevice(name.value) || guessDevice(); name.value = device; db.put("kv", device, "device"); draw(); });
    const days = h("select", { "aria-label": "自动清理" }, [[0, "不清理"], [3, "3 天前的"], [7, "7 天前的"], [30, "30 天前的"], [90, "90 天前的"]].map(([d, t]) => {
      const o = h("option", { value: String(d), text: t }); o.selected = (shared.autoDays || 0) === d; return o;
    }));
    days.addEventListener("change", () => {
      shared.autoDays = +days.value;
      tidyAt = Date.now() + 60000;
      pushOp({ k: "set", patch: { autoDays: +days.value } });
      toast(+days.value ? "所有设备都会按这个来：" + days.value + " 天前的自动删掉，置顶的留着。" : "不再自动清理。", { ms: 4000 });
    });
    const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    const folderBtns = () => (folder
      ? [h("button", { class: "btn", type: "button", text: "换文件夹", onclick: pickFolder }), h("button", { class: "btn", type: "button", text: "关闭", onclick: () => { folder = null; db.del("kv", "folder"); banner("folder", null); refresh(); } })]
      : [h("button", { class: "btn", type: "button", text: "选文件夹", onclick: pickFolder })]);
    const pickFolder = async () => {
      try {
        const handle = await window.showDirectoryPicker({ id: "relay", mode: "readwrite" });
        folder = { handle, since: Date.now() };
        await db.put("kv", folder, "folder");
        refresh();
        toast("以后别的设备传来的文件会自动存进“" + handle.name + "”。", { ms: 4000 });
      } catch (e) { if (e.name !== "AbortError") toast("这个文件夹不让用，在桌面新建一个再选。", { err: true }); }
    };
    const refresh = () => { const n = folderOpt(); fEl.replaceWith(n); fEl = n; };
    const folderOpt = () => opt("自动存到文件夹", folder ? "别的设备传来的文件会自动存进“" + folder.handle.name + "”，之后就是电脑里的普通文件，可以随便复制、拖进任何上传框。" : "选一个文件夹，别的设备传来的文件会自动存进去，之后就能像普通文件一样复制、拖进任何上传框。这个页面开着时才会存。", ...folderBtns());
    let fEl = canFolder ? folderOpt() : null;
    return [
      pageHead("设置"),
      group("设备"),
      opt("添加设备", "显示一个二维码，另一台设备扫一下就连好，不用再粘贴令牌。", h("button", { class: "btn solid", type: "button", text: "二维码", onclick: showQr })),
      opt("这台设备叫", "发出去的东西会标上这个名字。", name),
      fEl,
      window.Notification && navigator.serviceWorker ? opt("新内容提醒", finePointer ? "页面在后台时弹系统通知。页面要开着，可能晚一分钟左右。" : "页面刚切到后台时能弹通知，手机把它彻底关掉以后就收不到了。", toggleBtn("新内容提醒", notify && Notification.permission === "granted", async (on) => {
        if (on && (await Notification.requestPermission()) !== "granted") { toast("浏览器没给通知权限，到网站设置里打开。", { err: true }); on = false; }
        await db.put("kv", on, "notify");
        return on;
      })) : null,
      installed ? null : opt(isHarmony ? "放到桌面" : "装成应用", installEvent ? "有自己的图标和窗口。" + (isDroid ? "装好后，其他 App 的分享菜单里会多出“中转站”。" : "") : isApple ? "在 Safari 里点分享按钮，选“添加到主屏幕”。装好后要再连接一次。" : isHarmony ? "点浏览器右下角的四个点，选“添加至桌面”，以后点图标就能打开。" : "在浏览器菜单里找“安装应用”或“添加到主屏幕”，以后点图标就能打开。",
        installEvent ? h("button", { class: "btn", type: "button", text: "安装", onclick: async () => { const e = installEvent; installEvent = null; await closeLayer(); e.prompt(); } }) : null),
      isHarmony ? opt("从别的 App 传过来", "在那个 App 里点分享，选系统的“中转站”，再回到这个网页，把它从中转站里拖进来。")
        : isDroid ? opt("从别的 App 分享过来", "装一个小应用，之后在别的 App 里点分享，选它就直接传到这里。", h("button", { class: "btn", type: "button", text: "怎么装", onclick: showShareApp })) : null,
    group("空间"),
      opt("自动清理", "对所有设备生效，置顶的不会清。", days),
      opt("已用空间", "现在 " + v.items.length + " 个，" + fmtSize(total) + "。删掉的还留着约 " + fmtSize(shared.garbage || 0) + "，会定期自动清掉，也可以现在就清。",
        h("button", { class: "btn", type: "button", text: "清掉", disabled: !(shared.garbage > 0), onclick: async (e) => {
          const b = e.currentTarget;
          b.disabled = true;
          try { await client.squash(); again(); toast("清好了。GitHub 那边的空间会过一阵子才真正释放。", { ms: 4500 }); } catch (err) { b.disabled = false; toast("没清成，" + say(err) + "。", { err: true }); }
        } }), h("button", { class: "btn", type: "button", text: "全部删除", onclick: wipeAll })),
      opt("本机缓存", "看过、下过的文件在这台设备上留了一份，再打开就不用等。现在 " + fmtSize(cacheSize) + "。", h("button", { class: "btn", type: "button", text: "清空", disabled: !cacheSize, onclick: async (e) => { e.currentTarget.disabled = true; await db.clear("blobs"); await db.clear("meta"); await dropFits(); again(); toast("已清空本机缓存。"); } })),
      group("账号"),
      opt("GitHub 仓库", repo.owner + "/" + repo.repo + "  ·  网页版本 " + VERSION),
      opt("换令牌", "令牌过期或弄丢时用。", h("button", { class: "btn", type: "button", text: "换令牌", onclick: changeToken })),
      opt("在这台设备上退出", "删掉这台设备上的令牌和缓存，GitHub 里的文件不动。设备丢了的话，要去 GitHub 删掉那个令牌。", h("button", { class: "btn", type: "button", text: "退出", onclick: logout }))
    ].filter(Boolean);
  }
  $("setBtn").addEventListener("click", openSettings);
  let installEvent = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; });

  async function wipeAll() {
    const n = view().items.length;
    if (!(await ask({ title: "全部删除？", text: "GitHub 里的 " + n + " 个和历史记录会一起删掉，置顶的也不留，删了找不回来。", ok: "全部删除", danger: true }))) return;
    toast("正在删除…", { stay: true });
    try {
      ops = []; saveOps();
      await client.wipe();
      await readShared();
      again();
      toast("已全部删除。");
    } catch (e) { toast("没删成，" + say(e) + "。", { err: true }); }
    draw();
  }
  async function logout() {
    const left = up.items.filter((q) => q.state !== "fail").length;
    if (!(await ask({ title: "在这台设备上退出？", text: left ? "还有 " + left + " 个没传完，退出后就不传了。" : "下次用要重新扫码或粘贴令牌。", ok: "退出", danger: !!left }))) return;
    clearTimeout(pollTimer);
    client = null;
    for (const s of ["kv", "queue", "qfiles", "blobs", "meta"]) await db.clear(s).catch(() => {});
    await dropFits();
    try { localStorage.removeItem("relay.draft"); } catch (e) { /* fine */ }
    location.replace(location.pathname);
  }
  const tokenLink = (owner) => "https://github.com/settings/personal-access-tokens/new?name=relay&description=" + encodeURIComponent("中转站：只读写 relay-data 这一个仓库") +
    "&expires_in=365&contents=write" + (owner ? "&target_name=" + encodeURIComponent(owner) : "");
  async function changeToken() {
    window.open(tokenLink(client.cfg.owner), "_blank", "noopener");
    const t = await ask({ title: "换令牌", text: "刚打开的 GitHub 页面里，Repository access 选 Only select repositories → " + client.cfg.repo + "，点 Generate token，把 github_pat_ 开头的那串粘到这里。其他设备可以再扫一次二维码。", input: "password", hint: "github_pat_…", ok: "换上" });
    if (!t) return;
    try {
      const c = await R.Client.check(Object.assign({}, client.cfg, { token: t }));
      await db.put("kv", c.cfg, "cfg");
      client.cfg = c.cfg;
      client.etag = null;
      banner("token", null);
      toast("换好了。");
      up.resume();
      schedule(0);
    } catch (e) { toast(say(e) + "。", { err: true }); }
  }

  // ================================================================ connecting another device by QR code
  const packCfg = (c, dev) => btoa(String.fromCharCode(...new TextEncoder().encode([c.owner, c.repo, c.branch, c.token].concat(dev || []).join("\n")))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  function unpackCfg(s) {
    try {
      const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
      const [owner, repo, branch, token] = new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))).split("\n");
      return owner && repo && token && /^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(repo) ? { owner, repo, branch: branch || "main", token } : null;
    } catch (e) { return null; }
  }
  function showShareApp() {
    const copy = h("button", { class: "btn", type: "button", text: "复制连接码", onclick: async () => {
      try { await putText(location.origin + location.pathname + "#k=" + packCfg(client.cfg, device)); toast("已复制。它等于钥匙，粘进小应用以后再随便复制点别的，把它盖掉。", { ms: 6000 }); }
      catch (e) { toast("浏览器没让写剪贴板，再点一次试试。", { err: true }); }
    } });
    const li = (t, p, el) => h("li", {}, h("b", { text: t }), h("p", { text: p }), el || null);
    openSheet(() => [
      pageHead("从别的 App 分享过来"),
      h("ol", { class: "steps" },
        li("下载安装包", "不到 100 KB。浏览器要是问用什么打开，选保存。", h("a", { class: "btn", href: "app/relay-share.apk", download: "relay-share.apk", text: "下载 relay-share.apk" })),
        li("安装", "点下载好的 relay-share.apk 安装。系统会提示来源未知，这是你自己的应用，允许就行。"),
        li("连接", "点下面的按钮复制连接码，打开刚装的“传到中转站”，点“粘贴连接码”。", copy)),
      h("p", { class: "vnote", text: "以后在图库、文件管理或别的 App 里点分享，选“传到中转站”，传完它会自己关掉。它只会把东西发到你自己的 GitHub 仓库。" })
    ], null, { page: true });
  }
  async function showQr() {
    try { await loadScript("lib/qrcode.js"); } catch (e) { toast(say(e), { err: true }); return; }
    const q = window.qrcode(0, "M");
    q.addData(location.origin + location.pathname + "#k=" + packCfg(client.cfg));
    q.make();
    const n = q.getModuleCount(), c = h("canvas");
    c.width = c.height = (n + 2) * 8;
    const g = c.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#000";
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect((x + 1) * 8, (y + 1) * 8, 8, 8);
    let t = 0;
    const me = openSheet(() => [
      pageHead("添加设备"),
      h("div", { class: "qr" }, c),
      h("div", { class: "ask" }, h("p", { text: "用另一台设备的相机扫，或者在那台设备上打开中转站，点“扫码连接”。这个码就是钥匙，不要截图发给别人。两分钟后自动关掉。" }))
    ], () => clearTimeout(t), { page: true });
    t = setTimeout(() => closeTo(me.close), 120000);
  }
  async function scan() {
    let stream, stop = false, found = null;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } }); }
    catch (e) { setupMsg("打不开相机。到浏览器的网站设置里允许使用相机，或者直接用系统相机扫。"); return; }
    const video = h("video", { muted: true, playsInline: true, autoplay: true });
    video.srcObject = stream;
    openSheet(() => [
      pageHead("扫码连接"),
      h("div", { class: "cam" }, video), h("div", { class: "ask" }, h("p", { text: "对准另一台设备上 设置 → 添加设备 里的二维码。" }))
    ], () => { stop = true; stream.getTracks().forEach((t) => t.stop()); if (found) offer(found); }, { page: true });
    video.play().catch(() => {});
    let native = null;
    try { if (window.BarcodeDetector && (await BarcodeDetector.getSupportedFormats()).includes("qr_code")) native = new BarcodeDetector({ formats: ["qr_code"] }); } catch (e) { native = null; }
    if (!native) await loadScript("lib/jsqr.js").catch(() => {});
    const c = h("canvas"), g = c.getContext("2d", { willReadFrequently: true });
    while (!stop) {
      await sleep(160);
      if (!video.videoWidth) continue;
      let text = null;
      try {
        if (native) { const r = await native.detect(video); text = r[0] && r[0].rawValue; }
        else if (window.jsQR) {
          const k = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
          c.width = video.videoWidth * k;
          c.height = video.videoHeight * k;
          g.drawImage(video, 0, 0, c.width, c.height);
          const r = window.jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
          text = r && r.data;
        }
      } catch (e) { native = null; loadScript("lib/jsqr.js").catch(() => {}); }
      const m = text && /#k=([\w-]+)/.exec(text), cfg = m && unpackCfg(m[1]);
      if (cfg && !stop) { found = cfg; stop = true; closeLayer(); }
    }
  }
  // a code can point anywhere, so say where before joining
  async function offer(cfg) {
    const now = await db.get("kv", "cfg").catch(() => null);
    const same = now && now.owner === cfg.owner && now.repo === cfg.repo;
    const text = "以后这台设备传的东西会存进 " + cfg.owner + " 的私有仓库 " + cfg.repo + "。" + (now && !same ? "现在连的是 " + now.owner + "/" + now.repo + "，会换掉。" : "") + "确认这是你自己的再继续。给这台设备起个名字：";
    const name = await ask({ title: "连接到 " + cfg.owner + "/" + cfg.repo + "？", text, input: "text", value: (await db.get("kv", "device").catch(() => "")) || guessDevice(), ok: "连接" });
    if (name === null) { if (!client) showSetup(); return; }
    join(cfg, name);
  }

  // ================================================================ first connection
  function setupMsg(t, ok) { $("fMsg").textContent = t || ""; $("fMsg").classList.toggle("ok", !!ok); }
  function showSetup() {
    $("app").hidden = $("pane").hidden = true;
    $("setup").hidden = false;
    const m = /^([\w-]+)\.github\.io$/i.exec(location.hostname);
    if (!$("fOwner").value && m) $("fOwner").value = m[1];
    if (!$("fDev").value) $("fDev").value = guessDevice();
    links();
    $("scanBtn").hidden = !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }
  function links() {
    const repo = $("fRepo").value.trim() || "relay-data";
    $("linkRepo").href = "https://github.com/new?name=" + encodeURIComponent(repo) + "&visibility=private&description=" + encodeURIComponent("中转站的文件");
    $("linkToken").href = tokenLink($("fOwner").value.trim());
    document.querySelectorAll(".repoName").forEach((e) => { e.textContent = repo; });
  }
  $("fOwner").addEventListener("input", links);
  $("fRepo").addEventListener("input", links);
  $("scanBtn").addEventListener("click", scan);
  $("setupForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join({ owner: $("fOwner").value.trim(), repo: $("fRepo").value.trim(), token: $("fToken").value.trim() }, $("fDev").value);
  });
  async function join(cfg, name) {
    if (!cfg.owner || !cfg.repo || !cfg.token) return;
    $("fGo").disabled = true;
    setupMsg("正在连接…", true);
    if (client) toast("正在连接…", { stay: true });
    try {
      const old = await db.get("kv", "cfg").catch(() => null);
      const c = await R.Client.check(cfg);
      device = R.cleanDevice(name) || guessDevice();
      if (old && (old.owner !== c.cfg.owner || old.repo !== c.cfg.repo)) for (const s of ["blobs", "meta", "queue", "qfiles"]) await db.clear(s);
      await db.put("kv", c.cfg, "cfg");
      await db.put("kv", device, "device");
      await db.put("kv", { repo: c.base, state: c.state }, "state");
      $("fToken").value = "";
      setupMsg("");
      if (client) { location.replace(location.pathname); return; }
      await start();
      toast("连好了。" + ((await db.persistent()) ? "" : "这是无痕窗口，关掉以后要重新连接。"));
    } catch (e) {
      const t = e.code === "auth" ? "令牌不对，或者已经过期了。重新复制一次试试" : say(e);
      if (client) toast(t + "。", { err: true }); else { showSetup(); setupMsg(t + "。"); }
    } finally { $("fGo").disabled = false; }
  }

  // ================================================================ the window's shape
  function reshape() {
    expanded = false;
    watch();
    if ($("app").hidden) return;
    frame();
    draw();
    fit();
    refit();
  }
  slimMQ.addEventListener("change", reshape);
  wideMQ.addEventListener("change", reshape);
  let fitT = 0;
  window.addEventListener("resize", () => { clearTimeout(fitT); fitT = setTimeout(refit, 250); });
  // on a phone the box sits at the bottom: the list ends above it, and it rises with the keyboard
  const rootStyle = document.documentElement.style;
  if (window.ResizeObserver) new ResizeObserver(() => rootStyle.setProperty("--dock", $("dock").offsetHeight + "px")).observe($("dock"));
  const vv = window.visualViewport;
  if (vv) {
    const lift = () => {
      const gap = window.innerHeight - vv.height - vv.offsetTop;
      rootStyle.setProperty("--kb", vv.scale < 1.02 && gap > 90 ? Math.round(gap) + "px" : "0px");
    };
    vv.addEventListener("resize", lift);
    vv.addEventListener("scroll", lift);
  }

  // ================================================================ start
  const channel = window.BroadcastChannel ? new BroadcastChannel("relay") : null;
  if (channel) channel.onmessage = (e) => { if (client && e.data && e.data.type === "state") client.restore().catch(() => {}); if (up && e.data && e.data.type === "queue") up.load(); };

  async function start() {
    client = await R.open();
    if (!client) { showSetup(); return; }
    device = (await db.get("kv", "device").catch(() => "")) || guessDevice();
    ops = (await db.get("kv", "ops").catch(() => null)) || [];
    if (canBatch) { batchDir = (await db.get("kv", "batch").catch(() => null)) || null; batchOff = (await db.get("kv", "batchOff").catch(() => "")) || ""; }
    folder = canFolder ? (await db.get("kv", "folder").catch(() => null)) || null : null;
    client.onstate = onState;
    up = new R.Uploader(client, {
      changed: uploadChanged,
      thumb: makeThumb,
      sending: (list) => list.forEach((q) => mine.add(q.id)),
      done: (list) => {
        list.forEach((q) => { if (q.note) texts.set(q.id, q.text); });
        const files = list.filter((q) => !q.note);
        if (files.length && !up.busy() && document.body.classList.contains("viewing")) toast(files.length === 1 ? "已传好 " + short(files[0].name, 40) + "。" : "传好了。");
        drawUp();
        keepAwake();
        draw();
      },
      stopped: needToken
    });
    up.uid = await R.deviceId();
    $("setup").hidden = true;
    $("app").hidden = $("pane").hidden = false;
    try { input.value = localStorage.getItem("relay.draft") || ""; } catch (e) { /* fine */ }
    fit();
    draw();
    await up.load();
    draw();
    readLive();
    if (up.items.length) up.kick(); else setTimeout(() => { if (!up.busy()) up.hush(); }, 6000);
    if (ops.length) flushSoon(500);
    poll();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if (window.launchQueue) window.launchQueue.setConsumer(async (p) => { if (p.files && p.files.length) enqueue(await Promise.all(p.files.map((f) => f.getFile()))); });
    warm();
  }
  function warm() {
    const c = navigator.connection;
    if (!navigator.serviceWorker || (c && c.saveData)) return;
    setTimeout(() => navigator.serviceWorker.ready.then((r) => r.active && r.active.postMessage({ type: "warm" })), 8000);
  }

  // ---- works offline, updates itself
  if ("serviceWorker" in navigator) {
    const had = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
      const offerNew = (w) => banner("new", { text: "中转站有新版本。", label: "更新", go: () => w.postMessage({ type: "update" }) });
      if (reg.waiting && had) offerNew(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        if (w) w.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) offerNew(w); });
      });
      setInterval(() => reg.update().catch(() => {}), 60 * 60000);
    }).catch(() => {});
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (had && !reloading) { reloading = true; location.reload(); } });
  }
  // the typeface comes later, so a slow font server never holds up the page
  requestAnimationFrame(() => setTimeout(() => document.head.append(h("link", { rel: "stylesheet", href: "https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Noto+Serif+SC:wght@400;600&display=swap" })), 0));

  (async () => {
    const key = /^#k=([\w-]+)$/.exec(location.hash), shareN = /[?&]shared=(-?\d+)/.exec(location.search);
    if (key || shareN) history.replaceState(null, "", location.pathname);      // the code must not stay in the address bar
    const cfg = key && unpackCfg(key[1]);
    if (!cfg) { await start(); if (key) toast("这个二维码不对，重新扫一次。", { err: true }); }
    else if (await db.get("kv", "cfg").catch(() => null)) { await start(); offer(cfg); }
    else { showSetup(); offer(cfg); }
    if (shareN) {
      const n = +shareN[1];
      if (n < 0) toast("分享来的内容没接住，再分享一次试试。", { err: true });
      else if (!client) setupMsg("收到分享的 " + n + " 个，连接后会自动上传。", true);
      else if (n) toast("收到分享的 " + n + " 个，正在上传。");
    }
  })();
})();
