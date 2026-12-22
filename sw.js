/* 中转站 service worker: instant start, offline, receiving shares, finishing uploads, playing big videos in pieces */
"use strict";
const VERSION = "2.2.1";
importScripts("core.js");

const SHELL_CACHE = "relay-shell-" + VERSION, LIB_CACHE = "relay-lib-1", FONT_CACHE = "relay-fonts-1", FIT_CACHE = "relay-fit-1";
const SHELL = ["./", "app.css", "core.js", "app.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-mask.png", "apple-touch-icon.png"];
const LIBS = ["lib/pdf.js", "lib/pdf.worker.js", "lib/cmaps.bin", "lib/jszip.js", "lib/qrcode.js", "lib/jsqr.js"];
const HOME = new URL("./", self.registration.scope);
const here = (p) => new URL(p, HOME).href;

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL.map(async (p) => {
      const res = await fetch(here(p), { cache: "reload" });
      if (!res.ok) throw new Error(p);
      await c.put(here(p), res);
    }));
    if (!self.registration.active) await self.skipWaiting();
  })());
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith("relay-") && ![SHELL_CACHE, LIB_CACHE, FONT_CACHE, FIT_CACHE].includes(k)) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});
self.addEventListener("message", (e) => {
  const m = e.data || {};
  if (m.type === "update") self.skipWaiting();
  if (m.type === "warm") {                  // fetch the heavier tools while nothing else is going on
    e.waitUntil((async () => {
      const c = await caches.open(LIB_CACHE);
      for (const p of LIBS) {
        if (await c.match(here(p))) continue;
        try { const r = await fetch(here(p)); if (r.ok) await c.put(here(p), r); } catch (err) { return; }
      }
    })());
  }
});

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (url.origin === HOME.origin && url.pathname.startsWith(HOME.pathname)) {
    const rel = url.pathname.slice(HOME.pathname.length);
    if (req.method === "POST" && rel === "share") { e.respondWith(receiveShare(e, req)); return; }
    if (req.method !== "GET") return;
    if (/^pic\/[^/]+\/fit\//.test(rel)) {      // a lighter copy of a heavy picture, made by the page
      e.respondWith(caches.open(FIT_CACHE).then((c) => c.match(req.url)).then((hit) => hit || new Response("", { status: 404 })));
      return;
    }
    if (rel.startsWith("pic/")) { e.respondWith(picture(rel.split("/")[1])); return; }
    if (rel.startsWith("stream/")) { e.respondWith(stream(req, rel.split("/")[1])); return; }
    if (req.mode === "navigate") { e.respondWith(fromCache(SHELL_CACHE, here("./"), req)); return; }
    if (LIBS.includes(rel)) { e.respondWith(keep(LIB_CACHE, req)); return; }
    if (SHELL.includes(rel)) { e.respondWith(fromCache(SHELL_CACHE, here(rel), req)); return; }
    return;
  }
  if (req.method === "GET" && (url.hostname === "fonts.gstatic.com" || url.hostname === "fonts.googleapis.com")) {
    e.respondWith(keep(FONT_CACHE, req));
  }
});
async function fromCache(name, key, req) {
  const hit = await (await caches.open(name)).match(key);
  return hit || fetch(req);
}
async function keep(name, req) {
  const c = await caches.open(name);
  const hit = await c.match(req.url);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) c.put(req.url, res.clone()).catch(() => {});
  return res;
}

// ---- "Share" in another app -> this one. Kept on the device first, then the page (or a background sync) sends it.
async function receiveShare(event, req) {
  let n = 0;
  try {
    const form = await req.formData();
    const dev = (await Relay.db.get("kv", "device")) || "";
    const files = form.getAll("files").filter((f) => f && f.size !== undefined && f.size > 0 && f.name !== undefined);
    const words = [form.get("title"), form.get("text"), form.get("url")]
      .map((x) => String(x || "").trim()).filter(Boolean);
    const text = words.filter((w, i) => !words.some((o, j) => j !== i && o.includes(w) && (o !== w || j < i))).join("\n");
    for (const f of files) {
      await Relay.Uploader.store(Relay.Uploader.record({ file: f, name: f.name, dev }), f);
      n++;
    }
    if (text && !(files.length && text.length < 80 && files.some((f) => f.name.startsWith(text)))) {
      await Relay.Uploader.store(Relay.Uploader.record({ text, dev }), null);
      n++;
    }
    if (self.registration.sync) self.registration.sync.register("relay-upload").catch(() => {});
  } catch (err) { n = -1; }
  return Response.redirect(here("./?shared=" + n), 303);
}

