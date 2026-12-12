import { buildRawMessage, decodeHeader, draftToTemplate } from "./lib/mime.js";
import { normalizeSheet, parseSpreadsheetUrl, quoteSheetTitle, csvCell } from "./lib/sheets.js";
import { isValidEmail, personalize, placeholdersIn, validatePlaceholders } from "./lib/template.js";

const SOURCE_KEY = "pendingSource";
const ACTIVE_ID_KEY = "activeCampaignId";
const CAMPAIGN_PREFIX = "campaign:";
const PROGRESS_PREFIX = "progress:";
const PUMP_ALARM = "sheetmail-pump";
const MAX_DRAFTS = 100;
const MAX_TRANSIENT_RETRIES = 6;
const RATE_BASE_DELAY_MS = 15000;
const RATE_MAX_DELAY_MS = 5 * 60 * 1000;
const QUOTA_WAIT_MS = 60 * 60 * 1000;

let pumpRunning = false;
let wakeTimer = null;

class AuthError extends Error {}
class UserError extends Error {}

function storageGet(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (items) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(items);
    });
  });
}

function storageSet(items) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(items, () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

function storageRemove(keys) {
  return new Promise((resolve) => chrome.storage.local.remove(keys, () => resolve()));
}

function getAuthToken(interactive) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      const error = chrome.runtime.lastError;
      if (error || !token) {
        reject(new AuthError(error?.message || "Google authorization is required. Click Connect Google account."));
      } else {
        resolve(token);
      }
    });
  });
}

async function clearAuthToken() {
  try {
    const token = await getAuthToken(false);
    await new Promise((resolve) => chrome.identity.removeCachedAuthToken({ token }, resolve));
  } catch {
    // Nothing cached; nothing to clear.
  }
}

function parseGoogleError(status, payloadText) {
  let message = `Google API error ${status}`;
  let reason = "";
  try {
    const payload = JSON.parse(payloadText);
    message = payload?.error?.message || message;
    reason = payload?.error?.errors?.[0]?.reason || payload?.error?.status || "";
  } catch {
    if (payloadText) message = payloadText.slice(0, 300);
  }
  return { message, reason };
}

async function apiRequest(path, { method = "GET", body, token } = {}) {
  const url = path.startsWith("https://")
    ? path
    : `https://gmail.googleapis.com/${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) {
    const parsed = parseGoogleError(response.status, text);
    const error = new Error(parsed.message);
    error.status = response.status;
    error.reason = parsed.reason;
    throw error;
  }
  return text ? JSON.parse(text) : {};
}

async function callGoogle(path, options = {}) {
  const token = await getAuthToken(false);
  try {
    return await apiRequest(path, { ...options, token });
  } catch (error) {
    if (error.status === 401) {
      await clearAuthToken();
      const fresh = await getAuthToken(false);
      return apiRequest(path, { ...options, token: fresh });
    }
    throw error;
  }
}

const sheetsApi = (path, options) => callGoogle(`https://sheets.googleapis.com/v4/${path}`, options);
const gmailApi = (path, options) => callGoogle(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, options);

function classifySendError(error) {
  const message = error?.message || "Unknown error";
  if (error instanceof AuthError) return { kind: "auth", message };
  if (error.status === 400) return { kind: "permanent", message };
  if (error.status === 401) return { kind: "auth", message };
  if (error.status === 403) {
    if (["quotaExceeded", "dailyLimitExceeded"].includes(error.reason)) {
      return { kind: "quota", message: "Gmail sending quota reached. Sending paused until the limit resets." };
    }
    if (["rateLimitExceeded", "userRateLimitExceeded"].includes(error.reason)) {
      return { kind: "rate", message };
    }
    if (error.reason === "insufficientPermissions") {
      return { kind: "auth", message: "Gmail send permission is missing. Reconnect the Google account." };
    }
    return { kind: "permanent", message };
  }
  if (error.status === 429) return { kind: "rate", message };
  if (error.status >= 500) return { kind: "transient", message };
  if (error instanceof TypeError) return { kind: "transient", message: "Network error while contacting Gmail." };
  return { kind: "permanent", message };
}

async function getActiveCampaign() {
  const stored = await storageGet([ACTIVE_ID_KEY]);
  const id = stored[ACTIVE_ID_KEY];
  if (!id) return null;
  const data = await storageGet([`${CAMPAIGN_PREFIX}${id}`, `${PROGRESS_PREFIX}${id}`]);
  const campaign = data[`${CAMPAIGN_PREFIX}${id}`];
  const progress = data[`${PROGRESS_PREFIX}${id}`];
  if (!campaign || !progress) {
    await storageRemove([ACTIVE_ID_KEY]);
    return null;
  }
  return { id, campaign, progress };
}

async function saveProgress(id, progress) {
  await storageSet({ [`${PROGRESS_PREFIX}${id}`]: progress });
}

function scheduleWake(delayMs) {
  if (wakeTimer) {
    clearTimeout(wakeTimer);
    wakeTimer = null;
  }
  if (delayMs <= 25000) {
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      pump();
    }, Math.max(delayMs, 1000));
    return;
  }
  chrome.alarms.create(PUMP_ALARM, { delayInMinutes: Math.min(Math.ceil(delayMs / 60000), 60) });
}

