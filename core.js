/* 中转站 core: storage, GitHub client, upload queue.
   Loaded by the page (<script>) and by the service worker (importScripts). */
(function (root) {
  "use strict";

  const API = "https://api.github.com";
  const PART = 10 * 1024 * 1024;           // big files are stored in 10 MB pieces
  const MAX_FILE = 500 * 1024 * 1024;
  const CACHE_LIMIT = 400 * 1024 * 1024;   // downloaded files kept on this device
  const SETTINGS = "relay.json";           // settings shared by all devices
  const SQUASH = "relay: squash", WIPE = "relay: wipe";
  const AUTHOR = { name: "relay", email: "relay@example.invalid" };   // keeps these commits off the contribution graph
  const PARALLEL = 3;

  const enc = new TextEncoder();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ================================================================ errors
  function fail(code, extra) {
    return Object.assign(new Error(code), { code }, extra || {});
  }

  // ================================================================ IndexedDB
  const STORES = { kv: null, queue: { keyPath: "id" }, qfiles: null, blobs: null, meta: { keyPath: "sha" } };
  let dbp = null;
  const mem = {};                           // used only when IndexedDB is blocked (private windows)
  for (const s in STORES) mem[s] = new Map();

  function openDb() {
    if (!dbp) {
      dbp = new Promise((resolve) => {
        let rq;
        try { rq = root.indexedDB.open("relay", 1); } catch (e) { resolve(null); return; }
        rq.onupgradeneeded = () => {
          for (const s in STORES) {
            if (!rq.result.objectStoreNames.contains(s)) rq.result.createObjectStore(s, STORES[s] || undefined);
          }
        };
        rq.onsuccess = () => {
          const d = rq.result;
          d.onversionchange = () => { d.close(); dbp = null; };
          d.onclose = () => { dbp = null; };
          resolve(d);
        };
        rq.onerror = () => resolve(null);
      });
    }
    return dbp;
  }
  async function idb(store, mode, run) {
    const d = await openDb();
    if (!d) return undefined;
    return new Promise((resolve, reject) => {
      let out;
      const tx = d.transaction(store, mode);
      const rq = run(tx.objectStore(store));
      if (rq) rq.onsuccess = () => { out = rq.result; };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error || fail("storage"));
      tx.onabort = () => reject(tx.error || fail("storage"));
    });
  }
  const db = {
    async persistent() { return !!(await openDb()); },
    async get(store, key) {
      if (!(await openDb())) return mem[store].get(key);
      return idb(store, "readonly", (s) => s.get(key));
    },
    async all(store) {
      if (!(await openDb())) return [...mem[store].values()];
      return idb(store, "readonly", (s) => s.getAll());
    },
    async put(store, value, key) {
      if (!(await openDb())) { mem[store].set(STORES[store] ? value[STORES[store].keyPath] : key, value); return; }
      await idb(store, "readwrite", (s) => (STORES[store] ? s.put(value) : s.put(value, key)));
    },
    async del(store, key) {
      if (!(await openDb())) { mem[store].delete(key); return; }
      await idb(store, "readwrite", (s) => s.delete(key));
    },
    async clear(store) {
      if (!(await openDb())) { mem[store].clear(); return; }
      await idb(store, "readwrite", (s) => s.clear());
    }
  };

  // one tab (or the service worker) at a time
  function withLock(name, fn, opts) {
    const nav = root.navigator;
    if (nav && nav.locks && nav.locks.request) return nav.locks.request(name, opts || {}, fn);
    return fn({});
  }

  // ================================================================ bytes
  function b64Text(text) {                  // utf-8 text -> base64
    const bytes = enc.encode(text);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64Blob(blob) {                  // binary -> base64, without blowing the stack
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => { const s = String(fr.result); resolve(s.slice(s.indexOf(",") + 1)); };
      fr.onerror = () => reject(fail("read"));
      fr.readAsDataURL(blob);
    });
  }
  // the name git itself gives this content: used to check transfers and to look things up in the cache
  async function gitSha(bytes) {
    if (!(root.crypto && root.crypto.subtle)) return null;
    const head = enc.encode("blob " + bytes.length + "\0");
    const all = new Uint8Array(head.length + bytes.length);
    all.set(head);
    all.set(bytes, head.length);
    const d = new Uint8Array(await root.crypto.subtle.digest("SHA-1", all));
    let s = "";
    for (const b of d) s += (b < 16 ? "0" : "") + b.toString(16);
    return s;
  }

  // ================================================================ names, kinds
  const MIME = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    svg: "image/svg+xml", bmp: "image/bmp", avif: "image/avif", heic: "image/heic", heif: "image/heif", ico: "image/x-icon",
    mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg", mkv: "video/x-matroska",
    mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac",
    ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", weba: "audio/webm", amr: "audio/amr",
    pdf: "application/pdf", md: "text/markdown", csv: "text/csv", json: "application/json", zip: "application/zip",
    doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    apk: "application/vnd.android.package-archive"
  };
  const KINDS = {
    image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic", "heif", "ico"],
    video: ["mp4", "m4v", "webm", "mov", "ogv", "mkv"],
    audio: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "weba", "amr"],
    pdf: ["pdf"],
    text: ["txt", "md", "markdown", "csv", "tsv", "json", "ipynb", "py", "tex", "bib", "sty", "cls", "m",
      "c", "h", "cpp", "cc", "hpp", "java", "js", "mjs", "ts", "css", "html", "htm", "r", "jl", "sh", "bat", "ps1",
      "yaml", "yml", "toml", "ini", "log", "xml", "sql", "rs", "go", "lean", "srt", "vtt"]
  };
  function extOf(name) {
    const m = /\.([^.\/\\]+)$/.exec(name || "");
    return m ? m[1].toLowerCase() : "";
  }
  function kindOf(name) {
    const ext = extOf(name);
    for (const k in KINDS) if (KINDS[k].includes(ext)) return k;
    return "other";
  }
  function mimeOf(name) {
    const ext = extOf(name);
    return MIME[ext] || (KINDS.text.includes(ext) ? "text/plain" : "application/octet-stream");
  }
  function cleanName(name) {
    let n = String(name || "").normalize("NFC").replace(/[\/\\\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, "_")
      .replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
    if (!n || /^git~\d+$/i.test(n)) n = "未命名";
    while (enc.encode(n).length > 180) {     // Windows and git both stop at 255 bytes
      const ext = extOf(n), base = ext ? n.slice(0, -(ext.length + 1)) : n;
      if (ext.length > 20 || base.length < 2) { n = n.slice(0, 40); break; }
      n = base.slice(0, -Math.max(1, Math.ceil((enc.encode(n).length - 180) / 4))).trim() + "." + ext;
    }
    return n;
  }
  function cleanDevice(name) {
    return String(name || "").replace(/[\/\\~\u0000-\u001f\u007f]/g, "").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 24).trim();
  }
  let lastStamp = 0;
  function newId() {                        // time first, so ids sort in the order things were added
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    return lastStamp + "-" + Math.random().toString(36).slice(2, 7).padEnd(5, "0");
  }

  // ================================================================ repository layout
  //   notes/<id>~<device>.txt                text sent from the box
  //   files/<id>~<device>/<name>             a file
  //   big/<id>~<device>/<name>/0000 0001 …   a file over 10 MB, in pieces
  //   thumbs/<id>.txt                        small JPEG preview, base64
  //   pins/<id>                              pinned
  //   live/<device id>~<device>              "I'm uploading something big", while it lasts
  //   relay.json                             settings shared by all devices
  //   README.md CLAUDE.md claude/…           notes and a small tool for Claude; never shown, never wiped
  const KEEP = /^(README\.md|CLAUDE\.md|claude\/.*)$/;
  function pathsFor(q) {
    const dir = q.id + (q.dev ? "~" + q.dev : "");
    if (q.note) return ["notes/" + dir + ".txt"];
    if (q.parts.length === 1) return ["files/" + dir + "/" + q.name];
    return q.parts.map((_, i) => "big/" + dir + "/" + q.name + "/" + String(i).padStart(4, "0"));
  }
  function parse(entries) {
    const items = new Map(), thumbs = new Map(), pins = new Map(), live = [];
    let settings = null;
    const add = (id, dev, name, note) => {
      let it = items.get(id);
      if (!it) {
        it = { id, stamp: +id.split("-")[0], dev: dev || "", name, note: !!note, size: 0, parts: [] };
        it.kind = note ? "note" : kindOf(name);
        items.set(id, it);
      }
      return it;
    };
    for (const e of entries) {
      let m;
      if ((m = /^files\/(\d+-[a-z0-9]+)(?:~([^\/]*))?\/([^\/]+)$/.exec(e.path))) {
        add(m[1], m[2], m[3]).parts.push({ sha: e.sha, size: e.size, path: e.path });
      } else if ((m = /^big\/(\d+-[a-z0-9]+)(?:~([^\/]*))?\/([^\/]+)\/(\d{4})$/.exec(e.path))) {
        add(m[1], m[2], m[3]).parts[+m[4]] = { sha: e.sha, size: e.size, path: e.path };
      } else if ((m = /^notes\/(\d+-[a-z0-9]+)(?:~([^\/]*))?\.txt$/.exec(e.path))) {
        add(m[1], m[2], "", true).parts.push({ sha: e.sha, size: e.size, path: e.path });
      } else if ((m = /^thumbs\/(\d+-[a-z0-9]+)\.(txt|jpg)$/.exec(e.path))) {
        thumbs.set(m[1], { sha: e.sha, size: e.size, path: e.path, b64: m[2] === "txt" });
      } else if ((m = /^pins\/(\d+-[a-z0-9]+)$/.exec(e.path))) {
        pins.set(m[1], e);
      } else if ((m = /^live\/([a-z0-9]+)~(.*)$/.exec(e.path))) {
        live.push({ uid: m[1], dev: m[2], sha: e.sha, size: e.size, path: e.path });
      } else if (e.path === SETTINGS) {
        settings = e;
      }
    }
    const list = [];
    for (const it of items.values()) {
      for (let i = 0; i < it.parts.length; i++) if (!it.parts[i]) it.broken = true;
      it.parts = it.parts.filter(Boolean);
      it.size = it.parts.reduce((a, p) => a + p.size, 0);
      it.thumb = thumbs.get(it.id) || null;
      it.pinned = pins.has(it.id);
      list.push(it);
    }
    list.sort((a, b) => a.stamp - b.stamp || (a.id < b.id ? -1 : 1));
    return { items: list, byId: items, thumbs, pins, settings, live };
  }

  // ================================================================ downloaded content, by git name
  const cache = {
    async get(sha) {
      try {
        const b = await db.get("blobs", sha);
        if (b) db.get("meta", sha).then((m) => m && db.put("meta", { sha, size: m.size, at: Date.now() })).catch(() => {});
        return b || null;
      } catch (e) { return null; }
    },
    async put(sha, blob) {
      try {
        await db.put("blobs", blob, sha);
        await db.put("meta", { sha, size: blob.size, at: Date.now() });
        cache.trimSoon();
      } catch (e) { /* storage full: works without */ }
    },
    async size() {
      try { return (await db.all("meta")).reduce((a, m) => a + m.size, 0); } catch (e) { return 0; }
    },
    trimSoon() {
      clearTimeout(cache._t);
      cache._t = setTimeout(() => cache.trim().catch(() => {}), 3000);
    },
    async trim(limit) {
      const max = limit === undefined ? CACHE_LIMIT : limit;
      const all = (await db.all("meta")).sort((a, b) => a.at - b.at);
      let total = all.reduce((a, m) => a + m.size, 0);
      for (const m of all) {
        if (total <= max) break;
        await db.del("blobs", m.sha);
        await db.del("meta", m.sha);
        total -= m.size;
      }
    }
  };

  // ================================================================ GitHub
  class Client {
    constructor(cfg) {
      this.cfg = cfg;                       // {owner, repo, branch, token}
      this.state = null;                    // {commit, tree, message, root, entries}
      this.etag = null;
      this.old = [];                        // commits already replaced: a lagging GitHub server may still show them
      this.recent = new Map();              // what this device just added, to put back if a clean-up raced with it
      this.writes = [];
      this.inflight = new Map();
      this.hold = 0;
      this.onstate = null;
    }
    get base() { return "/repos/" + encodeURIComponent(this.cfg.owner) + "/" + encodeURIComponent(this.cfg.repo); }

    // ---- plain requests. Only headers that GitHub's cross-origin rules document are sent.
    headers(accept) {
      return { Authorization: "Bearer " + this.cfg.token, Accept: accept || "application/vnd.github+json" };
    }
    static problem(status, get, data) {
      const msg = (data && data.message) || "";
      if (status === 401) return fail("auth", { status });
      if (status === 429 || (status === 403 && (/rate limit|abuse|too many/i.test(msg) || get("x-ratelimit-remaining") === "0"))) {
        const after = +get("retry-after"), reset = +get("x-ratelimit-reset");
        let at = Date.now() + 60000;
        if (after) at = Date.now() + after * 1000;
        else if (get("x-ratelimit-remaining") === "0" && reset) at = reset * 1000 + 1000;
        return fail("limit", { status, retryAt: at });
      }
      if (status === 403) return fail("forbidden", { status, detail: msg });
      if (status === 404) return fail("missing", { status, detail: msg });
      if (status === 409) return fail("conflict", { status, detail: msg });
      if (status === 413) return fail("large", { status, detail: msg });
      if (status === 422) return fail("reject", { status, detail: msg });
      return fail("server", { status, detail: msg });
    }
    async req(path, o) {
      o = o || {};
      const headers = this.headers(o.accept);
      if (o.body) headers["Content-Type"] = "application/json";
      if (o.etag) headers["If-None-Match"] = o.etag;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), o.timeout || 30000);
      if (o.ctl) o.ctl.abort = () => ctl.abort();
      let res;
      try {
        res = await fetch(API + path, {
          method: o.method || "GET", headers, cache: "no-store", referrerPolicy: "no-referrer", signal: ctl.signal,
          body: o.body ? JSON.stringify(o.body) : undefined
        });
      } catch (e) {
        clearTimeout(timer);
        throw fail(o.ctl && o.ctl.gone ? "abort" : "network");
      }
      if (o.raw && res.ok) { clearTimeout(timer); return res; }
      if (res.status === 304) { clearTimeout(timer); return { status: 304 }; }
      let data = null;
      try { data = res.status === 204 ? null : await res.json(); } catch (e) {
        if (res.ok) { clearTimeout(timer); throw fail("network"); }
      }
      clearTimeout(timer);
      if (!res.ok) throw Client.problem(res.status, (h) => res.headers.get(h), data);
      return o.meta ? { status: res.status, data, etag: res.headers.get("etag") } : data;
    }

    // ---- writes are paced below GitHub's limits (80 a minute, 500 an hour)
    async pace() {
      for (;;) {
        const now = Date.now();
        this.writes = this.writes.filter((t) => now - t < 3600000);
        const minute = this.writes.filter((t) => now - t < 60000);
        let at = 0;
        if (minute.length >= 76) at = minute[minute.length - 76] + 60500;
        if (this.writes.length >= 480) at = Math.max(at, this.writes[this.writes.length - 480] + 3600500);
        if (at <= now) break;
        if (at - now > 90000) throw fail("limit", { retryAt: at });
        this.hold = at;                     // shown as "queueing"
        await sleep(at - now);
      }
      this.writes.push(Date.now());
    }
    async write(path, method, body, o) {
      await this.pace();
      return this.req(path, Object.assign({ method, body, timeout: 60000 }, o || {}));
    }

    // ---- file content. XMLHttpRequest where there is one, because only it reports upload progress
    async postBlob(bytes, onProgress, ctl) {
      const b64 = await b64Blob(new Blob([bytes]));
      if (ctl && ctl.gone) throw fail("abort");
      if (typeof XMLHttpRequest === "undefined") {
        return (await this.write(this.base + "/git/blobs", "POST", { content: b64, encoding: "base64" }, { ctl, timeout: 600000 })).sha;
      }
      await this.pace();
      if (ctl && ctl.gone) throw fail("abort");
      return new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open("POST", API + this.base + "/git/blobs");
        const h = this.headers();
        for (const k in h) x.setRequestHeader(k, h[k]);
        x.setRequestHeader("Content-Type", "application/json");
        let quiet = null;
        const watch = () => {               // a dead connection shows up as silence
          clearTimeout(quiet);
          quiet = setTimeout(() => x.abort(), 90000);
        };
        watch();
        x.upload.onprogress = (e) => { watch(); if (onProgress && e.total) onProgress(e.loaded / e.total); };
        x.onload = () => {
          clearTimeout(quiet);
          let data = null;
          try { data = JSON.parse(x.responseText); } catch (e) { /* not json */ }
          if (x.status >= 200 && x.status < 300 && data && data.sha) resolve(data.sha);
          else reject(Client.problem(x.status, (n) => x.getResponseHeader(n), data));
        };
        x.onerror = () => { clearTimeout(quiet); reject(fail("network")); };
        x.onabort = () => { clearTimeout(quiet); reject(fail(ctl && ctl.gone ? "abort" : "network")); };
        if (ctl) ctl.abort = () => x.abort();
        x.send('{"encoding":"base64","content":"' + b64 + '"}');
      });
    }
    // one stored piece; asked for twice at once, fetched once
    getPart(sha, size, onProgress) {
      let job = this.inflight.get(sha);
      if (!job) {
        job = { listeners: [], loaded: 0 };
        job.promise = (async () => {
          const hit = await cache.get(sha);
          if (hit) return hit;
          for (let n = 0; ; n++) {
            try {
              const res = await this.req(this.base + "/git/blobs/" + sha, { accept: "application/vnd.github.raw+json", raw: true });
              const chunks = [];
              let got = 0;
              if (res.body && res.body.getReader) {
                const rd = res.body.getReader();
                for (;;) {
                  const { done, value } = await Promise.race([rd.read(), sleep(60000).then(() => { throw fail("network"); })]);
                  if (done) break;
                  chunks.push(value);
                  got += value.length;
                  job.loaded = got;
                  job.listeners.forEach((f) => f(got));
                }
              } else {
                chunks.push(new Uint8Array(await res.arrayBuffer()));
              }
              const blob = new Blob(chunks);
              const real = await gitSha(new Uint8Array(await blob.arrayBuffer()));
              if (real && real !== sha) throw fail("network");   // cut short on the way
              await cache.put(sha, blob);
              return blob;
            } catch (e) {
              const err = e.code ? e : fail("network");
              if (err.code !== "network" && err.code !== "server") throw err;
              if (n >= 2) throw err;
              await sleep(800 * (n + 1));
            }
          }
        })();
        const drop = () => this.inflight.delete(sha);
        job.promise.then(drop, drop);
        this.inflight.set(sha, job);
      }
      if (onProgress) { job.listeners.push(onProgress); if (job.loaded) onProgress(job.loaded); }
      return job.promise;
    }
    async getFile(it, onProgress) {
      const loaded = it.parts.map(() => 0);
      const out = new Array(it.parts.length);
      let next = 0;
      const tell = () => onProgress && onProgress(it.size ? Math.min(1, loaded.reduce((a, b) => a + b, 0) / it.size) : 1);
      const worker = async () => {
        while (next < it.parts.length) {
          const i = next++;
          out[i] = await this.getPart(it.parts[i].sha, it.parts[i].size, (n) => { loaded[i] = n; tell(); });
          loaded[i] = it.parts[i].size;
          tell();
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, it.parts.length) }, worker));
      return new Blob(out, { type: it.note ? "text/plain" : mimeOf(it.name) });
    }
    async getText(it) { return (await this.getFile(it)).text(); }

    // ---- reading the repository
    async loadTree(sha) {
      const t = await this.req(this.base + "/git/trees/" + sha + "?recursive=1", { timeout: 60000 });
      return (t.tree || []).filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha, size: e.size || 0 }));
    }
    // asking "anything new?" costs nothing when the answer is no (GitHub doesn't count a 304)
    async poll(force) {
      const r = await this.req(this.base + "/branches/" + encodeURIComponent(this.cfg.branch), { etag: force ? null : this.etag, meta: true });
      if (r.status === 304) return false;
      const b = r.data, sha = b.commit.sha;
      if (this.state && sha === this.state.commit) { this.etag = r.etag; return false; }
      if (this.old.includes(sha)) return false;
      const before = this.state && this.state.commit;
      const tree = b.commit.commit.tree.sha;
      const entries = await this.loadTree(tree);
      if (this.old.includes(sha) || (this.state && this.state.commit) !== before) return false;   // we moved on meanwhile
      this.etag = r.etag;
      this.adopt({ commit: sha, tree, entries, message: b.commit.commit.message || "", root: !(b.commit.parents || []).length });
      return true;
    }
    adopt(next, quiet) {
      const prev = this.state;
      if (prev && prev.commit !== next.commit) {
        this.old.push(prev.commit);
        if (this.old.length > 60) this.old.shift();
      }
      this.state = next;
      if (!quiet) db.put("kv", { repo: this.base, state: next }, "state").catch(() => {});
      if (this.onstate) this.onstate(next, prev, quiet);
    }
    async restore() {                       // last known list, for an instant start
      const s = await db.get("kv", "state").catch(() => null);
      if (s && s.repo === this.base && s.state && s.state.commit !== (this.state && this.state.commit) && !this.old.includes(s.state.commit)) {
        this.adopt(s.state, true);
        return true;
      }
      return false;
    }
    async settings(st) {
      const e = (st || this.state) && (st || this.state).entries.find((x) => x.path === SETTINGS);
      if (!e) return {};
      if (!this._set || this._set.sha !== e.sha) {
        let v = {};
        try { v = JSON.parse(await (await this.getPart(e.sha, e.size)).text()) || {}; } catch (err) { if (err.code) throw err; }
        this._set = { sha: e.sha, v };
      }
      return Object.assign({}, this._set.v);
    }

    // ---- writing. build(view, state) returns [{path, sha, size} | {path, content} | {path, remove:true}]
    //      for the state it is given; if another device got in first it is asked again.
    commit(message, build) {
      return withLock("relay-commit", async () => {
        let last = null;
        for (let n = 0; n < 7; n++) {
          if (n || !this.state) await this.poll(true);
          const st = this.state;
          const changes = await build(parse(st.entries), st);
          if (!changes || !changes.length) return false;
          for (const c of changes) {
            if (c.content !== undefined) {
              const bytes = enc.encode(c.content);
              c.size = bytes.length;
              c.sha = await gitSha(bytes);
            }
          }
          try {
            this.adopt(await this.push(st, message, changes));
            return true;
          } catch (e) {
            if (e.code !== "conflict" && e.code !== "reject" && e.code !== "missing") throw e;
            last = e;
            await sleep(200 + Math.random() * 500 * (n + 1));
          }
        }
        throw last;
      });
    }
    static apply(entries, changes) {
      const m = new Map(entries.map((e) => [e.path, e]));
      for (const c of changes) {
        if (c.remove) m.delete(c.path); else m.set(c.path, { path: c.path, sha: c.sha, size: c.size });
      }
      return [...m.values()];
    }
    async push(st, message, changes) {
      const known = changes.every((c) => c.remove || c.sha);
      const one = changes[0];
      // a single short text goes in one request instead of three
      if (changes.length === 1 && one.content !== undefined) {
        const old = st.entries.find((e) => e.path === one.path);
        const r = await this.signed("/contents/" + one.path.split("/").map(encodeURIComponent).join("/"), "PUT", {
          message, content: b64Text(one.content), branch: this.cfg.branch, sha: old ? old.sha : undefined
        });
        const parent = ((r.commit.parents || [])[0] || {}).sha;
        const tree = r.commit.tree.sha;
        const entries = parent === st.commit && known ? Client.apply(st.entries, changes) : await this.loadTree(tree);
        return { commit: r.commit.sha, tree, entries, message, root: false };
      }
      const tree = await this.write(this.base + "/git/trees", "POST", {
        base_tree: st.tree,
        tree: changes.map((c) => Object.assign({ path: c.path, mode: "100644", type: "blob" },
          c.remove ? { sha: null } : c.content !== undefined ? { content: c.content } : { sha: c.sha }))
      });
      const cm = await this.makeCommit(message, tree.sha, [st.commit]);
      await this.moveBranch(cm.sha, false);
      return {
        commit: cm.sha, tree: tree.sha, message, root: false,
        entries: known ? Client.apply(st.entries, changes) : await this.loadTree(tree.sha)
      };
    }
    makeCommit(message, tree, parents) {
      return this.signed("/git/commits", "POST", { message, tree, parents });
    }
    // commits carry the name "relay"; if GitHub ever objects to that, they go out under the account's own name
    async signed(path, method, body) {
      if (!this.unsigned) {
        try { return await this.write(this.base + path, method, Object.assign({ author: AUTHOR, committer: AUTHOR }, body)); }
        catch (e) { if (e.code !== "reject" || !/author|committer|email/i.test(e.detail || "")) throw e; this.unsigned = true; }
      }
      return this.write(this.base + path, method, body);
    }
    moveBranch(sha, force) {
      return this.write(this.base + "/git/refs/heads/" + encodeURIComponent(this.cfg.branch), "PATCH", { sha, force });
    }

    // ---- one commit with only today's files, so deleted ones stop taking up room
    rewrite(message, build) {
      return withLock("relay-commit", async () => {
        for (let n = 0; n < 4; n++) {
          await this.poll(true);
          const st = this.state;
          const made = await build(st);      // {base_tree?, tree:[…], entries}
          const tree = await this.write(this.base + "/git/trees", "POST", made.base ? { base_tree: made.base, tree: made.tree } : { tree: made.tree });
          const cm = await this.makeCommit(message, tree.sha, []);
          const now = await this.req(this.base + "/branches/" + encodeURIComponent(this.cfg.branch));
          if (now.commit.sha !== st.commit) continue;      // another device just wrote something
          await this.moveBranch(cm.sha, true);
          this.adopt({ commit: cm.sha, tree: tree.sha, message, root: true, entries: await this.loadTree(tree.sha) });
          return true;
        }
        throw fail("conflict");
      });
    }
    async squash() {
      return this.rewrite(SQUASH, async (st) => {
        const s = await this.settings(st);
        s.garbage = 0;
        s.squashed = Date.now();
        delete s.cleared;                    // what it points to goes with the history
        s.from = st.commit;
        return { base: st.tree, tree: [{ path: SETTINGS, mode: "100644", type: "blob", content: JSON.stringify(s) }] };
      });
    }
    async wipe() {
      this.recent.clear();
      return this.rewrite(WIPE, async (st) => {
        const s = await this.settings(st);
        s.garbage = 0;
        s.squashed = Date.now();
        delete s.cleared;
        return { tree: [{ path: SETTINGS, mode: "100644", type: "blob", content: JSON.stringify(s) }]
          .concat(st.entries.filter((e) => KEEP.test(e.path)).map((e) => ({ path: e.path, mode: "100644", type: "blob", sha: e.sha }))) };
      });
    }
    // put back everything the last "clear" took away; how many that was
    async unclear() {
      let n = 0;
      await this.commit("relay: restore", async (v, st) => {
        const s = await this.settings(st), have = new Set(st.entries.map((e) => e.path));
        n = 0;
        if (!s.cleared) return [];
        const was = await this.loadTree(s.cleared.tree).catch((e) => { throw e.code === "missing" ? fail("gone") : e; });
        const back = was.filter((e) => /^(notes|files|big|thumbs|pins)\//.test(e.path) && !have.has(e.path));
        const items = parse(back).items;
        n = items.length;
        s.garbage = Math.max(0, (s.garbage || 0) - items.reduce((a, it) => a + it.size, 0));
        delete s.cleared;
        return back.concat({ path: SETTINGS, content: JSON.stringify(s) });
      });
      return n;
    }
    // a clean-up on another device can swallow an upload that landed in the same instant: put it back
    async repair() {
      const st = this.state;
      if (!st || !st.root || st.message !== SQUASH) return false;
      const have = new Set(st.entries.map((e) => e.path));
      const from = (await this.settings(st)).from;
      const lost = [], ids = [];
      for (const [id, r] of this.recent) {
        if (Date.now() - r.at > 15 * 60000) { this.recent.delete(id); continue; }
        if (!from || r.changes.every((c) => have.has(c.path))) continue;
        // was my commit part of what got cleaned up? then it was deleted on purpose
        const cmp = await this.req(this.base + "/compare/" + r.commit + "..." + from);
        if (cmp.status === "ahead" || cmp.status === "identical") { this.recent.delete(id); continue; }
        lost.push(...r.changes);
        ids.push(id);
      }
      if (!lost.length) return false;
      await this.commit("relay: restore", (view, s) => {
        const now = new Set(s.entries.map((e) => e.path));
        return lost.filter((c) => !now.has(c.path)).map((c) => Object.assign({}, c));
      });
      for (const id of ids) if (this.recent.has(id)) this.recent.get(id).commit = this.state.commit;
      return true;
    }

    // ---- first connection
    static async check(cfg) {
      const c = new Client(Object.assign({ branch: "main" }, cfg));
      const info = await c.req(c.base);
      if (!info.private) throw fail("public");
      if (info.permissions && info.permissions.push === false) throw fail("readonly");
      c.cfg.branch = info.default_branch || "main";
      c.cfg.owner = (info.owner && info.owner.login) || c.cfg.owner;
      c.cfg.repo = info.name || c.cfg.repo;
      try {
        await c.poll(true);
      } catch (e) {
        if (e.code !== "missing" && e.code !== "conflict") throw e;
        // brand-new empty repository: the first file creates the branch
        await c.write(c.base + "/contents/README.md", "PUT", {
          message: "relay: start", content: b64Text("中转站的数据仓库。\n\n- `notes/` 文字\n- `files/` 文件\n- `big/` 超过 10 MB 的文件，按 10 MB 切开存\n- `thumbs/` 缩略图\n")
        });
        await sleep(400);
        await c.poll(true);
      }
      // the repository's "permissions" describe the person, not the token: only a real write tells
      try { await c.write(c.base + "/git/blobs", "POST", { content: "relay", encoding: "utf-8" }); }
      catch (e) { throw e.code === "forbidden" || e.code === "missing" ? fail("readonly") : e; }
      return c;
    }
  }

  // ================================================================ upload queue
  // Everything to send is written to this device first, so a closed page, a dead battery
  // or a lost connection only pauses it.
  class Uploader {
    constructor(client, hooks) {
      this.c = client;
      this.h = hooks || {};
      this.items = [];
      this.files = new Map();
      this.flight = new Map();
      this.wakers = [];
      this.wakeAt = 0;
      this.pause = null;                    // "network" | "limit"
      this.stopped = null;                  // an error that needs the person (bad token…)
      this.running = null;
      this.committing = false;
      this.batch = new Map();               // everything since the queue was last empty, for one overall bar
      this.since = 0;
      this.sent = 0;                        // bytes out so far, and how fast
      this.rate = 0;
      this.uid = "";
      this.told = 0;                        // when the other devices last heard "I'm uploading"
    }
    changed() { if (this.h.changed) this.h.changed(); }
    poke() { const w = this.wakers; this.wakers = []; w.forEach((f) => f()); }
    tick() { return new Promise((r) => this.wakers.push(r)); }
    static record(o) {
      const id = o.id || newId();
      const note = o.text !== undefined;
      const size = note ? enc.encode(o.text).length : o.file.size;
      return {
        id, stamp: +id.split("-")[0], dev: cleanDevice(o.dev), note, text: note ? o.text : undefined,
        name: note ? "" : cleanName(o.name || o.file.name || "未命名"), size,
        parts: note ? [] : new Array(Math.max(1, Math.ceil(size / PART))).fill(null),
        thumb: note ? null : undefined, state: "wait", tries: 0, error: null
      };
    }
    static async store(q, file) {
      if (file) await db.put("qfiles", file, q.id);
      const plain = {};
      for (const k in q) if (k[0] !== "_") plain[k] = q[k];
      await db.put("queue", plain);
    }
    add(list) {
      if (!this.busy()) this.batch.clear();
      const made = list.map((o) => {
        const q = Uploader.record(o);
        if (!q.note) {
          this.files.set(q.id, o.file);
          if (!q.size) { q.state = "fail"; q.error = "empty"; }
          else if (q.size > MAX_FILE) { q.state = "fail"; q.error = "large"; }
        }
        this.items.push(q);
        if (q.state !== "fail") q._saved = Uploader.store(q, o.file).then(() => { q._stored = true; }, () => {});
        return q;
      });
      this.changed();
      this.kick();
      return made;
    }
    busy(files) { return this.items.some((q) => q.state !== "fail" && !(files && q.note)); }
    // one figure for the whole pile
    sum() {
      const here = new Map(this.items.map((q) => [q.id, q]));
      for (const q of this.items) {
        if (q.state === "fail" || this.batch.has(q.id)) continue;
        if (![...this.batch.values()].some((b) => !b.done)) { this.batch.clear(); this.since = Date.now(); }
        this.batch.set(q.id, { size: q.size, name: q.name, note: q.note, done: false });
      }
      const s = { n: 0, ready: 0, files: 0, size: 0, sent: 0, name: "", saving: true, p: 0, since: this.since };
      let weight = 0, got = 0;
      for (const [id, b] of this.batch) {
        const q = here.get(id);
        if (!b.done && (!q || q.state === "fail")) { this.batch.delete(id); continue; }
        const w = Math.max(b.size, 200000), up = b.done ? 1 : this.progress(q);
        s.n++;
        if (b.done) s.ready++;
        if (!b.note) { s.files++; s.size += b.size; s.sent += b.size * up; }
        if (!b.done && !s.name) s.name = b.name;
        if (!b.done && !b.note && up < 1) s.saving = false;
        weight += w;
        got += w * (b.done ? 1 : b.note ? (q.state === "commit" ? .6 : .2) : up * .95);
      }
      s.p = weight ? got / weight : 0;
      s.left = this.rate && s.size > s.sent ? (s.size - s.sent) / this.rate : 0;      // seconds
      return s;
    }
    meter() {
      const now = Date.now(), m = this._m, dt = m ? now - m.at : 0;
      if (m && dt < 500) return;
      if (m && dt < 20000 && this.sent > m.sent) {
        const v = ((this.sent - m.sent) / dt) * 1000;
        this.rate = this.rate ? this.rate * .7 + v * .3 : v;
      }
      this._m = { at: now, sent: this.sent };
    }

    // ---- a word to the other devices while something big is on its way. Costs one request now and then.
    livePaths(st) {
      return st && this.uid ? st.entries.filter((e) => e.path.startsWith("live/" + this.uid + "~")).map((e) => e.path) : [];
    }
    async announce() {
      if (this._telling || this.pause || this.stopped || !this.uid || !this.rate || !this.busy(true)) return;
      const s = this.sum(), now = Date.now();
      if (s.saving || now - s.since < 1500) return;
      // the others work out the figure in between; sooner again if they must be getting it wrong
      const t = this._last, off = t ? Math.abs(t.sent + (t.rate * (now - t.at)) / 1000 - s.sent) / s.size > .12 : false;
      if (this.told ? now - this.told < (off ? 8000 : 25000) || s.left < 3 : s.left < 5) return;
      this._telling = true;
      try {
        const dev = (this.items.find((q) => !q.note) || {}).dev || "";
        const ok = await this.c.commit("relay: live", () => (this.items.some((q) => q.state !== "fail" && !q.note && !q._committing) ? [{
          path: "live/" + this.uid + "~" + dev,
          content: JSON.stringify({ n: s.files, name: s.name, size: s.size, sent: Math.round(s.sent), rate: Math.round(this.rate), at: now })
        }] : []));
        if (ok) { this.told = Date.now(); this._last = { sent: s.sent, rate: this.rate, at: now }; }
      } catch (e) { /* only a courtesy */ } finally { this._telling = false; }
    }
    async hush() {                          // nothing is coming after all
      if (!this.livePaths(this.c.state).length) return;
      try {
        await this.c.commit("relay: live", (view, st) => (this.busy(true) ? [] : this.livePaths(st).map((path) => ({ path, remove: true }))));
        this.told = 0;
      } catch (e) { /* the others stop believing it after a minute */ }
    }
    save(q) {
      q._saved = (q._saved || Promise.resolve()).then(() => (q._gone ? null : Uploader.store(q))).catch(() => {});
    }
    async forget(q) {
      q._gone = true;
      this.items = this.items.filter((x) => x !== q);
      this.files.delete(q.id);
      const wipe = async () => { await db.del("queue", q.id); await db.del("qfiles", q.id); };
      await (q._saved || Promise.resolve());
      await wipe().catch(() => {});
    }
    cancel(id) {
      const q = this.items.find((x) => x.id === id);
      if (!q || q._committing) return false;
      q._gone = true;
      for (const [k, f] of this.flight) if (k.startsWith(id + ":")) { f.gone = true; if (f.abort) f.abort(); }
      this.forget(q);
      this.changed();
      this.poke();
      return true;
    }
    retry(id) {
      const q = this.items.find((x) => x.id === id);
      if (!q) return;
      q.state = "wait"; q.tries = 0; q.error = null;
      this.save(q);
      this.resume();
    }
    resume() {                              // back online, new token, or the person tapped "retry"
      this.wakeAt = 0;
      this.pause = null;
      this.stopped = null;
      this.changed();
      this.poke();
      this.kick();
    }
    progress(q) {
      if (!q.size || !q.parts.length) return 0;
      let done = 0;
      q.parts.forEach((sha, i) => {
        const f = this.flight.get(q.id + ":" + i);
        if (sha) done += Math.min(PART, q.size - i * PART); else if (f) done += f.loaded || 0;
      });
      return done / q.size;
    }
    // pick up what an earlier visit, another tab or the share sheet left behind
    async load() {
      let stored = [];
      try { stored = await db.all("queue"); } catch (e) { return; }
      const there = new Map(stored.map((q) => [q.id, q]));
      for (const q of this.items.slice()) {
        if (q._stored && !there.has(q.id) && !q._committing) this.items = this.items.filter((x) => x !== q);   // finished elsewhere
      }
      const mine = new Set(this.items.map((q) => q.id));
      for (const q of stored) if (!mine.has(q.id)) { q._stored = true; q.tries = 0; this.items.push(q); }
      this.items.sort((a, b) => a.stamp - b.stamp);
      this.changed();
    }
    kick() {
      if (this.running) { this.poke(); return this.running; }
      this.running = this.run().catch(() => {}).then(() => {
        this.running = null;
        this.changed();
        if (!this.stopped && this.items.some((q) => q.state !== "fail")) setTimeout(() => this.kick(), 1000);
        else if (this.h.idle) this.h.idle();
      });
      return this.running;
    }
    run() {
      return withLock("relay-upload", async () => {
        await this.load();
        if (!this.uid) this.uid = await deviceId();
        const tell = setInterval(() => this.announce(), 1000);
        for (;;) {
          if (this.stopped) break;
          if (!this.items.some((q) => q.state !== "fail") && !this.committing) break;
          const wait = this.wakeAt - Date.now();
          if (wait > 0) {
            this.changed();
            await Promise.race([sleep(Math.min(wait, 60000)), this.tick()]);
            continue;
          }
          if (this.pause) { this.pause = null; this.changed(); }
          this.startThumbs();
          this.startParts();
          this.startCommit();
          await this.tick();
        }
        clearInterval(tell);
        while (this.flight.size || this.committing) await this.tick();
        if (!this.busy(true)) await this.hush();
      });
    }
    async file(q) {
      let f = this.files.get(q.id);
      if (!f) { f = await db.get("qfiles", q.id).catch(() => null); if (f) this.files.set(q.id, f); }
      return f;
    }
    startThumbs() {
      for (const q of this.items) {
        if (q.thumb !== undefined || q._thumbing || q.state === "fail") continue;
        q._thumbing = true;
        (async () => {
          let t = null;
          try {
            const f = await this.file(q);
            if (f && this.h.thumb) t = await Promise.race([this.h.thumb(q, f), sleep(12000).then(() => null)]);
          } catch (e) { t = null; }
          q.thumb = t || null;
          this.save(q);
          this.changed();
          this.poke();
        })();
      }
    }
    startParts() {
      for (const q of this.items) {
        if (q.note || q.state === "fail") continue;
        for (let i = 0; i < q.parts.length; i++) {
          if (this.flight.size >= PARALLEL) return;
          if (q.parts[i] || this.flight.has(q.id + ":" + i)) continue;
          q.state = "up";
          this.part(q, i);
        }
      }
    }
    async part(q, i) {
      const key = q.id + ":" + i, f = { loaded: 0 };
      if (!this.flight.size) this._m = { at: Date.now(), sent: this.sent };
      this.flight.set(key, f);
      this.changed();
      try {
        const file = await this.file(q);
        if (!file) throw fail("read");
        let bytes;
        const slice = file.slice(i * PART, Math.min(q.size, (i + 1) * PART));
        try { bytes = new Uint8Array(await slice.arrayBuffer()); } catch (e) { throw fail("read"); }
        const want = await gitSha(bytes);
        if (f.gone) throw fail("abort");
        const sha = await this.c.postBlob(bytes, (r) => {
          const n = r * bytes.length;
          this.sent += Math.max(0, n - f.loaded);
          f.loaded = n;
          this.meter();
          this.changed();
        }, f);
        if (want && sha !== want) throw fail("server");
        q.parts[i] = sha;
        q.tries = 0;
        if (q.size <= 3 * PART) cache.put(sha, new Blob([bytes]));    // no need to download our own file later
        this.save(q);
      } catch (e) {
        this.trouble(e, [q]);
      } finally {
        this.flight.delete(key);
        this.changed();
        this.poke();
      }
    }
    startCommit() {
      if (this.committing) return;
      const ready = this.items.filter((q) => q.state !== "fail" && q.thumb !== undefined && q.parts.every(Boolean)).slice(0, 40);
      if (!ready.length) return;
      // the first one goes out at once; the rest of a pile travels together, to save requests
      const more = this.items.some((q) => q.state !== "fail" && !ready.includes(q));
      const wait = (this.lastCommit || 0) + 5000 - Date.now();
      if (more && ready.length < 40 && wait > 0) {
        clearTimeout(this._later);
        this._later = setTimeout(() => this.poke(), wait + 20);
        return;
      }
      this.lastCommit = Date.now();
      this.committing = true;
      ready.forEach((q) => { q._committing = true; q.state = "commit"; });
      this.changed();
      const changesOf = (q) => {
        const paths = pathsFor(q);
        const ch = q.note ? [{ path: paths[0], content: q.text }]
          : paths.map((path, i) => ({ path, sha: q.parts[i], size: Math.min(PART, q.size - i * PART) }));
        if (q.thumb) ch.push({ path: "thumbs/" + q.id + ".txt", content: q.thumb });
        return ch;
      };
      (async () => {
        try {
          const kept = new Map(ready.map((q) => [q.id, changesOf(q)]));
          if (this.h.sending) this.h.sending(ready);
          await this.c.commit("relay: add " + ready.length, (view, st) => {
            const out = [];
            for (const [id, ch] of kept) if (!view.byId.has(id)) out.push(...ch.map((c) => Object.assign({}, c)));
            if (!this.items.some((q) => q.state !== "fail" && !q.note && !kept.has(q.id))) {
              for (const path of this.livePaths(st)) { out.push({ path, remove: true }); this.told = 0; }
            }
            return out;
          });
          for (const q of ready) { const b = this.batch.get(q.id); if (b) b.done = true; }
          for (const [id, ch] of kept) this.c.recent.set(id, { at: Date.now(), changes: ch, commit: this.c.state.commit });
          for (const q of ready) if (q.note) cache.put((kept.get(q.id)[0].sha) || (await gitSha(enc.encode(q.text))), new Blob([q.text]));
          for (const q of ready) if (q.thumb) cache.put(await gitSha(enc.encode(q.thumb)), new Blob([q.thumb]));
          await Promise.all(ready.map((q) => this.forget(q)));
          if (this.h.done) this.h.done(ready);
        } catch (e) {
          ready.forEach((q) => { q._committing = false; if (q.state === "commit") q.state = "wait"; });
          this.trouble(e, ready);
        } finally {
          this.committing = false;
          this.changed();
          this.poke();
        }
      })();
    }
    trouble(e, list) {
      const code = (e && e.code) || "server";
      if (code === "abort") return;
      if (code === "auth" || code === "forbidden" || code === "missing") {
        this.stopped = e;
        list.forEach((q) => { q.state = "wait"; });
        if (this.h.stopped) this.h.stopped(e);
        return;
      }
      if (code === "limit") { this.pause = "limit"; this.wakeAt = Math.max(this.wakeAt, e.retryAt || Date.now() + 60000); return; }
      if (code === "network" || code === "server" || code === "conflict") {
        const n = Math.max(...list.map((q) => ++q.tries));
        this.pause = "network";
        this.wakeAt = Math.max(this.wakeAt, Date.now() + Math.min(30000, 1500 * Math.pow(2, Math.min(n, 5) - 1)));
        return;
      }
      list.forEach((q) => {                  // read, large, reject, storage…
        if (code === "reject" && ++q.tries < 3) return;
        q.state = "fail";
        q.error = code;
        this.save(q);
      });
    }
  }

  // a name for this device that stays the same when its label changes
  async function deviceId() {
    let u = await db.get("kv", "uid").catch(() => null);
    if (!u) { u = Math.random().toString(36).slice(2, 9).padEnd(7, "0"); await db.put("kv", u, "uid").catch(() => {}); }
    return u;
  }

  // ================================================================ set up from what is stored on this device
  async function open() {
    const cfg = await db.get("kv", "cfg").catch(() => null);
    if (!cfg || !cfg.token) return null;
    const c = new Client(cfg);
    await c.restore();
    return c;
  }

  root.Relay = {
    PART, MAX_FILE, SETTINGS, SQUASH, WIPE, KINDS, db, cache, withLock, sleep, fail, gitSha, b64Blob, newId,
    extOf, kindOf, mimeOf, cleanName, cleanDevice, pathsFor, parse, Client, Uploader, deviceId, open
  };
})(self);
