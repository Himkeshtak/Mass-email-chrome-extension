import test from "node:test";
import assert from "node:assert/strict";
import { buildRawMessage, base64UrlDecode, decodeHeader, draftToTemplate } from "../lib/mime.js";

function decodeRaw(raw) {
  return new TextDecoder().decode(Uint8Array.from(atob(raw.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));
}

test("builds UTF-8 multipart email with CRLF line endings", () => {
  const raw = buildRawMessage({ to: "person@example.com", subject: "Statement — ₹1,250", html: "<p>Hello <strong>Ada</strong></p>", text: "Hello Ada" });
  const mime = decodeRaw(raw);
  assert.match(mime, /^To: person@example\.com\r\nSubject: =\?UTF-8\?B\?.+\?=\r\n/);
  assert.match(mime, /Content-Type: multipart\/alternative; boundary=/);
  assert.match(mime, /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(mime, /Content-Type: text\/html; charset="UTF-8"/);
  assert.doesNotMatch(mime, /[^\r]\n/);
  assert.ok(raw.length > 100);
  assert.doesNotMatch(raw, /[+/=]/);
});

test("removes attempted header injection", () => {
  const raw = buildRawMessage({ to: "a@example.com", subject: "Hello\r\nBcc:other@example.com", html: "Body", text: "Body" });
  const mime = decodeRaw(raw);
  assert.match(mime, /Subject: Hello Bcc:other@example.com/);
  assert.equal(mime.includes("\r\nBcc:"), false);
});

test("rejects empty personalized content", () => {
  assert.throws(() => buildRawMessage({ to: "a@example.com", subject: "", html: "x", text: "x" }), /subject is empty/);
  assert.throws(() => buildRawMessage({ to: "a@example.com", subject: "Subject", html: "", text: "" }), /body is empty/);
});

test("extracts rich and plain bodies from a Gmail draft", () => {
  const encode = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const template = draftToTemplate({
    payload: {
      headers: [{ name: "Subject", value: "=?UTF-8?B?SGVsbG8g4oCUIEFkYQ==?=" }],
      parts: [
        { mimeType: "text/plain", body: { data: encode("Hi {{Name}}") } },
        { mimeType: "text/html", body: { data: encode("<p>Hi <b>{{Name}}</b></p>") } },
      ],
    },
  });
  assert.equal(template.subject, "Hello — Ada");
  assert.equal(template.text, "Hi {{Name}}");
  assert.equal(template.html, "<p>Hi <b>{{Name}}</b></p>");
  assert.equal(template.hasAttachments, false);
});

test("flags draft attachments so they are never silently ignored", () => {
  const template = draftToTemplate({
    payload: {
      headers: [],
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", body: { data: base64UrlDecode.name ? btoa("Body").replaceAll("=", "") : "" } },
        { mimeType: "application/pdf", filename: "statement.pdf", body: { attachmentId: "abc" } },
      ],
    },
  });
  assert.equal(template.hasAttachments, true);
  assert.equal(template.text, "Body");
});

test("decodes base64url Gmail body data", () => {
  assert.equal(base64UrlDecode("SGVsbG8"), "Hello");
});