function clearWake() {
  if (wakeTimer) {
    clearTimeout(wakeTimer);
    wakeTimer = null;
  }
  chrome.alarms.clear(PUMP_ALARM);
}

function backoffDelay(attempts) {
  return Math.min(RATE_BASE_DELAY_MS * 2 ** (attempts - 1), RATE_MAX_DELAY_MS);
}

async function loadSheet({ url, sheetTitle }) {
  const spreadsheetId = parseSpreadsheetUrl(url);
  const title = String(sheetTitle ?? "").trim();
  let range;
  let resolvedTitle = title;
  if (title) {
    range = quoteSheetTitle(title);
  } else {
    const meta = await sheetsApi(`spreadsheets/${spreadsheetId}?fields=sheets(properties(title))`);
    const firstTitle = meta.sheets?.[0]?.properties?.title;
    if (!firstTitle) throw new UserError("This spreadsheet has no visible sheets.");
    resolvedTitle = firstTitle;
    range = quoteSheetTitle(firstTitle);
  }
  let values;
  try {
    const result = await sheetsApi(`spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`);
    values = result.values || [];
  } catch (error) {
    if (error.status === 400) throw new UserError(`Could not read tab “${title || "(first tab)"}”. Check the tab name.`);
    if (error.status === 403) throw new UserError("Google denied access to this spreadsheet. Make sure your account can view it, then reconnect.");
    if (error.status === 404) throw new UserError("Spreadsheet not found. Check the URL and that this account can open it.");
    throw error;
  }
  const normalized = normalizeSheet(values);
  const emailGuess = normalized.headers.find((header) => /e-?mail/i.test(header)) || "";
  const source = {
    spreadsheetId,
    sheetTitle: resolvedTitle,
    ...normalized,
    emailColumnGuess: emailGuess,
    savedAt: Date.now(),
  };
  await storageSet({ [SOURCE_KEY]: source });
  return sourceSummary(source);
}

function sourceSummary(source) {
  return {
    spreadsheetId: source.spreadsheetId,
    sheetTitle: source.sheetTitle,
    headers: source.headers,
    rowCount: source.rows.length,
    sample: source.rows.slice(0, 3),
    emailColumnGuess: source.emailColumnGuess || "",
  };
}

