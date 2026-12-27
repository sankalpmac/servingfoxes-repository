# Serving Foxes documents

Restricted shared document folders. One super administrator controls everything; employees sign in with a separate password and can only browse and download.

- Administrator: create and delete folders, upload and delete files, see everything, and choose which documents employees can see.
- Employees (viewer password): upload documents, browse, search, download. Their uploads are visible to everyone for 24 hours, then hidden from browsing. After that they only appear when someone searches a folder's exact name, until the administrator chooses "Show to employees".
- Files are stored in Postgres and always served as downloads.
- Sessions last 8 hours. Five wrong passwords from one address lock sign-in for 15 minutes.

## Environment variables

| Name | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string |
| `ADMIN_PASSWORD` | Administrator password |
| `VIEWER_PASSWORD` | Employee read-only password (must differ) |
| `SESSION_SECRET` | Long random string used to sign sessions |
| `MAX_FILE_MB` | Optional, default 25 |

## Email automation (optional)

Set `INGEST_TOKEN` (32+ random characters) to enable `POST /api/ingest`, used by an automation such as a Zapier workflow that watches a Gmail label. Send the file as the raw request body with `Authorization: Bearer <token>`, `X-Filename` (URL-encoded), optional `X-Folder-Name` (default "Email inbox") and `X-Source-Id` (the email id, so retries never duplicate). Only document and image types are accepted. Emailed files are administrator-only until you choose "Show to employees".

Run locally: `npm install && npm start`. Production sign-in cookies need HTTPS.

## Gmail, directly (no Zapier)

Set `GMAIL_USER` (the Gmail or Google Workspace address) and `GMAIL_APP_PASSWORD` (a Google app password, 16 characters) on the server.
Every two minutes the app reads the Gmail label named by `GMAIL_LABEL` (default `Send to Documents`) over IMAP and stores its
document attachments in the administrator-only "Email inbox" folder. Each attachment is stored once. Requires an always-on
instance (not a sleeping free instance). `INGEST_TOKEN` and `/api/ingest` are optional and can be left unset.

## Team members

Sign in with an ID and password. The administrator signs in with ID `admin` and `ADMIN_PASSWORD`.
In the app, the administrator opens **Team members** to add a person (type an ID, or leave it blank to get one like `fox-4821`).
A password is generated and shown once; **Reset password** makes a new one and signs that person out, and **Remove** ends their access immediately.
Passwords are stored only as scrypt hashes. The administrator also sees who uploaded each employee file.

`VIEWER_PASSWORD` is now optional. If it is set, anyone who enters it with a blank ID signs in as a shared employee. Delete it in Render to turn that off.

## View-only for employees, drag and drop

Employees open documents in the page and cannot download them. PDFs (every page, full size), Word .docx files, images and text files show in a viewer; the stored file is never changed or shortened. Other types (Excel, PowerPoint, older .doc) show a message to ask the administrator. Only the administrator has Download. This stops casual saving; it cannot stop screenshots or someone who really wants a copy.
Dropping files onto any folder (in the list or the left bar) uploads them there. The administrator can also drag a file onto a folder to move it.
PDF preview uses pdf.js and Word preview uses docx-preview with JSZip (all Apache-2.0 or MIT), kept in `public/vendor`.

## Folder contacts

Inside any folder, the administrator can add contact boxes: mobile numbers and emails, each with an optional name or note. Signed-in employees can read them (tap to call or email) but not change them. Contacts are removed with their folder.

## More mailboxes and automatic filing

Every emailed document is read (PDF, Word, text) and filed into the existing folder whose name it matches. The app looks for a folder's name in the file name, the email subject, the sender, the document text and the email body. If a name appears clearly, the file goes into that folder. When two folder names overlap ("Acme" and "Acme Ltd"), the longer one wins. Files stay administrator-only until you show them to employees, and the Status column explains why a file was filed where it was. Scanned documents with no text layer are matched on file name, subject and sender only. The stored file is never altered.

Add more mailboxes in Render with these environment variables (numbers 1 to 9):

- `MAIL_1_USER` the mailbox address
- `MAIL_1_PASSWORD` an app password (never the normal password)
- `MAIL_1_HOST` the IMAP server, default `imap.gmail.com` (personal Outlook.com: `outlook.office365.com`)
- `MAIL_1_FOLDER` the folder or label to watch, default `Send to Documents`. If it is `INBOX`, only mail that arrives after the first start is read.

Microsoft 365 work accounts usually refuse app passwords. For those, set up automatic forwarding of the wanted mail to the Gmail address and let the existing label pick it up.

### Mailboxes are not folders

Each mailbox appears at the top of the list under its own address (for example `funding@theservingfoxes.co.uk`) with an envelope icon. It cannot be deleted and files are not dropped straight into it. When a document does not match an existing folder, a folder is made inside the mailbox from the sender: the company in the email domain (`billing@acme-energy.co.uk` becomes "Acme Energy"), or the person's name for Gmail-type addresses and for people in your own company. The next document from that sender matches the folder by name. Employees do not see these folders until you show them a document inside.
The old "Email inbox" folder is renamed to the mailbox address on the next start, and its existing files stay at the top of the mailbox; drag them into folders.

## Administrator list tools

Tick files (or the box in the header to select everything listed) to show, hide, move or delete them together. Folders can be deleted with everything inside after a confirmation that states how many files and folders go with it. Columns sort by name, date added and size, and the status column uses colour tags with a short note beneath.

