// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026-2027 amiercassanova-21
// Part of a modified version of Whatsapp-HD by XurXuo (DamnSit), added
// 2027-01-01: media upload with progress, stall detection and retries that
// does not depend on one WhatsApp connection staying open.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";

export const UPLOAD_ATTEMPTS = 5;
// Baileys waits 180 s on a silent connection before trying again.
export const STALL_TIMEOUT_MS = 45000;
// After the last byte, system buffers still drain and the server verifies the file.
export const RESPONSE_TIMEOUT_MS = 180000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function postFile(url, filePath, { headers = {}, stallMs = STALL_TIMEOUT_MS, responseMs = RESPONSE_TIMEOUT_MS, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    void (async () => {
      const { size } = await stat(filePath);
      const target = new URL(url);
      const request = (target.protocol === "http:" ? http : https).request(target, { method: "POST", agent: false, headers: { ...headers, "Content-Length": size } });
      const file = createReadStream(filePath);
      let sent = 0, timer, settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        file.destroy();
        if (error) { request.destroy(); reject(error); } else resolve(value);
      };
      const watch = (ms, message) => { clearTimeout(timer); timer = setTimeout(() => finish(new Error(message)), ms); };
      watch(stallMs, `no data moved for ${Math.round(stallMs / 1000)}s`);
      request.on("error", finish);
      file.on("error", finish);
      request.on("response", (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { body += chunk; });
        response.on("error", finish);
        response.on("end", () => {
          let result;
          try { result = JSON.parse(body); } catch { /* reported below */ }
          if (result?.url || result?.direct_path) finish(null, result);
          else finish(new Error(`media server answered HTTP ${response.statusCode}`));
        });
      });
      // pipe() reads the next chunk only once the connection accepted the last one.
      file.on("data", (chunk) => {
        sent += chunk.length;
        if (sent < size) watch(stallMs, `no data moved for ${Math.round(stallMs / 1000)}s`);
        else watch(responseMs, "the media server did not answer");
        onProgress(sent, size);
      });
      file.pipe(request);
    })().catch(reject);
  });
}

function progressReporter(report, now = Date.now) {
  const started = now();
  let next = 10;
  return (sent, size) => {
    const percent = Math.floor((sent / size) * 100);
    if (percent < next) return;
    next = (Math.floor(percent / 10) + 1) * 10;
    const seconds = Math.max((now() - started) / 1000, 0.001);
    report.info(`Upload ${percent}% · ${(sent / 1048576).toFixed(1)}/${(size / 1048576).toFixed(1)} MB · ${(sent / 1048576 / seconds).toFixed(2)} MB/s`);
  };
}

// Returns the `upload` function Baileys calls with the encrypted file.
export function createMediaUploader({ waitForSocket, report, pathFor, encodeToken, origin,
  attempts = UPLOAD_ATTEMPTS, retryDelayMs = 2000, post = postFile }) {
  return async (filePath, { mediaType, fileEncSha256B64 }) => {
    const token = encodeToken(fileEncSha256B64);
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        // Only this short query needs the WhatsApp connection; the transfer does not.
        const socket = await waitForSocket();
        const { hosts, auth } = await socket.refreshMediaConn(attempt > 1);
        if (!hosts?.length) throw new Error("WhatsApp returned no media server");
        const { hostname } = hosts[(attempt - 1) % hosts.length];
        const url = `https://${hostname}${pathFor(mediaType)}/${token}?auth=${encodeURIComponent(auth)}&token=${token}`;
        const result = await post(url, filePath, {
          headers: { "Content-Type": "application/octet-stream", Origin: origin },
          onProgress: progressReporter(report)
        });
        return { mediaUrl: result.url, directPath: result.direct_path, meta_hmac: result.meta_hmac, fbid: result.fbid, ts: result.ts };
      } catch (error) {
        if (error?.fatal) throw error;
        lastError = error;
        if (attempt < attempts) {
          report.warn(`Media upload attempt ${attempt}/${attempts} failed: ${error.message}. Retrying…`);
          await delay(retryDelayMs);
        }
      }
    }
    throw new Error(`Media upload failed after ${attempts} attempts: ${lastError?.message}`);
  };
}
