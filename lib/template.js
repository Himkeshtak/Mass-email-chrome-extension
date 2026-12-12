const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function textToHtml(value) {
  return escapeHtml(value).replace(/\r\n?/g, "\n").replaceAll("\n", "<br>");
}

export function headerLookup(headers) {
  return new Map(headers.map((header) => [header.toLocaleLowerCase(), header]));
}

export function placeholdersIn(...templates) {
  const names = new Set();
  for (const template of templates) {
    for (const match of String(template ?? "").matchAll(PLACEHOLDER_PATTERN)) {
      names.add(match[1].trim());
    }
  }
  return [...names];
}

export function validatePlaceholders(template, headers) {
  const lookup = headerLookup(headers);
  const placeholders = placeholdersIn(template.subject, template.html, template.text);
  return placeholders.filter((name) => !lookup.has(name.toLocaleLowerCase()));
}

export function mergeTemplate(value, data, headers, { html = false, singleLine = false } = {}) {
  const lookup = headerLookup(headers);
  return String(value ?? "").replace(PLACEHOLDER_PATTERN, (_, rawName) => {
    const header = lookup.get(rawName.trim().toLocaleLowerCase());
    const replacement = header === undefined ? "" : String(data[header] ?? "");
    if (html) return textToHtml(replacement);
    return singleLine ? replacement.replace(/[\r\n]+/g, " ") : replacement;
  });
}

export function personalize(template, data, headers) {
  return {
    subject: mergeTemplate(template.subject, data, headers, { singleLine: true }).trim(),
    html: mergeTemplate(template.html, data, headers, { html: true }),
    text: mergeTemplate(template.text, data, headers),
  };
}

export function isValidEmail(value) {
  const email = String(value ?? "").trim();
  if (email.length < 3 || email.length > 254 || /[\s<>(),;:\\"\[\]]/.test(email)) {
    return false;
  }
  const parts = email.split("@");
  return parts.length === 2 && parts[0].length > 0 && parts[0].length <= 64 &&
    parts[1].length > 0 && !parts[1].startsWith(".") && !parts[1].endsWith(".") &&
    !parts[1].includes("..");
}

export function htmlToText(html) {
  return String(html ?? "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
