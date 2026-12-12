import {
  personalize,
  placeholdersIn,
  textToHtml,
  validatePlaceholders,
  isValidEmail,
} from "../lib/template.js";
import {
  parseSpreadsheetUrl,
  quoteSheetTitle,
  normalizeSheet,
  csvCell,
} from "../lib/sheets.js";
import {
  buildRawMessage,
  base64UrlDecode,
  decodeHeader,
  draftToTemplate,
} from "../lib/mime.js";

function assertEqual(actual, expected, label) {
  const actualText = JSON.stringify(actual);
  const expectedText = JSON.stringify(expected);
  if (actualText !== expectedText) {
    throw new Error(`${label}: expected ${expectedText}, got ${actualText}`);
  }
}

function assertMatch(value, pattern, label) {
  if (!pattern.test(String(value))) throw new Error(`${label}: ${String(value)} did not match ${pattern}`);
}

function decodeRaw(raw) {
  return new TextDecoder().decode(
    Uint8Array.from(atob(raw.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0))
  );
}

const data = {
  Email: "person@example.com",
  Name: "A & B <Team>",
  Statement: "First line\nSecond <line>",
  Amount: "$1,250.00",
};
const headers = ["Email", "Name", "Statement", "Amount"];

const personalized = personalize({
  subject: "Hello {{Name}} — {{Amount}}",
  html: "<p>Hi {{Name}}</p><p>{{Statement}}</p>",
  text: "Hi {{Name}}\n{{Statement}}",
}, data, headers);
assertEqual(personalized.subject, "Hello A & B <Team> — $1,250.00", "subject personalization");
assertEqual(personalized.html, "<p>Hi A &amp; B &lt;Team&gt;</p><p>First line<br>Second &lt;line&gt;</p>", "HTML personalization");
assertEqual(personalized.text, "Hi A & B <Team>\nFirst line\nSecond <line>", "plain-text personalization");
assertEqual(validatePlaceholders({ subject: "{{Missing}}", html: "{{Name}}", text: "{{Other}}" }, headers), ["Missing", "Other"], "unknown placeholders");
assertEqual(placeholdersIn("x {{ Name }} y {{EMAIL}}"), ["Name", "EMAIL"], "placeholder extraction");
assertEqual(textToHtml("<b>A & B</b>\nNext"), "&lt;b&gt;A &amp; B&lt;/b&gt;<br>Next", "manual HTML escaping");
assertEqual(isValidEmail("first.last+tag@example.co.uk"), true, "valid email");
assertEqual(isValidEmail("a@example.com\nBcc:other@example.com"), false, "email header injection rejected");

const sheetId = "1AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
assertEqual(parseSpreadsheetUrl(`https://docs.google.com/spreadsheets/d/${sheetId}/edit#gid=0`), sheetId, "sheet URL parsing");
assertEqual(quoteSheetTitle("Director's List"), "'Director''s List'", "sheet title quoting");
const normalized = normalizeSheet([
  [" Email ", "Name", "Statement"],
  ["a@example.com", "Ada", "Approved"],
  [],
  ["b@example.com", "Grace", "Line 1\nLine 2"],
]);
assertEqual(normalized.headers, ["Email", "Name", "Statement"], "header normalization");
assertEqual(normalized.rows.length, 2, "blank rows skipped");
assertEqual(normalized.rows[1].rowNumber, 4, "physical row numbers preserved");
assertEqual(normalized.rows[1].data.Statement, "Line 1\nLine 2", "multiline sheet values preserved");
assertEqual(csvCell('Hello "world"'), '"Hello ""world"""', "CSV quoting");
assertEqual(csvCell("=HYPERLINK(\"https://example.com\")"), '"\'=HYPERLINK(""https://example.com"")"', "CSV formula neutralization");

const raw = buildRawMessage({
  to: "person@example.com",
  subject: "Statement — ₹1,250",
  html: "<p>Hello <strong>Ada</strong></p>",
  text: "Hello Ada",
});
const mime = decodeRaw(raw);
assertMatch(mime, /^To: person@example\.com\r\nSubject: =\?UTF-8\?B\?.+\?=\r\n/, "UTF-8 subject header");
assertMatch(mime, /Content-Type: multipart\/alternative; boundary=/, "multipart structure");
assertMatch(mime, /Content-Type: text\/plain; charset="UTF-8"/, "plain part");
assertMatch(mime, /Content-Type: text\/html; charset="UTF-8"/, "HTML part");
if (/[^\r]\n/.test(mime)) throw new Error("MIME message contains a bare LF");
if (/[+/=]/.test(raw)) throw new Error("Gmail raw payload is not valid base64url");

const injected = decodeRaw(buildRawMessage({
  to: "a@example.com",
  subject: "Hello\r\nBcc:other@example.com",
  html: "Body",
  text: "Body",
}));
assertMatch(injected, /Subject: Hello Bcc:other@example\.com/, "header injection neutralized");
if (/\r\nBcc:/.test(injected)) throw new Error("Injected Bcc header survived");

const encoded = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const template = draftToTemplate({
  payload: {
    headers: [{ name: "Subject", value: "=?UTF-8?B?SGVsbG8g4oCUIEFkYQ==?=" }],
    parts: [
      { mimeType: "text/plain", body: { data: encoded("Hi {{Name}}") } },
      { mimeType: "text/html", body: { data: encoded("<p>Hi <b>{{Name}}</b></p>") } },
    ],
  },
});
assertEqual(template.subject, "Hello — Ada", "encoded subject decoding");
assertEqual(template.text, "Hi {{Name}}", "draft plain body");
assertEqual(template.html, "<p>Hi <b>{{Name}}</b></p>", "draft rich body");
assertEqual(template.hasAttachments, false, "attachment flag");
assertEqual(base64UrlDecode("SGVsbG8"), "Hello", "base64url decoding");

document.title = "PASS";
document.body.textContent = "All browser smoke tests passed.";
