import { textToHtml } from "./lib/template.js";

const $ = (id) => document.getElementById(id);
let state = { connected: false, account: "", source: null, campaign: null };
let mode = "draft";
let draftTemplate = null;
let previewIndex = 0;
let busy = false;
let refreshing = false;
let previewTimer = null;

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error || "The extension could not complete that action.");
  return response.data;
}

function notify(message = "", kind = "info") {
  const notice = $("notice");
  notice.textContent = message;
  notice.className = `notice${message ? ` ${kind}` : " hidden"}`;
  if (message) notice.scrollIntoView({ block: "nearest" });
}

function selectedEmailColumn() {
  return state.campaign && !["complete", "stopped"].includes(state.campaign.status)
    ? state.campaign.emailColumn
    : $("email-column").value;
}

function currentTemplate() {
  if (mode === "draft") return draftTemplate;
  const text = $("manual-body").value;
  return {
    subject: $("manual-subject").value,
    text,
    html: textToHtml(text),
  };
}

function sourceReady() {
  return Boolean(state.connected && state.source && $("email-column").value);
}

function templateReady() {
  const template = currentTemplate();
  return Boolean(template?.subject?.trim() && (template.text?.trim() || template.html?.trim()));
}

function renderSource() {
  const source = state.source;
  $("sheet-summary").classList.toggle("hidden", !source);
  $("email-column-field").classList.toggle("hidden", !source);
  if (!source) return;

  const previous = $("email-column").value;
  $("email-column").replaceChildren();
  for (const header of source.headers) {
    const option = document.createElement("option");
    option.value = header;
    option.textContent = header;
    $("email-column").append(option);
  }
  const preferred = source.headers.includes(previous)
    ? previous
    : source.headers.includes(source.emailColumnGuess)
      ? source.emailColumnGuess
      : source.headers[0];
  $("email-column").value = preferred;

  $("sheet-summary").replaceChildren();
  const title = document.createElement("strong");
  title.textContent = `${source.rowCount.toLocaleString()} recipient${source.rowCount === 1 ? "" : "s"} loaded`;
  const details = document.createElement("p");
  details.textContent = `${source.sheetTitle} · ${source.headers.length} columns: ${source.headers.join(", ")}`;
  $("sheet-summary").append(title, details);
}

function renderDraft() {
  const isDraft = mode === "draft";
  $("draft-mode-button").classList.toggle("active", isDraft);
  $("manual-mode-button").classList.toggle("active", !isDraft);
  $("draft-fields").classList.toggle("hidden", !isDraft);
  $("manual-fields").classList.toggle("hidden", isDraft);
  $("draft-summary").classList.toggle("hidden", !isDraft || !draftTemplate);
  if (!isDraft || !draftTemplate) return;

  const summary = $("draft-summary");
  summary.replaceChildren();
  const subject = document.createElement("strong");
  subject.textContent = draftTemplate.subject || "(No subject)";
  const details = document.createElement("p");
  details.textContent = draftTemplate.hasAttachments
    ? "Warning: attachments and inline images are not included. Linked content and body formatting are kept."
    : "Draft loaded. Subject and rich-text body will be personalized.";
  if (draftTemplate.hasAttachments) details.className = "bad";
  summary.append(subject, details);
}