async function listDrafts() {
  const result = await gmailApi(`drafts?maxResults=${MAX_DRAFTS}&fields=drafts(id,message(id,snippet))`);
  const drafts = result.drafts || [];
  const detailed = [];
  // Small batches avoid a burst of Gmail requests while still showing useful subjects.
  for (let start = 0; start < drafts.length; start += 5) {
    const batch = await Promise.all(drafts.slice(start, start + 5).map(async (draft) => {
      try {
        const metadata = await gmailApi(`drafts/${encodeURIComponent(draft.id)}?format=metadata&metadataHeaders=Subject&fields=message(payload(headers))`);
        const subject = metadata.message?.payload?.headers?.find((header) => header.name.toLowerCase() === "subject")?.value;
        return {
          id: draft.id,
          label: subject ? decodeHeader(subject) : draft.message?.snippet || `Draft ${draft.id}`,
        };
      } catch {
        return { id: draft.id, label: draft.message?.snippet || `Draft ${draft.id}` };
      }
    }));
    detailed.push(...batch);
  }
  return detailed;
}

async function getDraft(draftId) {
  const draft = await gmailApi(`drafts/${encodeURIComponent(draftId)}?format=full`);
  const template = draftToTemplate(draft.message);
  return { ...template, id: draftId };
}

async function startCampaign({ emailColumn, subject, html, text, delaySeconds, draftLabel }) {
  const stored = await storageGet([SOURCE_KEY]);
  const source = stored[SOURCE_KEY];
  if (!source) throw new UserError("Load a Google Sheet first.");

  const template = {
    subject: String(subject ?? "").trim(),
    html: String(html ?? ""),
    text: String(text ?? ""),
  };
  if (!template.subject) throw new UserError("Enter an email subject.");
  if (!template.html.trim() && !template.text.trim()) throw new UserError("Enter an email body, or load a Gmail draft.");

  const headers = source.headers;
  if (!headers.includes(emailColumn)) throw new UserError(`Email column “${emailColumn}” is not in this sheet.`);
  const unknown = validatePlaceholders(template, headers);
  if (unknown.length) {
    throw new UserError(`Unknown placeholder(s): ${unknown.map((name) => `{{${name}}}`).join(", ")}. Use exactly a sheet column header.`);
  }

  const existing = await getActiveCampaign();
  if (existing && (!["stopped", "complete"].includes(existing.progress.status) || (existing.progress.inFlight !== null && existing.progress.inFlight !== undefined))) {
    throw new UserError("A campaign is already active or finishing its current send. Resolve it before starting a new one.");
  }

  const seenEmails = new Map();
  const duplicateFailures = {};
  const duplicateIndexes = [];
  source.rows.forEach((row, index) => {
    const email = String(row.data[emailColumn] ?? "").trim().toLocaleLowerCase();
    if (!isValidEmail(email)) return;
    if (seenEmails.has(email)) {
      duplicateIndexes.push(index);
      duplicateFailures[index] = `Duplicate email address; already queued from sheet row ${seenEmails.get(email)}.`;
    } else {
      seenEmails.set(email, row.rowNumber);
    }
  });

  const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const campaign = {
    id,
    createdAt: Date.now(),
    emailColumn,
    headers,
    rows: source.rows,
    template,
    duplicates: duplicateFailures,
    delaySeconds: Math.min(Math.max(Number(delaySeconds) || 2, 1), 600),
    sourceLabel: `${source.sheetTitle} · ${source.spreadsheetId.slice(0, 8)}…`,
    draftLabel: draftLabel || "",
  };
  const progress = {
    status: "running",
    nextIndex: 0,
    retryQueue: [],
    retryAttempts: {},
    sent: {},
    failed: duplicateFailures,
    sentCount: 0,
    failedCount: duplicateIndexes.length,
    inFlight: null,
    nextAttemptAt: null,
    lastError: "",
  };
  if (existing) await storageRemove([`${CAMPAIGN_PREFIX}${existing.id}`, `${PROGRESS_PREFIX}${existing.id}`]);
  await storageSet({
    [ACTIVE_ID_KEY]: id,
    [`${CAMPAIGN_PREFIX}${id}`]: campaign,
    [`${PROGRESS_PREFIX}${id}`]: progress,
  });
  scheduleWake(0);
  pump();
  return campaignSummary(campaign, progress);
}

