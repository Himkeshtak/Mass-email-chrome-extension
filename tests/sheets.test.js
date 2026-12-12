import test from "node:test";
import assert from "node:assert/strict";
import { parseSpreadsheetUrl, quoteSheetTitle, normalizeSheet, csvCell } from "../lib/sheets.js";

test("parses spreadsheet URLs and direct IDs", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
  assert.equal(parseSpreadsheetUrl(`https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`), id);
  assert.equal(parseSpreadsheetUrl(id), id);
  assert.throws(() => parseSpreadsheetUrl("https://example.com/not-a-sheet"), /valid Google Sheets URL/);
});

test("escapes apostrophes in sheet tab names", () => {
  assert.equal(quoteSheetTitle("Director's List"), "'Director''s List'");
});

test("normalizes rows, preserves physical row numbers, and skips blank rows", () => {
  const result = normalizeSheet([
    [" Email ", "Name", "Statement"],
    ["a@example.com", "Ada", "Approved"],
    [],
    ["b@example.com", "Grace", "Line 1\nLine 2"],
  ]);
  assert.deepEqual(result.headers, ["Email", "Name", "Statement"]);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].rowNumber, 2);
  assert.equal(result.rows[1].rowNumber, 4);
  assert.equal(result.rows[1].data.Statement, "Line 1\nLine 2");
});

test("rejects missing, duplicate, or case-only duplicate headers", () => {
  assert.throws(() => normalizeSheet([["Email", "email"], ["a@example.com", "b@example.com"]]), /Duplicate/);
  assert.throws(() => normalizeSheet([["Email", "", "Name"], ["a@example.com", "x", "Ada"]]), /must have a header/);
});

test("requires at least one non-empty recipient row", () => {
  assert.throws(() => normalizeSheet([["Email", "Name"]]), /header row and at least one/);
  assert.throws(() => normalizeSheet([["Email", "Name"], []]), /No recipient rows/);
});

test("quotes CSV cells and neutralizes formula execution", () => {
  assert.equal(csvCell('Hello "world"'), '"Hello ""world"""');
  assert.equal(csvCell("=HYPERLINK(\"https://example.com\")"), '"\'=HYPERLINK(""https://example.com"")"');
  assert.equal(csvCell("normal text"), '"normal text"');
});