function renderCampaign() {
  const campaign = state.campaign;
  $("campaign-panel").classList.toggle("hidden", !campaign);
  if (!campaign) {
    $("start-button").textContent = "Start personalized campaign";
    return;
  }

  const labels = {
    running: "Sending",
    paused: "Paused",
    pausing: "Pausing after current email",
    "quota-wait": "Waiting for Gmail quota",
    "needs-auth": "Reconnect required",
    stopping: "Stopping after current email",
    stopped: "Stopped",
    complete: "Finished",
  };
  $("campaign-status").textContent = labels[campaign.status] || campaign.status;
  $("campaign-totals").textContent = `${campaign.sentCount.toLocaleString()} sent · ${campaign.failedCount.toLocaleString()} failed`;
  const processed = Math.min(campaign.sentCount + campaign.failedCount, campaign.total);
  const percentage = campaign.total ? Math.round((processed / campaign.total) * 100) : 0;
  $("progress-fill").style.width = `${percentage}%`;
  document.querySelector(".progress-track").setAttribute("aria-valuenow", String(percentage));

  const details = [`${campaign.total.toLocaleString()} recipients · ${campaign.sourceLabel}`];
  if (campaign.retryQueued) details.push(`${campaign.retryQueued} retrying`);
  if (campaign.nextAttemptAt && ["running", "quota-wait"].includes(campaign.status)) {
    const when = new Date(campaign.nextAttemptAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    details.push(`next attempt around ${when}`);
  }
  if (campaign.lastError) details.push(campaign.lastError);
  $("campaign-detail").textContent = details.join(" · ");

  $("pause-button").classList.toggle("hidden", !["running", "quota-wait"].includes(campaign.status));
  $("resume-button").classList.toggle("hidden", !["paused", "needs-auth"].includes(campaign.status) || campaign.inFlight !== null);
  $("retry-button").classList.toggle("hidden", campaign.retryableFailedCount === 0 || ["running", "quota-wait", "pausing", "stopping"].includes(campaign.status));
  $("export-button").classList.toggle("hidden", processed === 0 && campaign.status !== "complete");
  $("interrupted-actions").classList.toggle("hidden", campaign.inFlight === null || ["pausing", "stopping"].includes(campaign.status));
  $("cancel-button").classList.toggle("hidden", ["stopped", "complete", "stopping"].includes(campaign.status));
  $("start-button").textContent = ["complete", "stopped"].includes(campaign.status)
    ? "Start a new campaign"
    : "Campaign already active";
}

function render() {
  $("account-email").textContent = state.connected ? state.account || "Google account connected" : "Not connected";
  $("account-help").textContent = state.connected
    ? "Sheets is read-only; Gmail drafts are read and messages are sent from this account."
    : "Connect the Gmail account you want to send from.";
  $("connect-button").textContent = state.connected ? "Reconnect" : "Connect";
  $("connection-dot").classList.toggle("connected", state.connected);
  $("connection-dot").title = state.connected ? "Connected" : "Not connected";
  renderSource();
  renderDraft();
  renderCampaign();

  const locked = busy || Boolean(state.campaign && !["complete", "stopped"].includes(state.campaign.status));
  $("start-button").disabled = locked || !sourceReady() || !templateReady();
  $("load-sheet-button").disabled = busy || !state.connected || !$("sheet-url").value.trim();
  $("refresh-drafts-button").disabled = busy || !state.connected;
  $("draft-select").disabled = busy || !state.connected;
  $("connect-button").disabled = busy;
  $("previous-preview").disabled = busy || previewIndex <= 0;
  $("next-preview").disabled = busy || previewIndex >= previewTotal() - 1;
}

function previewTotal() {
  if (state.campaign && !["complete", "stopped"].includes(state.campaign.status)) return state.campaign.total;
  return state.source?.rowCount || 1;
}

async function updatePreview() {
  const useCampaign = Boolean(state.campaign && !["complete", "stopped"].includes(state.campaign.status));
  if (!useCampaign && !state.source) {
    $("preview-position").textContent = "No recipients loaded";
    $("preview-meta").textContent = "Load a sheet and template to preview.";
    $("preview-frame").srcdoc = "<style>body{font:13px system-ui;color:#667085;padding:16px}</style>Your personalized email will appear here.";
    $("preview-text").textContent = "";
    return;
  }
  previewIndex = Math.max(0, Math.min(previewIndex, previewTotal() - 1));
  $("preview-position").textContent = `Recipient ${(previewIndex + 1).toLocaleString()} of ${previewTotal().toLocaleString()}`;
  try {
    const preview = await send("PREVIEW", { index: previewIndex, useCampaign, template: currentTemplate(), emailColumn: selectedEmailColumn() });
    const email = preview.email || "(missing email)";
    $("preview-meta").textContent = `Row ${preview.rowNumber} · To: ${email} · Subject: ${preview.subject || "(empty)"}`;
    $("preview-text").textContent = preview.text;
    const body = preview.html || textToHtml(preview.text);
    $("preview-frame").srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>body{font:14px/1.5 Arial,sans-serif;color:#202124;margin:12px;overflow-wrap:anywhere}img{max-width:100%}</style></head><body>${body}</body></html>`;
    if (preview.missing.length) {
      notify(`Unknown placeholder${preview.missing.length === 1 ? "" : "s"}: ${preview.missing.map((name) => `{{${name}}}`).join(", ")}`, "error");
    }
  } catch (error) {
    $("preview-meta").textContent = error.message;
  }
  render();
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, 180);
  render();
}

async function operation(action) {
  if (busy) return;
  busy = true;
  notify();
  render();
  try {
    await action();
  } catch (error) {
    const setupHint = /client_id|OAuth2|client id/i.test(error.message)
      ? " Follow README.md to add your Google OAuth client ID to manifest.json."
      : "";
    notify(`${error.message}${setupHint}`, "error");
  } finally {
    busy = false;
    render();
  }
}

async function refreshState({ preview = false } = {}) {
  if (refreshing) return;
  refreshing = true;
  try {
    state = await send("PING");
    render();
    if (preview) await updatePreview();
  } catch (error) {
    notify(error.message, "error");
  } finally {
    refreshing = false;
  }
}

async function loadDrafts() {
  const result = await send("LIST_DRAFTS");
  const select = $("draft-select");
  const previous = select.value;
  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = result.drafts.length ? "Choose a Gmail draft…" : "No Gmail drafts found";
  select.append(placeholder);
  for (const draft of result.drafts) {
    const option = document.createElement("option");
    option.value = draft.id;
    option.textContent = draft.label;
    select.append(option);
  }
  if (result.drafts.some((draft) => draft.id === previous)) select.value = previous;
}

$("connect-button").addEventListener("click", () => operation(async () => {
  state = await send("CONNECT");
  await loadDrafts();
}));

$("sheet-url").addEventListener("input", render);
$("load-sheet-button").addEventListener("click", () => operation(async () => {
  const url = $("sheet-url").value.trim();
  const sheetTitle = $("sheet-tab").value.trim();
  state.source = await send("LOAD_SHEET", { url, sheetTitle });
  previewIndex = 0;
  try {
    localStorage.setItem("sheetmail-last-sheet", JSON.stringify({ url, sheetTitle }));
  } catch {
    // Loading works even if browser storage is unavailable.
  }
  notify(`Loaded ${state.source.rowCount.toLocaleString()} recipient rows.`, "info");
  await updatePreview();
}));

$("email-column").addEventListener("change", schedulePreview);
$("refresh-drafts-button").addEventListener("click", () => operation(loadDrafts));
$("draft-select").addEventListener("change", () => operation(async () => {
  if (!$("draft-select").value) {
    draftTemplate = null;
  } else {
    draftTemplate = await send("GET_DRAFT", { id: $("draft-select").value });
  }
  previewIndex = 0;
  await updatePreview();
}));

function setMode(nextMode) {
  mode = nextMode;
  render();
  schedulePreview();
}
$("draft-mode-button").addEventListener("click", () => setMode("draft"));
$("manual-mode-button").addEventListener("click", () => setMode("manual"));
$("manual-subject").addEventListener("input", schedulePreview);
$("manual-body").addEventListener("input", schedulePreview);
$("previous-preview").addEventListener("click", () => {
  previewIndex -= 1;
  updatePreview();
});
$("next-preview").addEventListener("click", () => {
  previewIndex += 1;
  updatePreview();
});

$("start-button").addEventListener("click", () => operation(async () => {
  const replacing = state.campaign && ["complete", "stopped"].includes(state.campaign.status);
  const prompt = `${replacing ? "Replace the previous campaign results and start" : "Start"} sending ${state.source.rowCount.toLocaleString()} personalized emails from ${state.account || "your Gmail account"}? Invalid addresses will be recorded as failed.`;
  if (!window.confirm(prompt)) return;
  const template = currentTemplate();
  state.campaign = await send("START", {
    emailColumn: $("email-column").value,
    subject: template.subject,
    html: template.html,
    text: template.text,
    delaySeconds: Number($("send-delay").value),
    draftLabel: mode === "draft" ? $("draft-select").selectedOptions[0]?.textContent : "Plain text",
  });
  previewIndex = 0;
  notify("Campaign started. You can close this popup; sending continues in the background.", "info");
  await updatePreview();
}));

async function campaignAction(type) {
  await operation(async () => {
    state.campaign = await send(type);
    await updatePreview();
  });
}
$("pause-button").addEventListener("click", () => campaignAction("PAUSE"));
$("resume-button").addEventListener("click", () => campaignAction("RESUME"));
$("retry-button").addEventListener("click", () => campaignAction("RETRY_FAILED"));
$("retry-interrupted-button").addEventListener("click", () => campaignAction("RETRY_INTERRUPTED"));
$("skip-interrupted-button").addEventListener("click", () => campaignAction("SKIP_INTERRUPTED"));
$("cancel-button").addEventListener("click", () => {
  if (!window.confirm("Stop this campaign? Messages already sent cannot be recalled. You can export results or start a new campaign.")) return;
  campaignAction("CANCEL");
});

$("export-button").addEventListener("click", () => operation(async () => {
  const result = await send("EXPORT_CSV");
  const blob = new Blob(["﻿", result.csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = result.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify("Campaign results exported.", "info");
}));

$("privacy-button").addEventListener("click", () => {
  notify("SheetMail has no external server or analytics. Sheet contents, drafts, tokens, and campaign results are handled locally through Chrome and Google APIs. Google’s own privacy terms apply.", "info");
});

try {
  const lastSheet = JSON.parse(localStorage.getItem("sheetmail-last-sheet") || "null");
  if (lastSheet) {
    $("sheet-url").value = lastSheet.url || "";
    $("sheet-tab").value = lastSheet.sheetTitle || "";
  }
} catch {
  // Ignore unavailable or malformed local convenience storage.
}

await refreshState({ preview: true });
if (state.connected) {
  try {
    await loadDrafts();
    render();
  } catch {
    // Drafts can be refreshed manually after reconnecting.
  }
}
setInterval(() => {
  if (state.campaign && !["complete", "stopped", "paused", "needs-auth"].includes(state.campaign.status)) refreshState();
}, 2500);