function campaignSummary(campaign, progress) {
  return {
    id: campaign.id,
    emailColumn: campaign.emailColumn,
    sourceLabel: campaign.sourceLabel,
    draftLabel: campaign.draftLabel,
    template: {
      subject: campaign.template.subject,
      hasHtml: Boolean(campaign.template.html.trim()),
    },
    headers: campaign.headers,
    delaySeconds: campaign.delaySeconds,
    createdAt: campaign.createdAt,
    total: campaign.rows.length,
    status: progress.status,
    nextIndex: progress.nextIndex,
    sentCount: progress.sentCount,
    failedCount: progress.failedCount,
    retryableFailedCount: Object.keys(progress.failed).filter((index) => !Object.hasOwn(campaign.duplicates, index)).length,
    retryQueued: progress.retryQueue.length,
    inFlight: progress.inFlight,
    nextAttemptAt: progress.nextAttemptAt,
    lastError: progress.lastError,
    failures: Object.entries(progress.failed).slice(0, 20).map(([index, message]) => ({
      rowNumber: campaign.rows[Number(index)]?.rowNumber ?? null,
      email: campaign.rows[Number(index)]?.data?.[campaign.emailColumn] ?? "",
      message,
    })),
  };
}

async function failRecipient(campaign, progress, index, message) {
  progress.failed[index] = message;
  progress.failedCount = Object.keys(progress.failed).length;
  progress.nextIndex = Math.max(progress.nextIndex, index + 1);
  await saveProgress(campaign.id, progress);
}

