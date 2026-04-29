/* global ExtensionCommon, ChromeUtils, Services, Cc, Ci */
"use strict";

/**
 * Work Buddy Bridge — Thunderbird Experiment API.
 *
 * Architecture:
 *   work-buddy agents
 *      └─ MCP gateway (Python)
 *          └─ HTTP (Authorization: Bearer …) on 127.0.0.1:<dynamic_port>
 *              └─ This Experiment API
 *                  └─ Thunderbird Mail API (MailServices, MimeMessage, MailUtils)
 *
 * Trust surface:
 *   - localhost-only HTTP server (httpd.sys.mjs).
 *   - Per-startup random bearer token written to
 *     <TmpD>/thunderbird-work-buddy/connection.json with mode 0600.
 *   - Constant-time token comparison.
 *   - Default-deny account access: empty allow-list = no accounts exposed.
 *   - Read-only v1 — no compose, no mutations, no delete, no filters,
 *     no contacts, no calendar.
 *
 * Adapted from `TKasperczyk/thunderbird-mcp` (MIT) — auth/connection-file
 * pattern, Mail API helpers, and Experiment API plumbing. The HTTP surface
 * (REST routes, narrow contract, default-deny) is novel to this fork.
 */

const resProto = Cc[
  "@mozilla.org/network/protocol;1?name=resource"
].getService(Ci.nsISubstitutingProtocolHandler);

const WB_BRIDGE_DEFAULT_PORT = 27127;
const WB_BRIDGE_MAX_PORT_ATTEMPTS = 10;
const WB_BRIDGE_PROTOCOL_VERSION = "0.1.0";
const WB_BRIDGE_PLUGIN_NAME = "thunderbird-work-buddy";
const MAX_REQUEST_BODY = 1 * 1024 * 1024;       // 1 MB; we never receive large bodies
const DEFAULT_MAX_RESULTS = 50;
const MAX_RESULTS_CAP = 200;
const SEARCH_COLLECTION_CAP = 5000;
const PREF_ALLOWED_ACCOUNTS = "extensions.thunderbird-work-buddy.allowedAccounts";

const INTERNAL_KEYWORDS = new Set([
  "junk", "notjunk", "$forwarded", "$replied",
  "\\seen", "\\answered", "\\flagged", "\\deleted", "\\draft", "\\recent",
  "seen", "answered", "flagged", "deleted", "draft", "recent",
]);

