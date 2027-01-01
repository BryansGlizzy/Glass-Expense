# GlassExpense Addon Development & Publishing Guide

GlassExpense supports **Odoo-style modular addons**: vertical apps that live inside your GlassExpense instance, share its single SQLite database and zero-knowledge E2EE vault, **and** install on mobile devices as their own standalone PWAs at `/apps/<addon-id>`.

---

## 1. Addon Directory Layout

```text
my-addon/
├── ge-addon.json           # Required manifest (set "sandbox": 2)
├── dist/
│   └── client/
│       └── index.js        # Required self-contained ESM browser bundle (React bundled in)
└── assets/
    ├── icon-192.png        # Required PNG icons for iOS & Android Home Screen install
    ├── icon-512.png
    └── icon.svg            # Optional vector icon for browser tabs / favicons
```

> **Reference Template:** See [GE-Automotive](https://github.com/BryansGlizzy/GE-Automotive) for a complete, production-tested `sandbox: 2` addon template covering permissions, declarative proxies, E2EE attachments, host-proxied geolocation, and automated GitHub Release packaging.

### `ge-addon.json` Manifest (Sandboxed v2 — Recommended)
```json
{
  "id": "automotive",
  "name": "GE Automotive",
  "shortName": "GE Auto",
  "version": "0.2.0",
  "sandbox": 2,
  "repository": "owner/my-addon",
  "description": "Mobile technician PWA for VIN/plate OCR, job photos, mileage, and fleet tracking.",
  "routePrefix": "/apps/automotive",
  "pwa": {
    "themeColor": "#0f172a",
    "backgroundColor": "#0f172a",
    "description": "Mobile technician PWA for VIN/plate OCR, job photos, mileage, and fleet tracking.",
    "icons": [
      { "src": "assets/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
      { "src": "assets/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
      { "src": "assets/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "maskable" },
      { "src": "assets/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
    ]
  },
  "entry": {
    "client": "dist/client/index.js"
  },
  "proxies": {
    "nhtsa": {
      "baseUrl": "https://vpic.nhtsa.dot.gov/api",
      "methods": ["GET"],
      "cacheTtlSec": 86400
    }
  },
  "permissions": [
    "jobs:read",
    "jobs:write_intake",
    "jobs:attachments",
    "expenses:write",
    "invoices:draft",
    "app_records:read_write",
    "tax:provide_mileage",
    "ai:vision",
    "camera",
    "geolocation"
  ]
}
```

---

## 2. Client Entry (`dist/client/index.js`) & Opaque-Origin Sandbox (`sandbox: 2`)

Modern v2 addons run inside a dedicated HTTP-served opaque-origin iframe (`GET /addons/__sandbox__`, `<iframe sandbox="allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox">`) with its own strict SHA-256 `Content-Security-Policy` header (`script-src 'sha256-...' blob:; connect-src 'none'; frame-ancestors 'self'`). Addons **never** touch GlassExpense's `localStorage`, `sessionStorage`, `master_key`, `token`, or `ai_api_key`. All SDK calls traverse a permission-enforced `postMessage` RPC bridge (with zero-copy `ArrayBuffer` transfers for photos/files).

Bundle React (or Preact/vanilla JS) into `dist/client/index.js` and export `mount(container, { sdk, addon, subpath })`:

```js
import React from 'react';
import { createRoot } from 'react-dom/client';

export function App({ sdk, addon }) {
  return React.createElement('div', { style: { padding: 24 } }, `Hello from ${addon.name}`);
}

export function mount(container, { sdk, addon, subpath }) {
  const root = createRoot(container);
  root.render(React.createElement(App, { sdk, addon, subpath }));
  return () => root.unmount();
}
```

### What `sdk` (`GeAddonSdk`) gives you (all E2EE-native & permission-enforced)
- `sdk.host` — `{ name: 'GlassExpense', homeUrl: '/dashboard', iconUrl, addonIconUrl }` — both `iconUrl` and `addonIconUrl` are pre-inlined as `data:` URLs by the host so they render reliably inside opaque-origin iframes even offline; links starting with `/` are intercepted by the sandbox bridge to navigate back cleanly.
- `sdk.jobs.list()` / `sdk.jobs.get(jobId)` / `sdk.jobs.updateIntake(jobId, { vehicle, fields })` / `sdk.jobs.appendEstimateItems(jobId, items)` / `sdk.jobs.setAddonCard(jobId, card)` — `setAddonCard` writes a declarative encrypted summary card rendered natively by GlassExpense on the Job Detail page (zero untrusted JS executed on Job pages).
- `sdk.attachments.list(jobId)` / `upload(jobId, file, opts)` / `downloadBlobUrl(jobId, att)` / `remove(jobId, attId)` — image attachments are surfaced automatically in GlassExpense's **Assets**, **Job Media**, and **Invoicing 2.0** PDF exports.
- `sdk.records.list(scopeType, scopeId, recordType?)` / `put({ scopeType, scopeId, recordType, data })` / `remove(id)` — stores encrypted JSON in `app_records` scoped strictly to your `addonId`.
- `sdk.expenses.create(jobId, { amount, description, entry_type, date, receiptFile })`
- `sdk.orgs.list()` / `listMembers(orgId)` / `listAssignments(orgId, jobId?)`
- `sdk.ai.getSettings()` / `sdk.ai.vision({ image, prompt, json })` / `sdk.ai.ocrTextLocal(file)` — `sdk.ai.vision()` runs multimodal AI through GlassExpense's host relay so sandboxed addons **never see the user's raw `ai_api_key`**; `ocrTextLocal()` runs GlassExpense's shared self-hosted `tesseract.js` worker.
- `sdk.tax.setContribution(taxYear, { businessMiles, vehicles })` — writes a declarative encrypted tax summary read natively by Tax Center (persists even if the addon is later disabled).
- `sdk.location.getCurrentPosition({ enableHighAccuracy?, timeout?, maximumAge? })` — runs Geolocation on the top-level host origin (gated by `geolocation` / `tax:provide_mileage`) so iOS Safari site permissions work inside the opaque-origin iframe.
- `sdk.proxyFetch(proxyName, subpath, { method, query, body, overrideBaseUrl })` / `sdk.getProxyEnv()` — calls external APIs declared in `manifest.proxies` through GlassExpense's SSRF-guarded server proxy.

### Standard Navigation Convention: "Back to GlassExpense" Header Button
All GlassExpense addons should place a **Back to GlassExpense** button in their top-right header bar using the actual GlassExpense app icon (`sdk.host.iconUrl`, i.e. `/icon-192.png`) linking to `sdk.host.homeUrl` (`/dashboard`). This gives users a consistent, recognizable way to jump back to GlassExpense from any standalone addon PWA:

```tsx
<a
  href={sdk.host?.homeUrl || '/dashboard'}
  title={`Back to ${sdk.host?.name || 'GlassExpense'}`}
  aria-label={`Back to ${sdk.host?.name || 'GlassExpense'}`}
>
  <img
    src={sdk.host?.iconUrl || '/icon-192.png'}
    alt="GlassExpense"
    style={{ width: 20, height: 20, borderRadius: 6, display: 'block' }}
  />
</a>
```

---

## 3. Declarative Proxies vs. Legacy Server Entry

**Prefer `manifest.proxies` (Zero Server Code):** Most addons only need outbound HTTP proxies (e.g. NHTSA VIN decoder, self-hosted OSRM/Photon). Declaring them in `ge-addon.json` requires zero Node.js server code, enforces GlassExpense's SSRF guard + `ADDON_ALLOWED_LOCAL_HOSTS`, and makes your addon installable as a **per-user sandboxed addon** (by users granted custom-addon permission in Admin Portal).

**Legacy `dist/server/index.js` (Admin-Only Opt-In):** Arbitrary server JS is **disabled by default** (`ADDON_ALLOW_SERVER_CODE=true` required in `.env`), blocked on all per-user installs, and never receives the SQLite `db` handle.

---

## 4. Two Ways to Install Addons

### Mode A: Local Development / Build-Time Repo
Point GlassExpense at one or more local addon directories in `.env`:
```env
GE_LOCAL_ADDONS=/path/to/GE-Automotive
```
Restart GlassExpense (`npm run dev` or `npm start`) — it automatically discovers `ge-addon.json`, serves `/apps/<id>/manifest.webmanifest`, and mounts `/addons/<id>/*` + `/api/addons/<id>/*`.

### Mode B: Prebuilt Runtime Releases (GitHub Releases — No Rebuild Needed)
1. In your addon repo, bundle `src/` (including React/UI dependencies) into a self-contained ESM `dist/client/index.js` (`sandbox: 2`, zero server code).
2. Package a release archive (tarball safety checks reject symlinks/hardlinks/devices):
   ```bash
   tar -czf my-addon-v1.0.0.tar.gz ge-addon.json dist/client/ assets/
   shasum -a 256 my-addon-v1.0.0.tar.gz
   ```
3. Upload `my-addon-v1.0.0.tar.gz` (and optional `my-addon-v1.0.0.tar.gz.sha256`) to a **GitHub Release**.
4. Install into any running GlassExpense instance either:
   - **In the UI:** `Settings → Apps & Addons → Install Prebuilt Addon` — paste either `owner/repo` (resolves the latest GitHub Release & `.sha256` automatically) or a direct `.tar.gz` HTTPS URL, OR
   - **Via CLI:**
     ```bash
     npm run addon:install -- https://github.com/user/my-addon/releases/download/v1.0.0/my-addon-v1.0.0.tar.gz <optional-sha256>
     ```
5. **1-Click In-App Updates:** When `repository` (`"owner/repo"`) is set in `ge-addon.json` — or inferred automatically from a GitHub Release install URL — admins can click **Check Updates** in `Settings → Apps & Addons` to query GitHub Releases (`GET /api/v2/addons/updates`) and apply newer releases in one click (`POST /api/v2/addons/:id/update`) with automatic `.sha256` verification and hot reload. (Set `GITHUB_TOKEN` in `.env` if updating from private repos.)
   - **Release Checklist (Required for Agents & Contributors):** Pushing to `main` alone does **not** publish a new release bundle for 1-click updates. Whenever shipping addon changes (e.g. `GE-Automotive`), always:
     1. Bump `"version"` in both `ge-addon.json` and `package.json`.
     2. Run `npm run lint && npm run package:release` locally to confirm the bundle & checksum build cleanly (remove the local `.tar.gz`/`.sha256` before committing).
     3. Push `main` and push a matching annotated `vX.Y.Z` tag (`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`) to trigger `.github/workflows/release.yml`.
     4. Verify the GitHub Actions workflow completes and attaches both `<id>-vX.Y.Z.tar.gz` and `<id>-vX.Y.Z.tar.gz.sha256` to the GitHub Release (`gh run watch` + `gh release view vX.Y.Z --json tagName,assets`).

---

## 5. Standalone Mobile PWA Behavior (iOS Safari & Android Chrome)

GlassExpense handles standalone subpath PWA installation **dynamically for every enabled addon** — you do not need a separate subdomain or any changes in GlassExpense Core.

### What GlassExpense Does Automatically
1. **Dynamic Web App Manifest:** Serves `/apps/<id>/manifest.webmanifest` with `id`, `start_url`, and `scope` set to your addon's `routePrefix` (`/apps/<id>`), `display: "standalone"`, and your `pwa` metadata/icons.
2. **Server-Side `<head>` Injection (Critical for iOS Safari):** When a browser loads `/apps/<id>` (or any subpath under it), Express rewrites the HTML `<head>` before sending it — replacing `<title>`, `<meta name="description">`, `<meta name="theme-color">`, `<meta name="apple-mobile-web-app-title">`, `<link rel="manifest">`, `<link rel="icon">`, and `<link rel="apple-touch-icon">` with your addon's values. (iOS Safari ignores JS-mutated manifest/icon tags, so server-side rewriting is what makes **Share → Add to Home Screen** install your addon instead of GlassExpense.)
3. **Service Worker Bypass & Full-Page Launch:** GlassExpense's Workbox service worker excludes `/^\/apps\//` from `navigateFallback`, and the Installed Apps launcher uses full-page `<a href="/apps/<id>">` links so iOS Safari always receives your addon's rewritten `<head>` on first open.

### Developer Checklist for Clean iOS & Android Installs
- **Provide PNG icons (`192x192` and `512x512`) in `assets/`:** iOS Safari **ignores SVG files** for `apple-touch-icon` and Home Screen tiles. Always include both `assets/icon-192.png` and `assets/icon-512.png` in `pwa.icons` (you may also include an SVG for desktop favicons). If no PNG is declared, GlassExpense falls back to `/icon-192.png`.
- **Declare both `any` and `maskable` icon entries:** Android uses `maskable` for adaptive squircle/circle crops; keep your icon artwork centered within the inner ~75–80% safe zone.
- **Set a concise `shortName` (≤ 12 characters):** Used as `apple-mobile-web-app-title` and the Home Screen label under the icon (e.g. `"GE Auto"`).
- **Set `pwa.themeColor` and `pwa.backgroundColor`:** Controls the mobile status bar and splash screen background.
- **Include `assets/` in release tarballs:** Make sure your packaging command includes `assets/` alongside `ge-addon.json` and `dist/` (`tar -czf my-addon.tar.gz ge-addon.json dist/ assets/`). Only paths under `dist/client/` and `assets/` are served publicly at `/addons/<id>/*`.

### Production Pitfalls to Avoid in Standalone Addon PWAs
1. **Never call `window.open(blobUrl, '_blank')` after an `await`:** iOS Safari and standalone PWAs silently block popups triggered asynchronously (e.g., after decrypting a receipt or photo). Always render decrypted blobs in an in-app lightbox/modal with explicit user-tapped **Save** (`download`) and **Open** (`target="_blank"`) links.
2. **Always use `sdk.ai.ocrTextLocal(file)` instead of bundling or configuring `tesseract.js` directly:** GlassExpense self-hosts the WASM core at `/vendor/tesseract/core` and gzipped language data at `/vendor/tesseract/lang`. Resize large mobile camera captures to JPEG (≤ 1600px) before passing them to `ocrTextLocal()`, and check `sdk.ai.getSettings()?.use_on_device_ai` so local-only users never hit cloud vision endpoints.
3. **Never create bare estimates or overwrite `job.intake` with empty objects:** Always go through `sdk.jobs.updateIntake()` and `sdk.jobs.appendEstimateItems()`, which preserve parsed notes (`resolveJobIntake`) and apply the user's Invoicing 2.0 settings (shop profile, fees, detail presets, terms).
4. **Vault persistence across PWA hops:** GlassExpense persists the unlocked vault key across tabs and standalone addon launches for a user-configurable duration (default **24 hours**, adjustable in **Settings → User Account → Vault & Login Session Timeout**). Addons do not need to manage vault keys or re-prompt for passwords.
5. **Geolocation & reverse geocoding:** Always call `sdk.location.getCurrentPosition({ enableHighAccuracy: false })` instead of raw `navigator.geolocation` (iOS Safari blocks `navigator.geolocation` inside opaque-origin iframes), and route reverse geocoding through declared `manifest.proxies` via `sdk.proxyFetch(...)` so GlassExpense's strict `connect-src 'none'` sandbox CSP remains intact.
6. **Icons inside opaque-origin iframes:** Always render `sdk.host.iconUrl` and `sdk.host.addonIconUrl` (pre-inlined as `data:` URLs by the host bridge) rather than hardcoding relative `/icon-192.png` or `/addons/...` paths.

---

## 6. Recurring Customers & Saved Assets (`sdk.customers`)

Sandboxed addons can read and enrich recurring Customer profiles, their saved trade assets ("Subjects" — e.g. a Customer's Garage of Vehicles, Properties, or Equipment), and cross-job **Service History** while preserving GlassExpense's E2EE model.

### Permissions
Declare in `ge-addon.json`:
```json
"permissions": ["jobs:read", "jobs:write", "customers:read", "customers:write"]
```

### Tenant & Job-Scoped Access
- Customers and Subjects are owned by the account owner (`owner_id`).
- When a job is linked to a Customer (`sdk.customers.linkJob(jobId, customerId, subjectIds)`), GlassExpense wraps **only that Customer's key** under the job's key (`job_customer_access`). Assigned technicians can call `sdk.customers.getForJob(jobId)` and `sdk.customers.upsertSubject(...)` for that job's customer without accessing unrelated customers.

### Available `sdk.customers` Methods
- `sdk.customers.list(query?)` — List/search owner's customers (with saved `subjects[]`).
- `sdk.customers.get(customerId)` — Load a single Customer & their saved Subjects.
- `sdk.customers.getForJob(jobId)` — Load the Customer linked to a job (works for both owners and assigned technicians!).
- `sdk.customers.upsert(input)` — Create or update a Customer profile (owner).
- `sdk.customers.listSubjects(customerId, kind?)` — List saved Subjects (e.g. `'vehicle'`, `'property'`, `'equipment'`).
- `sdk.customers.upsertSubject(customerId, subject)` — Save or enrich a Subject (e.g. saving a scanned VIN, license plate, updated odometer, or a newly added 2nd vehicle straight to the Customer's Garage).
- `sdk.customers.linkJob(jobId, customerId, subjectIds?)` — Link a job & specific Subjects to a Customer.
- `sdk.customers.listJobHistory(customerId, subjectId?)` — Retrieve past service visits (date, title, services, mileage, stage, invoice total & payment status) for the customer or filtered to one specific vehicle/asset.

---

## 7. Reopening Archived Jobs ("Open as New Job")

When a user chooses **Open as New Job** on an archived job (`POST /api/jobs/:id/reopen`), GlassExpense keeps the archived job untouched and creates a brand-new blank job (0 expenses, 0 invoices, 0 photos, new sequential invoice number, and a fresh E2EE job key). To ensure addons like `GE-Automotive` and future trade addons work seamlessly on repeat visits without writing extra boilerplate, GlassExpense automatically carries forward:

- **Client & contact info:** `client_name`, `client_email`, `client_phone`, `client_address`, `job_rate`, `mode`, `ledger_type`, `invoice_tag`, and `org_id`.
- **Structured intake & addon-injected fields (`job.intake`):** `contact`, `location`, `vehicle`, `vehicles` (multi-vehicle), `fields` (any custom key-value data written via `sdk.jobs.updateIntake()`), and non-narrative `extra` fields. Visit-specific fields (`services`, `symptoms`, `preferred`, `quote`, `partsPolicy`, `externalRef`, and old `description`/AI notes) are cleared.
- **Declarative addon job cards (`_job_card`):** Any `_job_card` records written via `sdk.jobs.setAddonCard()` are decrypted and re-encrypted under the new job's key so addon summary cards appear immediately on the new Job page.
- **CRM Customer & Saved Subjects:** If the archived job is linked to a Customer via `sdk.customers.linkJob()`, the new job is automatically linked to the same Customer and saved Subjects so service history and asset garages stay connected.
- **Visit-scoped `app_records` stay blank:** Per-visit addon records (such as `job_status`, `job_timer`, `labor_log`, and `part_log`) are intentionally **not** copied so the new job starts fresh in the addon.

See a complete minimal working example in [`docs/examples/hello-addon/`](./examples/hello-addon/).
