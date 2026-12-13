// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 amiercassanova-21

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { parseVersion, resolveWaVersion } from "../src/wa-version.js";
import { createWhatsAppClient } from "../src/whatsapp-client.js";
import { initializeStorage } from "../src/storage/paths.js";
import { temporary } from "./helpers.js";

const quiet = () => { const lines = []; const r = { lines }; for (const level of ["info", "warn", "error", "success"]) r[level] = (m) => lines.push([level, m]); return r; };

test("parses WA_WEB_VERSION values", () => {
  assert.deepEqual(parseVersion("2,3000,1029384756"), [2, 3000, 1029384756]);
  assert.deepEqual(parseVersion("2.3000.5"), [2, 3000, 5]);
  for (const bad of [undefined, "", "2,3000", "a,b,c", "2,3000,-1", "1,2,3,4"]) assert.equal(parseVersion(bad), undefined);
});

test("uses the fetched WhatsApp Web version", async () => {
  const report = quiet();
  const version = await resolveWaVersion({ env: {}, report, fetchLatest: async () => ({ version: [2, 3000, 1234], isLatest: true }) });
  assert.deepEqual(version, [2, 3000, 1234]);
  assert.match(report.lines[0][1], /2\.3000\.1234/);
});

test("WA_WEB_VERSION overrides fetching", async () => {
  let fetched = false;
  const version = await resolveWaVersion({ env: { WA_WEB_VERSION: "2,3000,99" }, fetchLatest: async () => { fetched = true; } });
  assert.deepEqual(version, [2, 3000, 99]); assert.equal(fetched, false);
});

test("falls back to the Baileys default when fetching fails", async () => {
  for (const fetchLatest of [async () => ({ version: [2, 3000, 1], isLatest: false }), async () => { throw new Error("offline"); }, async () => ({})]) {
    const report = quiet();
    assert.equal(await resolveWaVersion({ env: {}, report, fetchLatest }), undefined);
    assert.equal(report.lines[0][0], "warn");
  }
});

test("the socket is created with the resolved version, fetched once per client", async (t) => {
  const paths = await initializeStorage({ env: { WA_DATA_DIR: await temporary(t) }, legacyDirs: [] });
  const configs = []; let lookups = 0;
  const client = await createWhatsAppClient({ paths, report: quiet(), dependencies: {
    connectTimeout: 1000, reconnectDelay: 10,
    resolveVersion: async () => { lookups++; return [2, 3000, 4321]; },
    useMultiFileAuthState: async () => ({ state: { creds: { registered: true }, keys: { set: async () => {} } }, saveCreds: async () => {} }),
    makeWASocket: (config) => { configs.push(config); const ev = new EventEmitter(); queueMicrotask(() => ev.emit("connection.update", { connection: configs.length === 1 ? "close" : "open", lastDisconnect: { error: new Error("drop") } })); return { ev, end: () => {} }; }
  } });
  t.after(() => client.stop());
  await client.connect();
  assert.equal(configs.length, 2);
  for (const config of configs) assert.deepEqual(config.version, [2, 3000, 4321]);
  assert.equal(lookups, 1);
});
