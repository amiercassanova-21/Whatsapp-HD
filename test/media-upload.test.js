// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2027 amiercassanova-21

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createMediaUploader, postFile } from "../src/media-upload.js";

async function setup(t, handler, bytes = 3 * 1024 * 1024) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "whatsapp-hd-upload-"));
  const file = path.join(dir, "media.enc"), data = randomBytes(bytes);
  await writeFile(file, data);
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); server.close(); await rm(dir, { recursive: true, force: true }); });
  return { file, data, url: `http://127.0.0.1:${server.address().port}/mms/video/x` };
}
const sha = (data) => createHash("sha256").update(data).digest("hex");

test("every byte arrives unchanged and progress ends at the file size", async (t) => {
  let received, length;
  const h = await setup(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks); length = req.headers["content-length"];
    res.end(JSON.stringify({ url: "https://u", direct_path: "/p" }));
  });
  let last = 0;
  const result = await postFile(h.url, h.file, { onProgress: (sent) => { last = sent; } });
  assert.equal(result.direct_path, "/p"); assert.equal(sha(received), sha(h.data));
  assert.equal(Number(length), h.data.length); assert.equal(last, h.data.length);
});

test("a stalled transfer fails quickly instead of hanging", async (t) => {
  const h = await setup(t, (req) => { req.pause(); }, 40 * 1024 * 1024);
  await assert.rejects(postFile(h.url, h.file, { stallMs: 300 }), /no data moved/);
});

test("a slow but moving transfer is not treated as stalled", async (t) => {
  const h = await setup(t, async (req, res) => {
    for await (const _ of req) await new Promise((resolve) => setTimeout(resolve, 5));
    res.end(JSON.stringify({ url: "u", direct_path: "/p" }));
  }, 16 * 1024 * 1024);
  const started = Date.now();
  await postFile(h.url, h.file, { stallMs: 600 });
  assert.ok(Date.now() - started > 600);
});

test("a server error is reported with its HTTP status", async (t) => {
  const h = await setup(t, (req, res) => { req.resume(); req.on("end", () => { res.statusCode = 507; res.end("no"); }); });
  await assert.rejects(postFile(h.url, h.file), /HTTP 507/);
});

const report = { info() {}, warn() {} };
const common = { report, pathFor: () => "/mms/video", encodeToken: (value) => value, origin: "o", retryDelayMs: 1 };

test("a retry uses the live connection, fresh credentials and the next host", async () => {
  const urls = [], forced = []; let sockets = 0;
  const upload = createMediaUploader({ ...common,
    waitForSocket: async () => { sockets++; return { refreshMediaConn: async (force) => { forced.push(force); return { auth: "a" + sockets, hosts: [{ hostname: "h1" }, { hostname: "h2" }] }; } }; },
    post: async (url) => { urls.push(url); if (urls.length === 1) throw new Error("reset"); return { url: "u", direct_path: "/p" }; } });
  assert.equal((await upload("f", { mediaType: "video", fileEncSha256B64: "tok" })).directPath, "/p");
  assert.deepEqual(forced, [false, true]);
  assert.deepEqual(urls, ["https://h1/mms/video/tok?auth=a1&token=tok", "https://h2/mms/video/tok?auth=a2&token=tok"]);
});

test("a logged-out session stops retrying", async () => {
  let calls = 0;
  const upload = createMediaUploader({ ...common, waitForSocket: async () => { calls++; throw Object.assign(new Error("logged out"), { fatal: true }); } });
  await assert.rejects(upload("f", { mediaType: "video", fileEncSha256B64: "t" }), /logged out/);
  assert.equal(calls, 1);
});
