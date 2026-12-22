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

Run locally: `npm install && npm start`. Production sign-in cookies need HTTPS.