async function pump() {
  if (pumpRunning) return;
  pumpRunning = true;
  try {
    for (;;) {
      const active = await getActiveCampaign();
      if (!active) return;
      const { campaign, progress } = active;

      if (!["running", "quota-wait"].includes(progress.status)) {
        if (progress.status === "paused" || progress.status === "needs-auth" || progress.status === "stopped") clearWake();
        return;
      }
      if (progress.inFlight !== null && progress.inFlight !== undefined) {
        progress.status = "paused";
        progress.lastError = `Chrome stopped during a send to ${campaign.rows[progress.inFlight]?.data?.[campaign.emailColumn] ?? "a recipient"}. Check Gmail Sent, then Retry interrupted or Mark as sent & continue.`;
        await saveProgress(campaign.id, progress);
        clearWake();
        return;
      }
      if (progress.status === "running" && progress.nextAttemptAt && Date.now() < progress.nextAttemptAt) {
        scheduleWake(progress.nextAttemptAt - Date.now());
        return;
      }
      if (progress.status === "quota-wait") {
        if (!progress.nextAttemptAt || Date.now() < progress.nextAttemptAt) {
          scheduleWake(progress.nextAttemptAt ? progress.nextAttemptAt - Date.now() : QUOTA_WAIT_MS);
          return;
        }
        progress.status = "running";
        progress.lastError = "";
        await saveProgress(campaign.id, progress);
      }

      let index;
      const fromQueue = progress.retryQueue.length > 0;
      if (fromQueue) {
        index = progress.retryQueue.shift();
      } else if (progress.nextIndex < campaign.rows.length) {
        index = progress.nextIndex;
        progress.nextIndex += 1;
        if (Object.hasOwn(campaign.duplicates, index)) {
          await saveProgress(campaign.id, progress);
          continue;
        }
      } else {
        progress.status = "complete";
        progress.nextAttemptAt = null;
        await saveProgress(campaign.id, progress);
        clearWake();
        return;
      }

      const row = campaign.rows[index];
      const email = String(row.data[campaign.emailColumn] ?? "").trim();
      if (!isValidEmail(email)) {
        await failRecipient(campaign, progress, index, `Invalid email address: “${email.slice(0, 80)}”`);
        continue;
      }

      const merged = personalize(campaign.template, row.data, campaign.headers);
      if (!merged.subject) {
        await failRecipient(campaign, progress, index, "Personalized subject was empty.");
        continue;
      }

      progress.inFlight = index;
      await saveProgress(campaign.id, progress);
      let messageId = "";
      let failure = null;
      try {
        const raw = buildRawMessage({ to: email, ...merged });
        const result = await gmailApi("messages/send", { method: "POST", body: { raw } });
        messageId = result.id || "sent";
      } catch (error) {
        failure = classifySendError(error);
      }

      const latest = await getActiveCampaign();
      const requestedStatus = latest?.id === campaign.id ? latest.progress.status : null;
      const heldStatus = {
        pausing: "paused",
        stopping: "stopped",
        paused: "paused",
        stopped: "stopped",
      }[requestedStatus] || null;
      progress.inFlight = null;
      if (!failure) {
        if (heldStatus) progress.status = heldStatus;
        delete progress.failed[index];
        progress.sent[index] = messageId;
        progress.sentCount = Object.keys(progress.sent).length;
        progress.failedCount = Object.keys(progress.failed).length;
        progress.lastError = "";
        await saveProgress(campaign.id, progress);
        if (["running", "quota-wait"].includes(progress.status)) scheduleWake(campaign.delaySeconds * 1000);
        else clearWake();
        return;
      }

      if (failure.kind === "auth") {
        if (fromQueue) progress.retryQueue.unshift(index);
        else progress.nextIndex = Math.min(progress.nextIndex, index);
        progress.status = heldStatus || "needs-auth";
        progress.lastError = failure.message;
        await saveProgress(campaign.id, progress);
        clearWake();
        return;
      }
      if (failure.kind === "quota") {
        if (fromQueue) progress.retryQueue.unshift(index);
        else progress.nextIndex = Math.min(progress.nextIndex, index);
        progress.status = heldStatus || "quota-wait";
        progress.lastError = failure.message;
        progress.nextAttemptAt = heldStatus ? null : Date.now() + QUOTA_WAIT_MS;
        await saveProgress(campaign.id, progress);
        if (heldStatus) clearWake();
        else scheduleWake(QUOTA_WAIT_MS);
        return;
      }
      if (failure.kind === "rate" || failure.kind === "transient") {
        const attempts = (progress.retryAttempts[index] || 0) + 1;
        progress.retryAttempts[index] = attempts;
        if (attempts >= MAX_TRANSIENT_RETRIES) {
          delete progress.retryAttempts[index];
          await failRecipient(campaign, progress, index, `Gave up after ${MAX_TRANSIENT_RETRIES} retries: ${failure.message}`);
          continue;
        }
        progress.nextAttemptAt = heldStatus ? null : Date.now() + backoffDelay(attempts);
        if (fromQueue) progress.retryQueue.unshift(index);
        else progress.nextIndex = Math.min(progress.nextIndex, index);
        await saveProgress(campaign.id, progress);
        if (heldStatus) clearWake();
        else scheduleWake(backoffDelay(attempts));
        return;
      }
      await failRecipient(campaign, progress, index, failure.message);
    }
  } catch (error) {
    const active = await getActiveCampaign();
    if (active) {
      active.progress.status = "paused";
      active.progress.lastError = error.message || "Unexpected error.";
      await saveProgress(active.id, active.progress);
      clearWake();
    }
  } finally {
    pumpRunning = false;
  }
}

async function pauseCampaign() {
  const active = await getActiveCampaign();
  if (!active) throw new UserError("No active campaign.");
  if (["stopped", "complete"].includes(active.progress.status)) return campaignSummary(active.campaign, active.progress);
  active.progress.status = (active.progress.inFlight !== null && active.progress.inFlight !== undefined) ? "pausing" : "paused";
  active.progress.nextAttemptAt = null;
  await saveProgress(active.id, active.progress);
  clearWake();
  return campaignSummary(active.campaign, active.progress);
}

