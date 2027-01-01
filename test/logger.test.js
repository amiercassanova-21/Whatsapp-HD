// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2027 amiercassanova-21

import test from "node:test";
import assert from "node:assert/strict";
import { installSensitiveConsoleFilter, setLogSink } from "../src/logger.js";

test("unreadable incoming messages are reported once and other errors stay visible", (t) => {
  const levels = ["log", "info", "warn", "error", "debug"], originals = levels.map((level) => console[level]);
  const printed = [], logged = [];
  for (const level of levels) console[level] = (...values) => { printed.push(values.join(" ")); };
  setLogSink(({ message }) => logged.push(message));
  t.after(() => { levels.forEach((level, index) => { console[level] = originals[index]; }); setLogSink(undefined); });
  installSensitiveConsoleFilter();
  const bad = new Error("Bad MAC");
  for (let message = 0; message < 2; message++) {
    console.error("Failed to decrypt message with any known session...");
    for (let session = 0; session < 20; session++) console.error("Session error:" + bad, bad.stack);
  }
  console.error("Connection Closed"); console.error(bad);
  assert.equal(logged.length, 1); assert.match(logged[0], /does not affect Status uploads/);
  assert.deepEqual(printed, ["Connection Closed", "Error: Bad MAC"]);
});