var wbBridge = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    const extensionRoot = context.extension.rootURI;
    const resourceName = "thunderbird-work-buddy";

    resProto.setSubstitutionWithFlags(
      resourceName,
      extensionRoot,
      resProto.ALLOW_CONTENT_ACCESS
    );

    return {
      wbBridge: {

        // -----------------------------------------------------------------
        // Lifecycle
        // -----------------------------------------------------------------

        start: async function () {
          // Idempotent: if we've already started, just return current state.
          if (globalThis.__wbBridgeStartPromise) {
            return globalThis.__wbBridgeStartPromise;
          }

          const startPromise = (async () => {
            try {
              const { HttpServer } = ChromeUtils.importESModule(
                "resource://thunderbird-work-buddy/httpd.sys.mjs?" + Date.now()
              );
              const { NetUtil } = ChromeUtils.importESModule(
                "resource://gre/modules/NetUtil.sys.mjs"
              );
              const { MailServices } = ChromeUtils.importESModule(
                "resource:///modules/MailServices.sys.mjs"
              );

              // ---- Helpers (closed over MailServices/NetUtil) ----

              function readRequestBody(request) {
                const stream = request.bodyInputStream;
                return NetUtil.readInputStreamToString(
                  stream, stream.available(), { charset: "UTF-8" }
                );
              }

              function generateAuthToken() {
                const rng = Cc["@mozilla.org/security/random-generator;1"]
                  .createInstance(Ci.nsIRandomGenerator);
                const bytes = rng.generateRandomBytes(32);
                return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
              }

              function timingSafeEqual(a, b) {
                const aStr = String(a);
                const bStr = String(b);
                const len = Math.max(aStr.length, bStr.length);
                let result = aStr.length ^ bStr.length;
                for (let i = 0; i < len; i++) {
                  result |= (aStr.charCodeAt(i) || 0) ^ (bStr.charCodeAt(i) || 0);
                }
                return result === 0;
              }

              function writeConnectionInfo(port, token) {
                const tmpDir = Services.dirsvc.get("TmpD", Ci.nsIFile);
                tmpDir.append(WB_BRIDGE_PLUGIN_NAME);
                if (!tmpDir.exists()) {
                  tmpDir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
                } else if (tmpDir.isSymlink()) {
                  throw new Error(`${WB_BRIDGE_PLUGIN_NAME} tmp dir is a symlink — refusing to write connection info`);
                }
                const connFile = tmpDir.clone();
                connFile.append("connection.json");
                if (connFile.exists()) {
                  connFile.remove(false);
                }
                const profileDir = (() => {
                  try { return Services.dirsvc.get("ProfD", Ci.nsIFile).path; }
                  catch { return ""; }
                })();
                const data = JSON.stringify({
                  plugin: WB_BRIDGE_PLUGIN_NAME,
                  version: WB_BRIDGE_PROTOCOL_VERSION,
                  port,
                  token,
                  pid: Services.appinfo.processID,
                  profile_dir: profileDir,
                });
                const ostream = Cc["@mozilla.org/network/file-output-stream;1"]
                  .createInstance(Ci.nsIFileOutputStream);
                // 0x02 O_WRONLY | 0x08 O_CREAT | 0x80 O_EXCL
                ostream.init(connFile, 0x02 | 0x08 | 0x80, 0o600, 0);
                const converter = Cc["@mozilla.org/intl/converter-output-stream;1"]
                  .createInstance(Ci.nsIConverterOutputStream);
                converter.init(ostream, "UTF-8");
                converter.writeString(data);
                converter.close();
                return connFile.path;
              }

              function removeConnectionInfo() {
                try {
                  const tmpDir = Services.dirsvc.get("TmpD", Ci.nsIFile);
                  tmpDir.append(WB_BRIDGE_PLUGIN_NAME);
                  const connFile = tmpDir.clone();
                  connFile.append("connection.json");
                  if (connFile.exists()) connFile.remove(false);
                } catch { /* best-effort */ }
              }

              function getAllowedAccountIds() {
                try {
                  const pref = Services.prefs.getStringPref(PREF_ALLOWED_ACCOUNTS, "");
                  if (!pref) return [];
                  const parsed = JSON.parse(pref);
                  if (!Array.isArray(parsed)) {
                    console.error("[work-buddy] allowed accounts pref is not an array — failing closed");
                    return ["__invalid__"];
                  }
                  return parsed;
                } catch (e) {
                  console.error("[work-buddy] failed to parse allowed accounts pref — failing closed:", e);
                  return ["__invalid__"];
                }
              }

              /**
               * DEFAULT-DENY: if no accounts are explicitly allowed, NO accounts
               * are exposed. Differs intentionally from upstream's
               * "empty list = all allowed" — see DECISIONS.md.
               */
              function isAccountAllowed(accountKey) {
                const allowed = getAllowedAccountIds();
                if (allowed.length === 0) return false;
                if (allowed.includes("__invalid__")) return false;
                return allowed.includes(accountKey);
              }

              function getAccessibleAccounts() {
                const result = [];
                for (const account of MailServices.accounts.accounts) {
                  if (isAccountAllowed(account.key)) result.push(account);
                }
                return result;
              }

              function isFolderAccessible(folder) {
                if (!folder || !folder.server) return false;
                const account = MailServices.accounts.findAccountForServer(folder.server);
                return account ? isAccountAllowed(account.key) : false;
              }

              function getAccessibleFolder(folderPath) {
                const folder = MailServices.folderLookup.getFolderForURL(folderPath);
                if (!folder) return { error: `Folder not found: ${folderPath}` };
                if (!isFolderAccessible(folder)) return { error: `Account not accessible for folder: ${folderPath}` };
                return { folder };
              }

              function getUserTags(msgHdr) {
                return (msgHdr.getStringProperty("keywords") || "")
                  .split(/\s+/)
                  .filter(k => k && !INTERNAL_KEYWORDS.has(k.toLowerCase()));
              }

              function folderType(flags) {
                if (flags & 0x00001000) return "inbox";
                if (flags & 0x00000200) return "sent";
                if (flags & 0x00000400) return "drafts";
                if (flags & 0x00000100) return "trash";
                if (flags & 0x00400000) return "templates";
                if (flags & 0x00000800) return "queue";
                if (flags & 0x40000000) return "junk";
                if (flags & 0x00004000) return "archive";
                return "folder";
              }

              function openFolderForRead(folderPath) {
                const result = getAccessibleFolder(folderPath);
                if (result.error) return result;
                const folder = result.folder;
                if (folder.server && folder.server.type === "imap") {
                  try { folder.updateFolder(null); } catch { /* IMAP refresh best-effort */ }
                }
                const db = folder.msgDatabase;
                if (!db) return { error: "Could not access folder database" };
                return { folder, db };
              }

              function findMessage(messageId, folderPath) {
                const opened = openFolderForRead(folderPath);
                if (opened.error) return opened;
                const { db, folder } = opened;
                let msgHdr = null;
                if (typeof db.getMsgHdrForMessageID === "function") {
                  try { msgHdr = db.getMsgHdrForMessageID(messageId); } catch { msgHdr = null; }
                }
                if (!msgHdr) {
                  for (const hdr of db.enumerateMessages()) {
                    if (hdr.messageId === messageId) { msgHdr = hdr; break; }
                  }
                }
                if (!msgHdr) return { error: `Message not found: ${messageId}` };
                return { msgHdr, folder, db };
              }

              function summarizeMessage(msgHdr, folder) {
                const preview = msgHdr.getStringProperty("preview") || "";
                // prettyName is empty for some IMAP folders mid-walk (Gmail's
                // [Gmail] container, occasionally Important / All Mail until
                // the parent UI has populated their localized names). Fall
                // back through name → URI's last segment → "(unnamed)" so the
                // triage card always has *something* recognizable.
                const folderName = (
                  folder.prettyName
                  || folder.name
                  || (folder.URI ? folder.URI.split("/").pop() : "")
                  || "(unnamed)"
                );
                let accountId = "";
                try {
                  const account = folder.server
                    ? MailServices.accounts.findAccountForServer(folder.server)
                    : null;
                  accountId = account ? account.key : "";
                } catch { /* extremely defensive — never let summary creation throw */ }
                return {
                  provider_message_id: msgHdr.messageId || "",
                  thread_id: msgHdr.threadId,
                  subject: msgHdr.mime2DecodedSubject || msgHdr.subject || "",
                  author: msgHdr.mime2DecodedAuthor || msgHdr.author || "",
                  recipients: msgHdr.mime2DecodedRecipients || msgHdr.recipients || "",
                  cc: msgHdr.ccList || "",
                  date: msgHdr.date ? new Date(msgHdr.date / 1000).toISOString() : null,
                  folder: folderName,
                  folder_type: folderType(folder.flags),
                  folder_path: folder.URI,
                  account_id: accountId,
                  read: msgHdr.isRead,
                  flagged: msgHdr.isFlagged,
                  tags: getUserTags(msgHdr),
                  preview,
                };
              }

              function listAccounts() {
                const accounts = [];
                for (const account of MailServices.accounts.accounts) {
                  const server = account.incomingServer;
                  const identities = [];
                  for (const identity of account.identities) {
                    identities.push({
                      id: identity.key,
                      email: identity.email || "",
                      name: identity.fullName || "",
                      is_default: identity === account.defaultIdentity,
                    });
                  }
                  accounts.push({
                    id: account.key,
                    name: server.prettyName,
                    type: server.type,
                    allowed: isAccountAllowed(account.key),
                    identities,
                  });
                }
                return accounts;
              }

              function listFolders(accountId, folderPath) {
                const out = [];

                function walk(folder, accountKey, depth) {
                  try {
                    if (folder.flags & 0x00000020) return;  // virtual folder
                    out.push({
                      name: folder.prettyName || folder.name || "(unnamed)",
                      path: folder.URI,
                      type: folderType(folder.flags),
                      account_id: accountKey,
                      total_messages: folder.getTotalMessages(false),
                      unread_messages: folder.getNumUnread(false),
                      depth,
                    });
                  } catch { /* skip inaccessible */ }
                  try {
                    if (folder.hasSubFolders) {
                      for (const sub of folder.subFolders) walk(sub, accountKey, depth + 1);
                    }
                  } catch { /* skip subfolder errors */ }
                }

                if (folderPath) {
                  const r = getAccessibleFolder(folderPath);
                  if (r.error) return r;
                  const folder = r.folder;
                  const acct = folder.server
                    ? (MailServices.accounts.findAccountForServer(folder.server)?.key || "unknown")
                    : "unknown";
                  walk(folder, acct, 0);
                  return out;
                }

                if (accountId) {
                  if (!isAccountAllowed(accountId)) {
                    return { error: `Account not accessible: ${accountId}` };
                  }
                  let target = null;
                  for (const account of MailServices.accounts.accounts) {
                    if (account.key === accountId) { target = account; break; }
                  }
                  if (!target) return { error: `Account not found: ${accountId}` };
                  try {
                    const root = target.incomingServer.rootFolder;
                    if (root && root.hasSubFolders) {
                      for (const sub of root.subFolders) walk(sub, target.key, 0);
                    }
                  } catch { /* ignore */ }
                  return out;
                }

                for (const account of getAccessibleAccounts()) {
                  try {
                    const root = account.incomingServer.rootFolder;
                    if (root && root.hasSubFolders) {
                      for (const sub of root.subFolders) walk(sub, account.key, 0);
                    }
                  } catch { /* skip */ }
                }
                return out;
              }

              function recentMessages({ folder_path, account_id, days_back, max_results, unread_only, flagged_only, include_subfolders }) {
                const days = Number.isFinite(Number(days_back)) && Number(days_back) > 0
                  ? Math.floor(Number(days_back))
                  : 7;
                const cutoffTs = (Date.now() - days * 86400000) * 1000;
                const requestedLimit = Number(max_results);
                const limit = Math.min(
                  Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : DEFAULT_MAX_RESULTS,
                  MAX_RESULTS_CAP
                );
                const results = [];
                const recurse = include_subfolders !== false;

                function collect(folder) {
                  if (results.length >= SEARCH_COLLECTION_CAP) return;
                  try {
                    if (folder.server && folder.server.type === "imap") {
                      try { folder.updateFolder(null); } catch { /* best-effort */ }
                    }
                    const db = folder.msgDatabase;
                    if (!db) return;
                    for (const msgHdr of db.enumerateMessages()) {
                      if (results.length >= SEARCH_COLLECTION_CAP) break;
                      const ts = msgHdr.date || 0;
                      if (ts < cutoffTs) continue;
                      if (unread_only && msgHdr.isRead) continue;
                      if (flagged_only && !msgHdr.isFlagged) continue;
                      results.push({ ...summarizeMessage(msgHdr, folder), _ts: ts });
                    }
                  } catch { /* skip inaccessible */ }
                  if (recurse && folder.hasSubFolders) {
                    try {
                      for (const sub of folder.subFolders) collect(sub);
                    } catch { /* skip */ }
                  }
                }

                if (folder_path) {
                  const r = getAccessibleFolder(folder_path);
                  if (r.error) return r;
                  collect(r.folder);
                } else if (account_id) {
                  if (!isAccountAllowed(account_id)) return { error: `Account not accessible: ${account_id}` };
                  let target = null;
                  for (const account of MailServices.accounts.accounts) {
                    if (account.key === account_id) { target = account; break; }
                  }
                  if (!target) return { error: `Account not found: ${account_id}` };
                  collect(target.incomingServer.rootFolder);
                } else {
                  for (const account of getAccessibleAccounts()) {
                    collect(account.incomingServer.rootFolder);
                  }
                }

                results.sort((a, b) => b._ts - a._ts);
                const sliced = results.slice(0, limit).map(r => { delete r._ts; return r; });
                return { messages: sliced, total_collected: results.length, limit, days_back: days };
              }

              function searchMessages({ query, folder_path, account_id, max_results, unread_only, flagged_only, include_subfolders }) {
                const q = (query || "").toLowerCase().trim();
                const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
                const requestedLimit = Number(max_results);
                const limit = Math.min(
                  Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : DEFAULT_MAX_RESULTS,
                  MAX_RESULTS_CAP
                );
                const results = [];
                const recurse = include_subfolders !== false;

                function collect(folder) {
                  if (results.length >= SEARCH_COLLECTION_CAP) return;
                  try {
                    if (folder.server && folder.server.type === "imap") {
                      try { folder.updateFolder(null); } catch { /* */ }
                    }
                    const db = folder.msgDatabase;
                    if (!db) return;
                    for (const msgHdr of db.enumerateMessages()) {
                      if (results.length >= SEARCH_COLLECTION_CAP) break;
                      if (unread_only && msgHdr.isRead) continue;
                      if (flagged_only && !msgHdr.isFlagged) continue;
                      if (tokens.length > 0) {
                        const subject = (msgHdr.mime2DecodedSubject || msgHdr.subject || "").toLowerCase();
                        const author = (msgHdr.mime2DecodedAuthor || msgHdr.author || "").toLowerCase();
                        const preview = (msgHdr.getStringProperty("preview") || "").toLowerCase();
                        const recipients = (msgHdr.mime2DecodedRecipients || msgHdr.recipients || "").toLowerCase();
                        const matches = tokens.every(
                          t => subject.includes(t) || author.includes(t) || preview.includes(t) || recipients.includes(t)
                        );
                        if (!matches) continue;
                      }
                      results.push({ ...summarizeMessage(msgHdr, folder), _ts: msgHdr.date || 0 });
                    }
                  } catch { /* skip */ }
                  if (recurse && folder.hasSubFolders) {
                    try { for (const sub of folder.subFolders) collect(sub); } catch { /* */ }
                  }
                }

                if (folder_path) {
                  const r = getAccessibleFolder(folder_path);
                  if (r.error) return r;
                  collect(r.folder);
                } else if (account_id) {
                  if (!isAccountAllowed(account_id)) return { error: `Account not accessible: ${account_id}` };
                  let target = null;
                  for (const account of MailServices.accounts.accounts) {
                    if (account.key === account_id) { target = account; break; }
                  }
                  if (!target) return { error: `Account not found: ${account_id}` };
                  collect(target.incomingServer.rootFolder);
                } else {
                  for (const account of getAccessibleAccounts()) collect(account.incomingServer.rootFolder);
                }

                results.sort((a, b) => b._ts - a._ts);
                const sliced = results.slice(0, limit).map(r => { delete r._ts; return r; });
                return { messages: sliced, total_collected: results.length, limit, query };
              }

              function getMessage({ provider_message_id, folder_path, max_body_chars }) {
                return new Promise((resolve) => {
                  try {
                    const found = findMessage(provider_message_id, folder_path);
                    if (found.error) { resolve(found); return; }
                    const { msgHdr, folder } = found;
                    const summary = summarizeMessage(msgHdr, folder);
                    const cap = Math.max(0, Math.min(
                      Number.isFinite(Number(max_body_chars)) ? Math.floor(Number(max_body_chars)) : 8000,
                      200000
                    ));
                    const { MsgHdrToMimeMessage } = ChromeUtils.importESModule(
                      "resource:///modules/gloda/MimeMessage.sys.mjs"
                    );
                    MsgHdrToMimeMessage(msgHdr, null, (_h, mimeMsg) => {
                      let body = "";
                      let body_format = "text";
                      try {
                        if (mimeMsg) {
                          // Prefer text/plain; fall back to text/html stripped to text.
                          const plain = mimeMsg.coerceBodyToPlaintext(folder) || "";
                          if (plain) { body = plain; body_format = "text"; }
                          else {
                            const all = mimeMsg.allUserAttachments
                              ? mimeMsg.allUserAttachments.map(a => `[attachment: ${a.name || "?"} (${a.contentType || "?"})]`).join("\n")
                              : "";
                            body = all || "";
                          }
                        }
                      } catch (e) {
                        body = "";
                      }
                      const truncated = body.length > cap;
                      const out = {
                        ...summary,
                        body: truncated ? body.slice(0, cap) : body,
                        body_format,
                        body_truncated: truncated,
                        body_length: body.length,
                      };
                      resolve(out);
                    }, true);
                  } catch (e) {
                    resolve({ error: `Failed to read message: ${e}` });
                  }
                });
              }

              function displayMessage({ provider_message_id, folder_path, mode }) {
                const found = findMessage(provider_message_id, folder_path);
                if (found.error) return found;
                const { msgHdr } = found;
                const VALID = ["3pane", "tab", "window"];
                const m = mode || "3pane";
                if (!VALID.includes(m)) return { error: `Invalid mode "${m}"; must be one of: ${VALID.join(", ")}` };
                try {
                  const { MailUtils } = ChromeUtils.importESModule(
                    "resource:///modules/MailUtils.sys.mjs"
                  );
                  switch (m) {
                    case "tab": {
                      const win = Services.wm.getMostRecentWindow("mail:3pane");
                      if (!win) return { error: "No Thunderbird mail window open (required for tab mode)" };
                      const msgUri = msgHdr.folder.getUriForMsg(msgHdr);
                      const tabmail = win.document.getElementById("tabmail");
                      if (!tabmail) return { error: "Could not access tabmail interface" };
                      tabmail.openTab("mailMessageTab", { messageURI: msgUri, msgHdr });
                      break;
                    }
                    case "window":
                      MailUtils.openMessageInNewWindow(msgHdr);
                      break;
                    case "3pane":
                      MailUtils.displayMessageInFolderTab(msgHdr);
                      break;
                  }
                } catch (e) {
                  return { error: `Failed to display message: ${e.message || e}` };
                }
                return {
                  ok: true,
                  mode: m,
                  subject: msgHdr.mime2DecodedSubject || msgHdr.subject || "",
                };
              }

              // ---- Build info ----

              function readBuildInfo() {
                try {
                  const uri = Services.io.newURI("resource://thunderbird-work-buddy/buildinfo.json");
                  const channel = Services.io.newChannelFromURI(
                    uri, null,
                    Services.scriptSecurityManager.getSystemPrincipal(), null,
                    Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
                    Ci.nsIContentPolicy.TYPE_OTHER
                  );
                  const sis = Cc["@mozilla.org/scriptableinputstream;1"]
                    .createInstance(Ci.nsIScriptableInputStream);
                  sis.init(channel.open());
                  const text = sis.read(sis.available());
                  sis.close();
                  return JSON.parse(text);
                } catch { return null; }
              }

              const buildInfo = readBuildInfo();
              const authToken = generateAuthToken();
              const startedAt = new Date().toISOString();

              // ---- Routing ----

              // httpd.sys.mjs requires res.processAsync() *before* the
              // first setStatusLine/write/finish call when a handler ends
              // up calling res.finish() at all. We mark every response as
              // async here so we don't have to track per-handler state.
              // Idempotent — calling processAsync() multiple times throws,
              // so we guard via _wbAsyncStarted on the response object.
              function jsonResponse(res, status, body) {
                if (!res._wbAsyncStarted) {
                  res.processAsync();
                  res._wbAsyncStarted = true;
                }
                res.setStatusLine("1.1", status, status === 200 ? "OK" : "Error");
                res.setHeader("Content-Type", "application/json; charset=utf-8", false);
                res.write(JSON.stringify(body));
                res.finish();
              }

              function ok(res, body) { return jsonResponse(res, 200, body); }
              function badRequest(res, message) { return jsonResponse(res, 400, { error: message }); }

              const routes = {
                "GET /health": (req, res, _params) => {
                  ok(res, {
                    ok: true,
                    plugin: WB_BRIDGE_PLUGIN_NAME,
                    protocol_version: WB_BRIDGE_PROTOCOL_VERSION,
                    build_version: buildInfo ? buildInfo.version : null,
                    build_at: buildInfo ? buildInfo.builtAt : null,
                    started_at: startedAt,
                    accounts_allowed: getAllowedAccountIds().length,
                    accessible_accounts: getAccessibleAccounts().length,
                  });
                },

                "GET /accounts": (req, res, _params) => {
                  ok(res, { accounts: listAccounts(), allowlist_size: getAllowedAccountIds().length });
                },

                "POST /folders": (req, res, params) => {
                  const r = listFolders(params.account_id, params.folder_path);
                  if (r && r.error) return badRequest(res, r.error);
                  ok(res, { folders: r });
                },

                "POST /messages/recent": (req, res, params) => {
                  const r = recentMessages(params || {});
                  if (r && r.error) return badRequest(res, r.error);
                  ok(res, r);
                },

                "POST /messages/search": (req, res, params) => {
                  const r = searchMessages(params || {});
                  if (r && r.error) return badRequest(res, r.error);
                  ok(res, r);
                },

                "POST /messages/get": (req, res, params) => {
                  if (!params || !params.provider_message_id || !params.folder_path) {
                    return badRequest(res, "provider_message_id and folder_path are required");
                  }
                  // Mark async before we leave the synchronous handler frame —
                  // jsonResponse() sees the flag and skips its own processAsync.
                  res.processAsync();
                  res._wbAsyncStarted = true;
                  Promise.resolve(getMessage(params)).then(
                    r => {
                      if (r && r.error) return jsonResponse(res, 400, r);
                      jsonResponse(res, 200, r);
                    },
                    e => jsonResponse(res, 500, { error: `getMessage threw: ${e}` })
                  );
                },

                "POST /messages/exists": (req, res, params) => {
                  // Cheap "is this message still at this folder URI?" check
                  // for triage-pool quarantine. Returns:
                  //   {exists: true, ...summary}   when the message is still there
                  //   {exists: false}              when it's gone (moved / deleted)
                  //   400 with {error}             when params are bad or the
                  //                                folder isn't accessible
                  // Uses the same findMessage helper as /messages/get; this is
                  // the same trust surface, no new privileged code paths.
                  if (!params || !params.provider_message_id || !params.folder_path) {
                    return badRequest(res, "provider_message_id and folder_path are required");
                  }
                  const found = findMessage(
                    params.provider_message_id, params.folder_path,
                  );
                  if (found.error) {
                    // Two flavors of "error" here:
                    //   - "Folder not found" / "Account not accessible" → 400
                    //     (account access changed; caller should re-check).
                    //   - "Message not found: <id>" → 200 with exists=false
                    //     (the answer to the question we were asked).
                    if (found.error.toLowerCase().startsWith("message not found")) {
                      return ok(res, { exists: false });
                    }
                    return badRequest(res, found.error);
                  }
                  // Message is still there — return a thin summary so the
                  // Python sweep can update freshness markers without a
                  // second round-trip.
                  ok(res, {
                    exists: true,
                    summary: summarizeMessage(found.msgHdr, found.folder),
                  });
                },

                "POST /messages/display": (req, res, params) => {
                  if (!params || !params.provider_message_id || !params.folder_path) {
                    return badRequest(res, "provider_message_id and folder_path are required");
                  }
                  const r = displayMessage(params);
                  if (r && r.error) return badRequest(res, r.error);
                  ok(res, r);
                },
              };

              // ---- HTTP server ----

              const server = new HttpServer();

              server.registerPathHandler("/", (req, res) => {
                // Auth check on every path. The httpd library's getHeader
                // throws when the header is missing; catch and treat as empty.
                let reqToken = "";
                try { reqToken = req.getHeader("Authorization") || ""; } catch { /* missing */ }
                if (!timingSafeEqual(reqToken, `Bearer ${authToken}`)) {
                  return jsonResponse(res, 403, { error: "Forbidden: invalid or missing auth token" });
                }

                const path = req.path || "/";
                const method = req.method || "GET";
                const routeKey = `${method} ${path}`;

                if (!routes[routeKey]) {
                  return jsonResponse(res, 404, { error: `Unknown route: ${routeKey}` });
                }

                let contentLength = 0;
                try { contentLength = parseInt(req.getHeader("Content-Length"), 10) || 0; } catch { /* */ }
                if (contentLength > MAX_REQUEST_BODY) {
                  return jsonResponse(res, 413, { error: "Request body too large" });
                }

                let params = {};
                if (method === "POST") {
                  try {
                    const body = readRequestBody(req);
                    params = body ? JSON.parse(body) : {};
                  } catch (e) {
                    return jsonResponse(res, 400, { error: `Invalid JSON body: ${e}` });
                  }
                }

                try {
                  routes[routeKey](req, res, params);
                } catch (e) {
                  jsonResponse(res, 500, { error: `Handler threw: ${e}` });
                }
              });

              // Wildcard fallback for unknown paths — same path handler covers
              // arbitrary routes via httpd's /* register-by-prefix semantics. We
              // need to also bind specific paths so the dispatcher above sees them.
              for (const key of Object.keys(routes)) {
                const path = key.split(" ")[1];
                if (path !== "/") {
                  try {
                    server.registerPathHandler(path, server._handler.getPathHandler("/"));
                  } catch {
                    // Some httpd builds don't expose getPathHandler — register a
                    // duplicate handler that proxies through req.path.
                    server.registerPathHandler(path, (req, res) => {
                      // Dispatch through the same logic. We can't reach the
                      // closure above, so re-do the auth + dispatch.
                      let reqToken = "";
                      try { reqToken = req.getHeader("Authorization") || ""; } catch {}
                      if (!timingSafeEqual(reqToken, `Bearer ${authToken}`)) {
                        return jsonResponse(res, 403, { error: "Forbidden" });
                      }
                      const rk = `${req.method} ${req.path}`;
                      if (!routes[rk]) return jsonResponse(res, 404, { error: `Unknown route: ${rk}` });
                      let p = {};
                      if (req.method === "POST") {
                        try { p = JSON.parse(readRequestBody(req) || "{}"); }
                        catch (e) { return jsonResponse(res, 400, { error: `Invalid JSON body: ${e}` }); }
                      }
                      try { routes[rk](req, res, p); }
                      catch (e) { jsonResponse(res, 500, { error: `Handler threw: ${e}` }); }
                    });
                  }
                }
              }

              // Bind to a port. Try the configured default first, then walk up.
              let boundPort = null;
              for (let i = 0; i < WB_BRIDGE_MAX_PORT_ATTEMPTS; i++) {
                const tryPort = WB_BRIDGE_DEFAULT_PORT + i;
                try { server.start(tryPort); boundPort = tryPort; break; }
                catch (e) {
                  if (i === WB_BRIDGE_MAX_PORT_ATTEMPTS - 1) {
                    throw new Error(`Could not bind any port in ${WB_BRIDGE_DEFAULT_PORT}-${tryPort}: ${e}`);
                  }
                }
              }

              globalThis.__wbBridgeServer = server;
              let connFilePath;
              try {
                connFilePath = writeConnectionInfo(boundPort, authToken);
              } catch (e) {
                try { server.stop(() => {}); } catch {}
                globalThis.__wbBridgeServer = null;
                throw e;
              }

              console.log(`[work-buddy] bridge listening on 127.0.0.1:${boundPort}`);
              console.log(`[work-buddy] connection info: ${connFilePath}`);
              return { success: true, port: boundPort, connectionFile: connFilePath };
            } catch (e) {
              console.error("[work-buddy] start failed:", e);
              if (globalThis.__wbBridgeServer) {
                try { globalThis.__wbBridgeServer.stop(() => {}); } catch {}
                globalThis.__wbBridgeServer = null;
              }
              globalThis.__wbBridgeStartPromise = null;
              try {
                const tmpDir = Services.dirsvc.get("TmpD", Ci.nsIFile);
                tmpDir.append(WB_BRIDGE_PLUGIN_NAME);
                const f = tmpDir.clone();
                f.append("connection.json");
                if (f.exists()) f.remove(false);
              } catch {}
              return { success: false, error: e.toString() };
            }
          })();

          globalThis.__wbBridgeStartPromise = startPromise;
          return await startPromise;
        },

        getServerInfo: async function () {
          let port = null, connectionFile = null;
          let buildVersion = null, buildDate = null;

          try {
            const uri = Services.io.newURI("resource://thunderbird-work-buddy/buildinfo.json");
            const channel = Services.io.newChannelFromURI(
              uri, null,
              Services.scriptSecurityManager.getSystemPrincipal(), null,
              Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
              Ci.nsIContentPolicy.TYPE_OTHER
            );
            const sis = Cc["@mozilla.org/scriptableinputstream;1"]
              .createInstance(Ci.nsIScriptableInputStream);
            sis.init(channel.open());
            const text = sis.read(sis.available());
            sis.close();
            const bi = JSON.parse(text);
            buildVersion = bi.version || null;
            buildDate = bi.builtAt || null;
          } catch { /* */ }

          try {
            const tmpDir = Services.dirsvc.get("TmpD", Ci.nsIFile);
            tmpDir.append(WB_BRIDGE_PLUGIN_NAME);
            const connFile = tmpDir.clone();
            connFile.append("connection.json");
            connectionFile = connFile.path;
            if (connFile.exists()) {
              const fis = Cc["@mozilla.org/network/file-input-stream;1"]
                .createInstance(Ci.nsIFileInputStream);
              fis.init(connFile, 0x01, 0, 0);
              const sis = Cc["@mozilla.org/scriptableinputstream;1"]
                .createInstance(Ci.nsIScriptableInputStream);
              sis.init(fis);
              const text = sis.read(sis.available());
              sis.close();
              const data = JSON.parse(text);
              port = data.port || null;
            }
          } catch { /* */ }

          return {
            running: !!globalThis.__wbBridgeStartPromise,
            port,
            connectionFile,
            buildVersion,
            buildDate,
          };
        },

        getAccountAccessConfig: async function () {
          const { MailServices } = ChromeUtils.importESModule(
            "resource:///modules/MailServices.sys.mjs"
          );
          let allowed = [];
          try {
            const pref = Services.prefs.getStringPref(PREF_ALLOWED_ACCOUNTS, "");
            if (pref) {
              const parsed = JSON.parse(pref);
              if (Array.isArray(parsed)) allowed = parsed;
            }
          } catch { /* */ }

          const accounts = [];
          for (const account of MailServices.accounts.accounts) {
            const server = account.incomingServer;
            accounts.push({
              id: account.key,
              name: server.prettyName,
              type: server.type,
              allowed: allowed.includes(account.key),
            });
          }
          return {
            mode: allowed.length === 0 ? "default_deny_no_accounts" : "explicit_allowlist",
            allowedAccountIds: allowed,
            accounts,
          };
        },

        setAccountAccess: async function (allowedAccountIds) {
          if (!Array.isArray(allowedAccountIds)) {
            return { error: "allowedAccountIds must be an array" };
          }
          const { MailServices } = ChromeUtils.importESModule(
            "resource:///modules/MailServices.sys.mjs"
          );
          const valid = new Set();
          for (const account of MailServices.accounts.accounts) valid.add(account.key);
          const invalid = allowedAccountIds.filter(id => !valid.has(id));
          if (invalid.length > 0) return { error: `Unknown account IDs: ${invalid.join(", ")}` };

          if (allowedAccountIds.length === 0) {
            try { Services.prefs.clearUserPref(PREF_ALLOWED_ACCOUNTS); } catch { /* */ }
          } else {
            Services.prefs.setStringPref(PREF_ALLOWED_ACCOUNTS, JSON.stringify(allowedAccountIds));
          }
          return {
            success: true,
            mode: allowedAccountIds.length === 0 ? "default_deny_no_accounts" : "explicit_allowlist",
            allowedAccountIds,
          };
        },
      },
    };
  }

  onShutdown(isAppShutdown) {
    if (globalThis.__wbBridgeServer) {
      try { globalThis.__wbBridgeServer.stop(() => {}); } catch { /* */ }
      globalThis.__wbBridgeServer = null;
    }
    globalThis.__wbBridgeStartPromise = null;
    try {
      const tmpDir = Services.dirsvc.get("TmpD", Ci.nsIFile);
      tmpDir.append("thunderbird-work-buddy");
      const connFile = tmpDir.clone();
      connFile.append("connection.json");
      if (connFile.exists()) connFile.remove(false);
    } catch { /* */ }
    if (isAppShutdown) return;
    resProto.setSubstitution("thunderbird-work-buddy", null);
    Services.obs.notifyObservers(null, "startupcache-invalidate");
  }
};
