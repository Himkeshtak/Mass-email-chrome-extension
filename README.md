# SheetMail — personalized mass email from Google Sheets

A Chrome extension (Manifest V3) that sends a Gmail draft to every recipient in a Google Sheet, replacing `{{placeholders}}` with that row's column values. It works entirely from your browser: no external server, database, or account service.

## Features

- Reads any Google Sheet you can open, by URL, with an optional tab name.
- Maps every sheet column to a `{{ColumnName}}` placeholder.
- Uses a Gmail draft as the base email, preserving rich formatting (or use a plain-text template).
- Previews any recipient before you start.
- Sends sequentially with a configurable delay, automatic retry for temporary errors, and automatic pause/resume when Gmail's quota is reached.
- Records results locally and exports them as CSV.
- Never silently duplicates a recipient: duplicate sheet addresses and invalid addresses are marked failed and reported.

## Install

1. Open Chrome → `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.

## Configure Google access (one time)

Chrome requires an OAuth client ID tied to your extension. This uses only your own Google account; no verification review is needed while the OAuth consent screen stays in **Testing** mode.

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. In **APIs & Services → Library**, enable **Gmail API** and **Google Sheets API**.
3. In **APIs & Services → OAuth consent screen**, create an **External** app, fill in the required app fields, add the scopes below, and add your own Gmail address as a **test user**.
   - `https://www.googleapis.com/auth/spreadsheets.readonly`
   - `https://www.googleapis.com/auth/gmail.readonly`
   - `https://www.googleapis.com/auth/gmail.send`
4. In **APIs & Services → Credentials**, click **Create credentials → OAuth client ID**, choose **Chrome Extension**, and paste your extension ID (shown on the `chrome://extensions` card after loading the unpacked folder).
5. Copy the generated client ID into [manifest.json](manifest.json) as `oauth2.client_id`, then click **Reload** on the extension card.

> If Google Cloud does not show a Chrome Extension client type, create a **Web application** client instead and use `https://<extension-id>.chromiumapp.org` as an authorized redirect URI, where `<extension-id>` is your extension ID.

## Prepare your sheet

Row 1 must contain unique column headers. Each later row is one recipient.

| Email | Name | Statement | Amount |
| --- | --- | --- | --- |
| ada@example.com | Ada | Your project was approved. | $1,250.00 |
| grace@example.com | Grace | Please review your invoice. | $320.00 |

## Prepare the Gmail draft

Create a draft in Gmail (leave it in Drafts) and write placeholders exactly as column names:

> Hi {{Name}},
>
> {{Statement}}
> Amount due: {{Amount}}
>
> — Your Name

## Send

1. Click the extension icon and **Connect** your Google account.
2. Paste the spreadsheet URL (optionally a tab name) and **Load sheet**.
3. Pick the column with recipient email addresses.
4. Select your Gmail draft — or switch to **Plain text**.
5. Step through previews, set a delay between emails, then **Start personalized campaign**.
6. You can close the popup; sending continues in the background. Pause, retry failures, stop, or **Export CSV** at any time.

## Limits you should know about

- Gmail quotas still apply: personal Gmail accounts are limited to roughly 500 recipients per day and Google Workspace accounts to roughly 2,000 per day. This extension cannot and does not bypass that; when Gmail reports a quota error it pauses and retries automatically about every hour while Chrome remains open. If Chrome is closed, it resumes when you reopen it.
- Temporary network or rate-limit errors are retried with backoff (up to 6 attempts) before being marked failed.
- If Chrome is closed mid-send, the campaign pauses and shows you exactly which recipient was in flight, so a send is never silently duplicated.
- Attachments and inline images from the Gmail draft are not included; body formatting and links are. The local preview intentionally blocks remote draft images.
- The draft picker lists your first 100 Gmail drafts.
- A spreadsheet is read-only; results are exported as CSV rather than written back to the sheet.
- Up to 50,000 rows per campaign; split larger sheets.

## Send responsibly

Only email people who expect to hear from you, honor opt-outs promptly, and follow the anti-spam and privacy laws that apply to you (for example CAN-SPAM, GDPR, or India's DPDP Act). Misuse can also get the sending Gmail account suspended.

## Privacy

SheetMail has no server, telemetry, or analytics. Sheet contents, draft contents, campaign state, and OAuth tokens are handled only by your browser through Chrome's identity APIs and Google's official endpoints. See [PRIVACY.md](PRIVACY.md).

## Development

Core logic (template merging, sheet normalization, MIME building) is isolated in `lib/` and covered by Node's built-in test runner:

```powershell
npm test
```

No dependencies are required; Node 18+ is enough.