async function resumeCampaign() {
  const active = await getActiveCampaign();
  if (!active) throw new UserError("No active campaign.");
  await getAuthToken(false);
  if (active.progress.inFlight !== null && active.progress.inFlight !== undefined) {
    throw new UserError("Resolve the interrupted send first (Retry interrupted or Mark as sent & continue).");
  }
  active.progress.status = "running";
  active.progress.lastError = "";
  active.progress.nextAttemptAt = null;
  await saveProgress(active.id, active.progress);
  scheduleWake(0);
  pump();
  return campaignSummary(active.campaign, active.progress);
}

async function retryFailed() {
  const active = await getActiveCampaign();
  if (!active) throw new UserError("No active campaign.");
  if (["running", "quota-wait", "pausing", "stopping"].includes(active.progress.status)) {
    throw new UserError("Pause the campaign before retrying failed recipients.");
  }
  const failedIndexes = Object.keys(active.progress.failed)
    .map(Number)
    .filter((index) => !Object.hasOwn(active.campaign.duplicates, index));
  if (!failedIndexes.length) {
    const duplicateOnly = Object.keys(active.progress.failed).length > 0;
    throw new UserError(duplicateOnly ? "Only duplicate-address failures remain; they are intentionally not resent." : "There are no failed recipients to retry.");
  }
  await getAuthToken(false);
  active.progress.retryQueue.push(...failedIndexes.filter((index) => !active.progress.retryQueue.includes(index)));
  active.progress.status = "running";
  active.progress.lastError = "";
  active.progress.nextAttemptAt = null;
  await saveProgress(active.id, active.progress);
  scheduleWake(0);
  pump();
  return campaignSummary(active.campaign, active.progress);
}

async function retryInterrupted() {
  if (pumpRunning) throw new UserError("The current Gmail request is still finishing. Wait a moment, then try again.");
  const active = await getActiveCampaign();
  if (!active || active.progress.inFlight === null || active.progress.inFlight === undefined) {
    throw new UserError("There is no interrupted send to retry.");
  }
  const index = active.progress.inFlight;
  active.progress.inFlight = null;
  if (!active.progress.retryQueue.includes(index)) active.progress.retryQueue.unshift(index);
  await saveProgress(active.id, active.progress);
  return resumeCampaign();
}

async function skipInterrupted() {
  if (pumpRunning) throw new UserError("The current Gmail request is still finishing. Wait a moment, then try again.");
  const active = await getActiveCampaign();
  if (!active || active.progress.inFlight === null || active.progress.inFlight === undefined) {
    throw new UserError("There is no interrupted send to resolve.");
  }
  const index = active.progress.inFlight;
  active.progress.inFlight = null;
  active.progress.sent[index] = "unknown (marked manually)";
  delete active.progress.failed[index];
  active.progress.sentCount = Object.keys(active.progress.sent).length;
  active.progress.failedCount = Object.keys(active.progress.failed).length;
  active.progress.nextIndex = Math.max(active.progress.nextIndex, index + 1);
  await saveProgress(active.id, active.progress);
  return resumeCampaign();
}

async function cancelCampaign() {
  const active = await getActiveCampaign();
  if (!active) throw new UserError("No active campaign.");
  active.progress.status = (active.progress.inFlight !== null && active.progress.inFlight !== undefined) ? "stopping" : "stopped";
  active.progress.nextAttemptAt = null;
  await saveProgress(active.id, active.progress);
  clearWake();
  return campaignSummary(active.campaign, active.progress);
}

async function getState() {
  const stored = await storageGet([SOURCE_KEY]);
  const source = stored[SOURCE_KEY] || null;
  const active = await getActiveCampaign();
  let account = "";
  try {
    const info = await new Promise((resolve) => chrome.identity.getProfileUserInfo({ accountStatus: "ANY" }, resolve));
    account = info?.email || "";
  } catch {
    account = "";
  }
  let connected = false;
  try {
    await getAuthToken(false);
    connected = true;
  } catch {
    connected = false;
  }
  return {
    connected,
    account,
    source: source ? sourceSummary(source) : null,
    campaign: active ? campaignSummary(active.campaign, active.progress) : null,
  };
}