// ---- finish uploads when the page is gone (browsers with Background Sync)
self.addEventListener("sync", (e) => {
  if (e.tag === "relay-upload") e.waitUntil(finishUploads());
});
async function finishUploads() {
  const c = await Relay.open();
  if (!c) return;
  const pages = await self.clients.matchAll({ type: "window" });
  if (pages.some((p) => p.visibilityState === "visible")) return;    // the page does it itself
  const free = await Relay.withLock("relay-upload", (l) => !!l, { ifAvailable: true });
  if (!free) throw new Error("busy");                                // a page in the background is still at it
  const up = new Relay.Uploader(c, { thumb: smallThumb });
  await up.load();
  if (!up.items.length) return;
  await up.kick();
  if (up.items.some((q) => q.state !== "fail") && !up.stopped) throw new Error("retry");   // ask the browser to come back
}
async function smallThumb(q, file) {
  if (Relay.kindOf(q.name) !== "image" || typeof OffscreenCanvas === "undefined" || file.size > 40e6) return null;
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 320 / Math.min(bmp.width, bmp.height));
  const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return Relay.b64Blob(await c.convertToBlob({ type: "image/jpeg", quality: 0.72 }));
}

// ---- big videos: answer the player's "give me bytes 40–50 MB" with just the piece that holds them
let streamClient = null;
async function find(id) {
  if (!streamClient) streamClient = await Relay.open();
  if (!streamClient) return null;
  const look = () => Relay.parse((streamClient.state || { entries: [] }).entries).byId.get(id);
  return look() || (await streamClient.restore(), look()) || null;
}
// a picture under its own name, so that dragging it out of the page gives the original file, properly named
async function picture(id) {
  try {
    const it = await find(id);
    if (!it) return new Response("", { status: 404 });
    return new Response(await streamClient.getFile(it), {
      headers: {
        "Content-Type": Relay.mimeOf(it.name), "Cache-Control": "private, max-age=31536000, immutable",
        "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent(it.name).replace(/['()*!]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
      }
    });
  } catch (err) {
    streamClient = null;
    return new Response("", { status: 502 });
  }
}
async function stream(req, id) {
  try {
    const it = await find(id);
    if (!it) return new Response("", { status: 404 });
    const total = it.parts.reduce((a, p) => a + p.size, 0);
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") || "");
    let start = 0, end = total - 1;
    if (m && m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); }
    else if (m && m[2]) start = Math.max(0, total - +m[2]);
    if (start >= total) return new Response("", { status: 416, headers: { "Content-Range": "bytes */" + total } });
    let i = 0, from = 0;
    while (start >= from + it.parts[i].size) { from += it.parts[i].size; i++; }
    const piece = await streamClient.getPart(it.parts[i].sha, it.parts[i].size);
    end = Math.min(end, from + it.parts[i].size - 1);
    if (it.parts[i + 1]) streamClient.getPart(it.parts[i + 1].sha, it.parts[i + 1].size).catch(() => {});   // have the next one ready
    const body = piece.slice(start - from, end - from + 1);
    return new Response(body, {
      status: 206,
      headers: {
        "Content-Type": Relay.mimeOf(it.name), "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1),
        "Content-Range": "bytes " + start + "-" + end + "/" + total, "Cache-Control": "no-store"
      }
    });
  } catch (err) {
    streamClient = null;
    return new Response("", { status: 502 });
  }
}

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (pages.length) { await pages[0].focus(); return; }
    await self.clients.openWindow(HOME.href);
  })());
});