The list shows when each document was received (for emailed documents, the date of the email) and, for the administrator, its source: Email (with the mailbox and the sender), Added manually by the administrator, or Added manually by an employee.

## Zip files from email

A `.zip` attached to an email is opened and each document inside is checked before it is stored.

- Every file is checked by type and by contents (for example a `.pdf` must really start like a PDF). Anything that fails is not stored.
- Not imported: programs and other unlisted types, empty files, password-protected files, archives inside archives, damaged files, and hidden or system files.
- Limits: 200 files per zip, 25 MB per file, 100 MB unpacked in total. A zip over a limit, or one that cannot be opened, is refused whole.
- Files with the same name in different sub-folders are kept, with the folder path added to the name.
- Each stored file's admin note says it was unpacked from the zip and lists what was skipped. Skips are also logged.
- Nothing is virus-scanned. The checks confirm the file type only.

## Same document from two places

- A document that arrives again with identical contents (from the same or another sender) is kept once. The stored file's admin note says it was also received, and from whom.
- Admin: on a folder row, **Combine…** moves everything into another folder, keeps identical documents once, merges contacts and sub-folders, and removes the old folder.
- The old folder's name is remembered. Later emails from that name, or whose documents name it, go to the combined folder.
- Later emails from an address that already has documents in a folder go to that same folder.

## Website forms

`POST /api/ingest` also takes a company: send `X-Company` (URL-encoded) and the file goes in a folder named after the company, inside a "Website forms" source. If a folder for that company already exists (for example from email), it is used, so all of a company's documents sit together. `X-Source-Label` sets the text shown in the admin Source column. Files get the same content checks as email attachments (a `.pdf` must really be a PDF).

The website side is `netlify/functions/submission-created.mjs` in the site: Netlify runs it on every form submission. It stores the form answers as a text document plus any uploaded bill or schedule. Set `DOCS_URL` and `DOCS_INGEST_TOKEN` (the `INGEST_TOKEN` from Render) in Netlify's environment variables.

## WhatsApp

Businesses send documents or photos to your WhatsApp Business number (Meta's WhatsApp Cloud API) and they arrive here, administrator-only, in a "WhatsApp" source.

Set three variables on Render (the endpoint stays off until all three exist):

- `WHATSAPP_VERIFY_TOKEN` – any long random text (16+ characters). You type the same text into Meta when adding the webhook.
- `WHATSAPP_APP_SECRET` – the app secret of your Meta app. Every message is checked against it, so only Meta can post here.
- `WHATSAPP_ACCESS_TOKEN` – a permanent token from a Meta system user with WhatsApp access. It is used to download the files.

In Meta (developers.facebook.com, your app, WhatsApp, Configuration) set the Callback URL to `https://<your site>/api/whatsapp`, enter the verify token, and subscribe to **messages**.

Filing: the file goes in the folder whose name appears in the document, the caption, or a text the sender wrote in the previous 15 minutes (for example "this is for Acme Ltd"). Otherwise a folder is made from their WhatsApp name (or number) and later documents from that number go there. Only documents and photos are stored (same type and content checks as email); voice notes, video and stickers are ignored. Nothing is sent back to the sender.

## Microsoft 365 / Outlook mailboxes

Microsoft no longer allows password sign-in (IMAP) for Microsoft 365 mailboxes, so the app reads one through Microsoft Graph with an Azure app registration (`graph.js`). It works like the Gmail reader: documents and zips are checked, filed by company, deduplicated, and shown as administrator-only under the mailbox name.

Settings on Render (the reader stays off unless the first four exist):

- `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET` – from the app registration (Entra ID, App registrations). The app needs the **Mail.Read** application permission with admin consent.
- `MS_MAILBOX` – e.g. `business@servingfoxes.co.uk`
- `MS_FOLDER` – optional, default `Send to Documents` (a mail folder in that mailbox). `Inbox` reads everything that arrives from then on.

Mail.Read lets the app read every mailbox in the organisation unless it is restricted. Restrict it to this one mailbox with an Exchange Online Application Access Policy. A mailbox set in `MS_MAILBOX` is not also tried over IMAP, so its `MAIL_n_PASSWORD` can be removed.

### Signing in as the mailbox owner (no administrator approval)

If nobody in the organisation can grant the organisation-wide permission above (for example the tenant is managed by a reseller), leave `MS_CLIENT_SECRET` out. The reader then signs in as the mailbox owner instead:

- In the Azure app registration: **Authentication > Allow public client flows = Yes**, and add the **delegated** Microsoft Graph permission **Mail.Read** (and `offline_access`). Settings on Render: `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_MAILBOX` (and optionally `MS_FOLDER`).
- Sign in once: administrator > **Mailbox sign-in** > **Sign in**. The page shows a short code. Open microsoft.com/devicelogin, type the code, sign in as the mailbox and press Accept. The page updates by itself.
- It only has read-only access to that one mailbox. The sign-in (a refresh token) is stored encrypted in the database using a key derived from `SESSION_SECRET`; changing `SESSION_SECRET` means signing in again.
- Signing in as any other account is refused and nothing is stored. **Disconnect** removes the stored sign-in.
- Microsoft ends the sign-in after about 90 days without use, or when the password is changed or sessions are revoked. The button then shows "needed" and the log says the sign-in expired; sign in again.
- If the tenant does not let users approve apps themselves, Microsoft shows a message asking for administrator approval. In that case the organisation-wide route above is the only option.