async function buildPreview({ index, useCampaign, template, emailColumn: requestedEmailColumn }) {
  let headers;
  let row;
  let emailColumn = requestedEmailColumn || "";
  let effectiveTemplate;
  if (useCampaign) {
    const active = await getActiveCampaign();
    if (!active) throw new UserError("No active campaign to preview.");
    headers = active.campaign.headers;
    emailColumn = active.campaign.emailColumn;
    row = active.campaign.rows[Math.max(0, Math.min(Number(index) || 0, active.campaign.rows.length - 1))];
    effectiveTemplate = active.campaign.template;
  } else {
    const stored = await storageGet([SOURCE_KEY]);
    const source = stored[SOURCE_KEY];
    if (!source) throw new UserError("Load a Google Sheet first.");
    headers = source.headers;
    row = source.rows[Math.max(0, Math.min(Number(index) || 0, source.rows.length - 1))];
    effectiveTemplate = {
      subject: String(template?.subject ?? ""),
      html: String(template?.html ?? ""),
      text: String(template?.text ?? ""),
    };
  }
  const merged = personalize(effectiveTemplate, row.data, headers);
  const lookup = new Map(headers.map((header) => [header.toLocaleLowerCase(), header]));
  const missing = placeholdersIn(effectiveTemplate.subject, effectiveTemplate.html, effectiveTemplate.text)
    .filter((name) => !lookup.has(name.trim().toLocaleLowerCase()));
  return {
    rowNumber: row.rowNumber,
    data: row.data,
    email: String(row.data[emailColumn] ?? "").trim(),
    subject: merged.subject,
    html: merged.html,
    text: merged.text,
    missing,
  };
}

async function exportCsv() {
  const active = await getActiveCampaign();
  if (!active) throw new UserError("No campaign results to export yet.");
  const { campaign, progress } = active;
  const lines = ["Row,Email,Status,Message ID,Error"];
  campaign.rows.forEach((row, index) => {
    const status = progress.sent[index] ? "sent" : progress.failed[index] ? "failed" : index < progress.nextIndex ? "skipped" : "not sent";
    lines.push([
      row.rowNumber,
      row.data[campaign.emailColumn] ?? "",
      status,
      progress.sent[index] ?? "",
      progress.failed[index] ?? "",
    ].map(csvCell).join(","));
  });
  return { csv: `${lines.join("\r\n")}\r\n`, filename: `sheetmail-${campaign.id}.csv` };
}

async function handleMessage(message) {
  switch (message.type) {
    case "PING":
      return getState();
    case "CONNECT": {
      await getAuthToken(true);
      return getState();
    }
    case "DISCONNECT":
      await clearAuthToken();
      return getState();
    case "LOAD_SHEET":
      return loadSheet(message);
    case "LIST_DRAFTS":
      return { drafts: await listDrafts() };
    case "GET_DRAFT":
      return getDraft(message.id);
    case "START":
      return startCampaign(message);
    case "PAUSE":
      return pauseCampaign();
    case "RESUME":
      return resumeCampaign();
    case "RETRY_FAILED":
      return retryFailed();
    case "RETRY_INTERRUPTED":
      return retryInterrupted();
    case "SKIP_INTERRUPTED":
      return skipInterrupted();
    case "CANCEL":
      return cancelCampaign();
    case "PREVIEW":
      return buildPreview(message);
    case "EXPORT_CSV":
      return exportCsv();
    default:
      throw new UserError(`Unknown action: ${message.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PUMP_ALARM) pump();
});

chrome.runtime.onInstalled.addListener(() => {
  getActiveCampaign().then((active) => {
    if (active && ["running", "quota-wait"].includes(active.progress.status)) scheduleWake(1000);
  });
});

chrome.runtime.onStartup.addListener(() => {
  getActiveCampaign().then((active) => {
    if (active && ["running", "quota-wait"].includes(active.progress.status)) scheduleWake(1000);
  });
});
