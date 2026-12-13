// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 amiercassanova-21
// Part of a modified version of Whatsapp-HD by XurXuo (DamnSit), added
// 2026-12-13: connect with the current WhatsApp Web version. The version
// bundled in Baileys goes stale and WhatsApp then refuses the connection
// with <failure reason="405"/> ("Connection Failure").

import { fetchLatestWaWebVersion } from "@whiskeysockets/baileys";

// WA_WEB_VERSION="2,3000,1234567890" forces a version without fetching.
export function parseVersion(value) {
  if (typeof value !== "string") return undefined;
  const parts = value.split(/[.,\s]+/).filter(Boolean).map(Number);
  return parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0) ? parts : undefined;
}

// Returns a version array for makeWASocket, or undefined to keep the Baileys default.
export async function resolveWaVersion({ env = process.env, fetchLatest = fetchLatestWaWebVersion, report } = {}) {
  const forced = parseVersion(env.WA_WEB_VERSION);
  if (forced) { report?.info(`WhatsApp Web version: ${forced.join(".")} (WA_WEB_VERSION)`); return forced; }
  try {
    const result = await fetchLatest();
    if (result?.isLatest && parseVersion(result.version?.join?.(","))) {
      report?.info(`WhatsApp Web version: ${result.version.join(".")}`);
      return result.version;
    }
  } catch { /* fall through */ }
  report?.warn("Could not fetch the current WhatsApp Web version; using the version bundled in Baileys.");
  return undefined;
}
