// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 amiercassanova-21

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { publishStatus } from "../src/status-publisher.js";
import { SERVER_ACK_EVENT } from "../src/server-ack.js";
import { imageFile, temporary } from "./helpers.js";

function fakeSocket({ ackAttrs, ackDuringSend = false, withWs = true } = {}) {
  const ws = new EventEmitter();
  const socket = { user: { id: "62811111111:12@s.whatsapp.net" }, sendMessage: async () => {
    const frame = ackAttrs && { tag: "ack", attrs: { class: "message", id: "MSG1", from: "status@broadcast", ...ackAttrs } };
    if (frame && ackDuringSend) ws.emit(SERVER_ACK_EVENT, frame);
    else if (frame) setTimeout(() => ws.emit(SERVER_ACK_EVENT, frame), 10);
    return { key: { id: "MSG1" } };
  } };
  if (withWs) socket.ws = ws;
  return { socket, ws };
}
const upload = async (t, socket, ackTimeoutMs = 2000) => publishStatus(socket, { uploadPath: await imageFile(await temporary(t)), caption: "", statusRecipients: ["62822222222@s.whatsapp.net"], ackTimeoutMs });

test("upload succeeds after the server ack arrives", async (t) => {
  const { socket, ws } = fakeSocket({ ackAttrs: { count: "2" } });
  assert.equal((await upload(t, socket)).key.id, "MSG1");
  assert.equal(ws.listenerCount(SERVER_ACK_EVENT), 0);
});

test("an ack that arrives while sendMessage is still running is not missed", async (t) => {
  const { socket } = fakeSocket({ ackAttrs: {}, ackDuringSend: true });
  assert.equal((await upload(t, socket)).key.id, "MSG1");
});

test("upload fails when the server ack reports an error", async (t) => {
  const { socket, ws } = fakeSocket({ ackAttrs: { error: "479" } });
  await assert.rejects(upload(t, socket), /rejected the Status \(error 479\)/);
  assert.equal(ws.listenerCount(SERVER_ACK_EVENT), 0);
});

test("upload fails when no server ack arrives in time", async (t) => {
  const { socket, ws } = fakeSocket();
  await assert.rejects(upload(t, socket, 50), /No WhatsApp server confirmation/);
  assert.equal(ws.listenerCount(SERVER_ACK_EVENT), 0);
});

test("sockets without a WebSocket client keep the previous behavior", async (t) => {
  const { socket } = fakeSocket({ withWs: false });
  assert.equal((await upload(t, socket)).key.id, "MSG1");
});

// Connection drops: the message follows the client to its next connection.
function liveSocket(relay) {
  const socket = { user: { id: "62811111111:12@s.whatsapp.net" }, ws: new EventEmitter(), ev: new EventEmitter(), relayed: [] };
  socket.relayMessage = async (jid, message, options) => { socket.relayed.push({ jid, message, ...options }); return relay(socket, options.messageId); };
  return socket;
}
const ack = (socket, id, attrs = {}) => { setTimeout(() => socket.ws.emit(SERVER_ACK_EVENT, { attrs: { id, class: "message", ...attrs } }), 5); };
const closedError = () => Object.assign(new Error("Connection Closed"), { output: { statusCode: 428 } });
async function resilient(t, sockets, { builds = { count: 0 }, ackTimeoutMs = 2000 } = {}) {
  let index = 0;
  return publishStatus(sockets[0], { uploadPath: await imageFile(await temporary(t)), caption: "", statusRecipients: ["62822222222@s.whatsapp.net"],
    ackTimeoutMs, retryDelayMs: 1, waitForSocket: async () => sockets[Math.min(index++, sockets.length - 1)],
    buildMessage: async () => { builds.count++; return { key: { id: "SAME" }, message: { imageMessage: {} } }; } });
}

test("a connection that died during the upload does not discard the uploaded file", async (t) => {
  const dead = liveSocket(async () => { throw closedError(); }), next = liveSocket(async (socket, id) => ack(socket, id));
  const builds = { count: 0 };
  assert.equal((await resilient(t, [dead, next], { builds })).key.id, "SAME");
  assert.equal(builds.count, 1); assert.equal(next.relayed[0].messageId, "SAME");
  assert.deepEqual(next.relayed[0].statusJidList, ["62811111111@s.whatsapp.net", "62822222222@s.whatsapp.net"]);
});

test("a drop while waiting for the ack sends the same message ID again", async (t) => {
  const first = liveSocket(async (socket) => { setTimeout(() => socket.ev.emit("connection.update", { connection: "close" }), 5); });
  const next = liveSocket(async (socket, id) => ack(socket, id));
  await resilient(t, [first, next]);
  assert.equal(first.relayed[0].messageId, next.relayed[0].messageId);
  assert.equal(first.ws.listenerCount(SERVER_ACK_EVENT), 0); assert.equal(first.ev.listenerCount("connection.update"), 0);
});

test("a rejected Status or an unrelated error is not sent again", async (t) => {
  const rejected = liveSocket(async (socket, id) => ack(socket, id, { error: "479" }));
  await assert.rejects(resilient(t, [rejected]), /error 479/); assert.equal(rejected.relayed.length, 1);
  const broken = liveSocket(async () => { throw new Error("bad payload"); });
  await assert.rejects(resilient(t, [broken]), /bad payload/); assert.equal(broken.relayed.length, 1);
});

test("a missing ack on an open connection still fails", async (t) => {
  await assert.rejects(resilient(t, [liveSocket(async () => {})], { ackTimeoutMs: 30 }), /No WhatsApp server confirmation/);
});

test("the default builder produces a real Status message from an uploaded file", async (t) => {
  const socket = liveSocket(async (current, id) => ack(current, id));
  socket.refreshMediaConn = async () => { throw Object.assign(new Error("reached the uploader"), { fatal: true }); };
  await assert.rejects(publishStatus(socket, { uploadPath: await imageFile(await temporary(t)), caption: "", statusRecipients: ["62822222222@s.whatsapp.net"], waitForSocket: async () => socket }), /reached the uploader/);
});
