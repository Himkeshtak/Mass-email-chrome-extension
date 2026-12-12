export const MAX_RECIPIENTS = 50000;

export function parseSpreadsheetUrl(value) {
  const input = String(value ?? "").trim();
  const match = input.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(input)) return input;
  throw new Error("Paste a valid Google Sheets URL (docs.google.com/spreadsheets/…).");
}

export function quoteSheetTitle(title) {
  return `'${String(title).replaceAll("'", "''")}'`;
}

export function normalizeSheet(values) {
  if (!Array.isArray(values) || values.length < 2) {
    throw new Error("The sheet needs a header row and at least one recipient row.");
  }

  const rawHeaders = values[0];
  let lastColumn = rawHeaders.length - 1;
  while (lastColumn >= 0 && String(rawHeaders[lastColumn] ?? "").trim() === "") {
    lastColumn -= 1;
  }
  const headers = rawHeaders.slice(0, lastColumn + 1).map((value) => String(value).trim());
  if (!headers.length || headers.some((header) => !header)) {
    throw new Error("Every used column in the first row must have a header.");
  }

  const seen = new Set();
  for (const header of headers) {
    const key = header.toLocaleLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate column header: “${header}”.`);
    seen.add(key);
  }

  const rows = [];
  for (let index = 1; index < values.length; index += 1) {
    const source = values[index] || [];
    if (!source.some((value) => String(value ?? "").trim() !== "")) continue;
    const data = {};
    headers.forEach((header, column) => {
      data[header] = String(source[column] ?? "");
    });
    rows.push({ rowNumber: index + 1, data });
  }
  if (!rows.length) throw new Error("No recipient rows were found below the header.");
  if (rows.length > MAX_RECIPIENTS) {
    throw new Error(`This sheet has ${rows.length.toLocaleString()} rows. Split it into campaigns of ${MAX_RECIPIENTS.toLocaleString()} or fewer.`);
  }
  return { headers, rows };
}

export function csvCell(value) {
  let text = String(value ?? "");
  // Prevent spreadsheet programs from evaluating status/error text as a formula.
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
