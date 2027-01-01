// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)
// Modified 2026-11-11 by amiercassanova-21: an upload now waits for the
// WhatsApp server ack and fails when it is missing or reports an error.
// Modified 2027-01-01 by amiercassanova-21: a dropped connection no longer
// discards the upload; the Status is sent over the restored connection.

import { DEFAULT_ORIGIN, MEDIA_PATH_MAP, encodeBase64EncodedStringForUpload, generateMessageIDV2,
  generateWAMessage, jidNormalizedUser } from "@whiskeysockets/baileys";
import pino from "pino";
import { formatBytes, inspectMedia, prepareStatusPayload } from "./status-media.js";
import { log } from "./logger.js";
import { ackTimeoutFromEnv, watchServerAcks } from "./server-ack.js";
import { createMediaUploader } from "./media-upload.js";

const STATUS_JID = "status@broadcast";
const SEND_ATTEMPTS = 5;

function buildStatusMessage({ socket, content, waitForSocket }) {
  return generateWAMessage(STATUS_JID, content, {
    logger: pino({ level: "silent" }),
    userJid: socket.user.id,
    messageId: generateMessageIDV2(socket.user.id),
    upload: createMediaUploader({ waitForSocket, report: log, origin: DEFAULT_ORIGIN,
      pathFor: (type) => MEDIA_PATH_MAP[type], encodeToken: encodeBase64EncodedStringForUpload })
  });
}

// Resolves when this connection closes, so a wait for its ack can end early.
function watchClose(socket) {
  let handler;
  const closed = new Promise((resolve) => {
    handler = ({ connection }) => { if (connection === "close") resolve("closed"); };
    socket.ev.on("connection.update", handler);
  });
  return { closed, stop: () => socket.ev.off("connection.update", handler) };
}

const isConnectionError = (error) => [408, 428, 503].includes(error?.output?.statusCode);

function checkAck(ack, ackTimeoutMs) {
  if (!ack) {
    throw new Error(`No WhatsApp server confirmation within ${Math.round(ackTimeoutMs / 1000)}s. The Status may not be published; check My Status before retrying.`);
  }
  if (ack.error) throw new Error(`WhatsApp server rejected the Status (error ${ack.error}).`);
  log.success(`WhatsApp server confirmed the Status${ack.count ? ` (count ${ack.count})` : ""}.`);
}

// The media is already on WhatsApp's servers here: only the small message is
// sent again after a drop, always with the same ID so it stays one Status.
async function sendStatus(message, { waitForSocket, statusJidList, ackTimeoutMs, retryDelayMs }) {
  const messageId = message.key.id;
  for (let attempt = 1; ; attempt++) {
    const socket = await waitForSocket();
    const acks = watchServerAcks(socket), connection = watchClose(socket);
    let outcome;
    try {
      const sending = socket.relayMessage(STATUS_JID, message.message, { messageId, statusJidList })
        .then(() => {
          log.info(`Waiting for WhatsApp server confirmation (up to ${Math.round(ackTimeoutMs / 1000)}s)…`);
          return acks.wait(messageId, ackTimeoutMs);
        });
      sending.catch(() => {}); // the connection may close first
      outcome = await Promise.race([sending, connection.closed]);
    } catch (error) {
      if (!isConnectionError(error)) throw error;
      outcome = "closed";
    } finally {
      connection.stop();
      acks.close();
    }
    if (outcome !== "closed") { checkAck(outcome, ackTimeoutMs); return; }
    if (attempt >= SEND_ATTEMPTS) throw new Error("The connection kept dropping while sending the Status. Check My Status before retrying.");
    log.warn("Connection dropped while sending. The file is already uploaded; sending the Status again after reconnecting…");
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
}

export async function publishStatus(socket, {
  uploadPath,
  caption,
  statusRecipients,
  ackTimeoutMs = ackTimeoutFromEnv(),
  waitForSocket,
  buildMessage = buildStatusMessage,
  retryDelayMs = 1000
}) {
  const media = await inspectMedia(uploadPath);
  const senderJid = jidNormalizedUser(socket.user?.id);

  if (!senderJid) {
    throw new Error("Invalid sender account JID; upload cancelled.");
  }

  const normalizedRecipients = statusRecipients
    .map((jid) => jidNormalizedUser(jid))
    .filter(Boolean);

  const fanoutRecipients = [...new Set([senderJid, ...normalizedRecipients])];
  const { content, dimensions } = await prepareStatusPayload(media, caption);

  log.info(`File       : ${media.filename}`);
  log.info(`Size       : ${formatBytes(media.size)}`);
  if (dimensions) log.info(`Resolution : ${dimensions}`);
  log.info(`Audience   : ${normalizedRecipients.length} recipients + sender account`);
  log.info("Quality    : original source file preserved; no CLI re-encoding");
  log.info("Uploading Status…");

  if (waitForSocket) {
    const message = await buildMessage({ socket, content, waitForSocket });
    log.success("File uploaded to WhatsApp. Sending the Status…");
    log.info(`Message ID : ${message.key.id}`);
    await sendStatus(message, { waitForSocket, statusJidList: fanoutRecipients, ackTimeoutMs, retryDelayMs });
    log.info("Check My Status and recipient visibility to confirm publication.");
    return message;
  }

  const acks = watchServerAcks(socket);
  try {
    const result = await socket.sendMessage(STATUS_JID, content, {
      broadcast: true,
      statusJidList: fanoutRecipients,
      mediaUploadTimeoutMs: 180000
    });

    const messageId = result?.key?.id;
    if (messageId) {
      log.success("Upload request accepted by Baileys.");
      log.info(`Message ID : ${messageId}`);
    } else {
      log.warn("Baileys did not return a Message ID.");
    }

    if (messageId && acks) {
      log.info(`Waiting for WhatsApp server confirmation (up to ${Math.round(ackTimeoutMs / 1000)}s)…`);
      const ack = await acks.wait(messageId, ackTimeoutMs);
      checkAck(ack, ackTimeoutMs);
    } else if (messageId) {
      log.warn("Server confirmation is unavailable for this connection.");
    }
    log.info("Check My Status and recipient visibility to confirm publication.");
    return result;
  } finally {
    acks?.close();
  }
}
