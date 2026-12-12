const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function base64UrlDecode(value) {
  const normalized = String(value ?? "").replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return decoder.decode(bytes);
}

export function encodeBody(value) {
  const base64 = bytesToBase64(encoder.encode(String(value ?? "")));
  return base64.match(/.{1,76}/g)?.join("\r\n") ?? "";
}

export function encodeHeader(value) {
  const text = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return `=?UTF-8?B?${bytesToBase64(encoder.encode(text))}?=`;
}

export function decodeHeader(value) {
  return String(value ?? "").replace(/=\?UTF-8\?([BQ])\?([^?]+)\?=/gi, (_, encoding, data) => {
    try {
      if (encoding.toUpperCase() === "B") {
        return new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      }
      const bytes = [];
      const q = data.replaceAll("_", " ");
      for (let index = 0; index < q.length; index += 1) {
        if (q[index] === "=" && /^[\dA-F]{2}$/i.test(q.slice(index + 1, index + 3))) {
          bytes.push(parseInt(q.slice(index + 1, index + 3), 16));
          index += 2;
        } else {
          bytes.push(q.charCodeAt(index));
        }
      }
      return new TextDecoder().decode(new Uint8Array(bytes));
    } catch {
      return _;
    }
  });
}

function boundary() {
  const random = globalThis.crypto?.getRandomValues
    ? [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((n) => n.toString(16).padStart(2, "0")).join("")
    : `${Date.now()}${Math.random()}`.replace(".", "");
  return `----sheetmail-${random}`;
}

export function buildRawMessage({ to, subject, html, text }) {
  if (!to || /[\r\n]/.test(to)) throw new Error("Invalid recipient address.");
  const cleanSubject = String(subject ?? "").replace(/[\r\n]+/g, " ").trim();
  if (!cleanSubject) throw new Error("The personalized subject is empty.");
  if (!String(text ?? "").trim() && !String(html ?? "").trim()) {
    throw new Error("The personalized email body is empty.");
  }

  const separator = boundary();
  const headers = [
    `To: ${to}`,
    `Subject: ${encodeHeader(cleanSubject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${separator}"`,
  ];
  const parts = [
    `--${separator}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    encodeBody(text || "Open this message in an HTML-capable email client."),
    `--${separator}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    encodeBody(html || text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]).replace(/\r\n?|\n/g, "<br>")),
    `--${separator}--`,
  ];
  const mime = `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n`;
  return bytesToBase64(encoder.encode(mime)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

export function draftToTemplate(message) {
  const payload = message?.payload;
  if (!payload) throw new Error("Gmail returned an empty draft.");
  const bodies = { html: [], text: [] };
  let hasAttachments = false;

  function walk(part) {
    if (part.filename || part.body?.attachmentId) hasAttachments = true;
    const mimeType = String(part.mimeType || "").toLowerCase();
    if (part.body?.data && mimeType === "text/html") bodies.html.push(base64UrlDecode(part.body.data));
    if (part.body?.data && mimeType === "text/plain") bodies.text.push(base64UrlDecode(part.body.data));
    for (const child of part.parts || []) walk(child);
  }
  walk(payload);

  const html = bodies.html.at(-1) || "";
  let text = bodies.text.at(-1) || "";
  if (!text && html) {
    text = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"')
      .replace(/&#(?:39|x27);/gi, "'").replace(/\n{3,}/g, "\n\n").trim();
  }
  const subjectHeader = payload.headers?.find((header) => header.name.toLowerCase() === "subject")?.value || "";
  return {
    subject: decodeHeader(subjectHeader),
    html,
    text,
    hasAttachments,
  };
}
