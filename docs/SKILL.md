---
name: glassexpense-integration
description: Build GlassExpense addons (Odoo-style standalone PWAs mounted at /apps/<id>) and integrate external websites, automations, or AI agents with GlassExpense's Calendar API and Agent API (/api/agent/v1/*). Use whenever creating or modifying a GlassExpense addon, connecting a booking website/form, syncing external services, or working inside the GlassExpense E2EE architecture.
---

# GlassExpense — Addon & External Integration Skill

Concise, no-fluff technical reference for building **GlassExpense Addons** and plugging **external services/websites/agents** into GlassExpense (GE v2).

---

## 1. GlassExpense Architecture & Core Context

- **Stack:** React 19 + Vite 8 + Tailwind v4 (`src/`), Express 5 + Socket.IO 4 + SQLite (`better-sqlite3`, WAL mode) (`server/`), PWA (`vite-plugin-pwa` v2), Capacitor 9 Android.
- **Zero-Knowledge E2EE (v2):**
  - `password` → PBKDF2-SHA256 (600k) → `authKey` (server login) + `wrapKey` (device-only, unwraps Master Key `MK`).
  - `MK` (from 12-word BIP-39 phrase) seals: ECDH P-256 keypair, `calendarKey`, `UDK` (personal `user_blobs`: `tags`, `tax_settings`, `tax_mappings`, `w2_forms`, `invoice_template`, `invoice_packages`, `ai_settings`, `preferences`), `orgKey` (per org), and each owned `jobKey` (32-byte AES-256-GCM).
  - Server stores only opaque `v2.<base64(IV[12]||ct||tag[16])>` envelopes (`enc`) with strict AAD binding + minimal plaintext metadata (`id`, `created_by`, `org_id`, `is_archived`, `start_date`, `end_date`, timestamps).
  - **Browser-side computation:** Tax Center (Schedule C), Reports, Invoice numbering, and recurring subscriptions all run in the browser over decrypted data.
- **Data Modes & Organizations:**
  - **Jobs** (`mode: 'budget'`): Two-way income/invoices + expenses (billable customer work / projects).
  - **Expenses** (`mode: 'expense'` + optional `ledger_type`: `'general' | 'vehicle' | 'overhead' | 'subscriptions'`): Spending-only ledgers (service vehicles, shop overhead, subscriptions).
  - **Organizations (`orgs`, `org_members`, `org_keys`, `job_assignments`):** Technicians join an org once (`oi_...` invite + ECDH approval); owners/admins assign Jobs or specific Expense ledgers (per-ledger access control) by ECDH-wrapping `jobKey` without per-job invites.
- **Critical Invariants:**
  - **CSP (`connect-src 'self'`):** Browser code cannot call third-party APIs directly. External calls (VIN decoders, OSM, LLMs) MUST go through a server proxy (`/api/addons/<id>/*` or `/api/ai/*`).
  - **Invariant C6 (`JobBlob` parity):** Any new field added to `JobBlob` MUST be mirrored in `src/e2ee/store.ts`, `src/e2ee/handlers/jobs.ts`, `server/agent-core.ts`, and `src/e2ee/migration.ts`, or edits will silently drop it.

---

## 2. Which Integration Path to Use?

| Goal | Use | Why |
|---|---|---|
| Build a rich vertical app / mobile PWA (e.g. Automotive, HVAC, Fleet, Field Ops) | **GlassExpense Addon** (§3) | Runs inside GE's authenticated origin at `/apps/<id>` with direct access to E2EE `jobKey`/`orgKey`/`UDK`, `job_attachments`, `app_records`, Tax Center hooks, and its own standalone PWA manifest. |
| Push leads/bookings from a website, CRM, n8n, or AI agent into GE | **Agent API** (`/api/agent/v1/*`, §4.2) | Opt-in API key (`SERVER_WRAP_KEY`) creates/reads jobs, logs expenses, appends descriptions, and drafts/finalizes estimates over plain JSON. |
| Read booked date ranges on a public booking calendar | **Calendar API** (`/api/calendar/schedule`, §4.1) | Read-only default API key; dates are plaintext, titles decrypt locally with key's private half. |

---

## 3. Building & Publishing a GlassExpense Addon

### 3.1 Directory Layout & `ge-addon.json`
```text
my-addon/
├── ge-addon.json           # Required manifest
├── dist/
│   ├── client/index.js     # Required ESM browser bundle
│   └── server/index.js     # Optional Express router -> /api/addons/<id>/*
└── assets/                 # Optional PWA icons (SVG or PNG)
```

```json
{
  "id": "automotive",
  "name": "GE Automotive",
  "shortName": "GE Auto",
  "version": "1.0.0",
  "repository": "owner/my-addon",
  "description": "Mobile technician PWA.",
  "minGeVersion": "2.1.0",
  "routePrefix": "/apps/automotive",
  "pwa": {
    "themeColor": "#e7effb",
    "backgroundColor": "#e7effb",
    "icons": [
      { "src": "assets/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
      { "src": "assets/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" }
    ]
  },
  "entry": {
    "client": "dist/client/index.js",
    "server": "dist/server/index.js"
  },
  "permissions": ["jobs:read", "jobs:write_intake", "jobs:attachments", "expenses:write", "invoices:draft", "app_records:read_write", "tax:provide_mileage", "ai:vision"]
}
```
- `id`: `^[a-z0-9][a-z0-9_-]{0,31}$` · `routePrefix`: must start with `/apps/`.
- Express dynamically serves `/apps/<id>/manifest.webmanifest` (`display: "standalone"`, `start_url: "/apps/<id>"`, `scope: "/apps/<id>"`) and statically serves ONLY `dist/client/*`, `assets/*`, and `entry.client` under `/addons/<id>/*` (`server/` and `dist/server/` return `403`).

### 3.2 Client Bundle & Shared React Runtime (Mandatory)
GE loads `dist/client/index.js` via dynamic browser `import()`. **NEVER bundle a second copy of React**—map `react` to `globalThis.__GE_ADDON_RUNTIME__.React` in your esbuild config:

```js
// esbuild plugin for client bundle
const geReactPlugin = {
  name: 'ge-shared-react',
  setup(build) {
    build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'ge-react' }));
    build.onLoad({ filter: /.*/, namespace: 'ge-react' }, () => ({
      contents: `
        const R = globalThis.__GE_ADDON_RUNTIME__?.React;
        export default R;
        export const { useState, useEffect, useMemo, useCallback, useRef, Fragment, createElement } = R;
      `,
      loader: 'js',
    }));
  },
};
```

### 3.3 Client Exports & `GeAddonSdk`
Export `App` (required) and `register` (optional) from `dist/client/index.js`:

```tsx
export function register(sdk, hooks) {
  // 1. Inject a panel into GE's main Job Detail view
  hooks.registerJobTab({
    id: 'my-panel',
    label: 'My Addon',
    match: (job) => job.mode === 'budget',
    render: ({ job, sdk, onJobUpdated }) => <div>...</div>,
  });

  // 2. Feed annual business miles + per-vehicle business-use % into GE Tax Center
  hooks.registerTaxProvider(async (taxYear, taxSdk) => ({
    businessMiles: 1240.5,
    vehicles: [{ id: 'v1', name: 'Truck #1', businessMiles: 1240.5, businessUsePct: 100, linkedJobId: 'ge-expense-job-id' }],
  }));
}

export function App({ sdk, addon, subpath }) { /* Standalone mobile PWA UI */ }
```

**`GeAddonSdk` Surface (all E2EE-native):**
- `sdk.host`: `{ name: 'GlassExpense', homeUrl: '/dashboard', iconUrl: '/icon-192.png' }`
- `sdk.user`: `{ id, username }`
- `sdk.jobs`: `list()`, `get(jobId)`, `updateIntake(jobId, { vehicle?, fields? })`, `appendEstimateItems(jobId, [{ description, quantity, unitPrice, kind? }])`
- `sdk.attachments`: `list(jobId, { appOnly? })`, `upload(jobId, file, { category?, caption?, filename? })`, `downloadBlobUrl(jobId, att)`, `remove(jobId, attId)` *(encrypted with `jobKey`)*
- `sdk.records`: `list<T>(scopeType, scopeId, recordType?)`, `put<T>({ id?, scopeType, scopeId, recordType, data })`, `remove(id)`
  - `scopeType`: `'job'` (encrypted with `jobKey`), `'org'` (encrypted with `orgKey`), `'user'` (encrypted with `UDK`). Zero GE SQLite schema changes needed!
- `sdk.expenses`: `create(jobId, { amount, description, entry_type?, date?, tagIds?, receiptFile? })` *(encrypts receipt with `jobKey`)*
- `sdk.orgs`: `list()`, `listMembers(orgId)`, `listAssignments(orgId, jobId?)`
- `sdk.ai`: `getSettings()` (BYOK AI config from encrypted vault), `ocrTextLocal(file)` (bundled `/vendor/tesseract/` worker)
- `sdk.addonFetch<T>(subpath, { method?, body? })`: authenticated fetch to `/api/addons/<id>/<subpath>`

**Standard "Back to GlassExpense" Header Button (Convention for All Addons):**
Always place the actual GlassExpense icon (`sdk.host.iconUrl` → `sdk.host.homeUrl`) in the top-right header bar:
```tsx
<a href={sdk.host?.homeUrl || '/dashboard'} title={`Back to ${sdk.host?.name || 'GlassExpense'}`} aria-label="Back to GlassExpense">
  <img src={sdk.host?.iconUrl || '/icon-192.png'} alt="GlassExpense" style={{ width: 20, height: 20, borderRadius: 6, display: 'block' }} />
</a>
```

### 3.4 Optional Server Router (`dist/server/index.js`)
Mounted automatically at `/api/addons/<id>/*` behind `authenticateToken` + `requireSession` (JWT required):
```ts
export default function registerAddonRouter(router, { db, addonId, addonDir }) {
  router.get('/ping', (_req, res) => res.json({ ok: true, addonId }));
}
```
Use this for any outbound HTTP calls (e.g. NHTSA VIN API, self-hosted OSM/OSRM/Photon, AI Vision) so GE's strict CSP stays intact.

### 3.5 Dual Distribution: Local Dev vs. Prebuilt GitHub Releases
- **Mode A (Dev / Source):** Set `GE_LOCAL_ADDONS=/abs/path/to/my-addon` in `glassexpense/.env` (comma-separated for multiple) or clone into `glassexpense/addons/<id>/`. Run `npm run build` in the addon repo.
- **Mode B (Prebuilt Runtime — Odoo Style, No GE Rebuild):**
  1. Package `ge-addon.json`, `dist/`, and `assets/` into `<name>-v<ver>.tar.gz` + `.sha256` (automate via GitHub Actions on `v*` tags).
  2. Install in GE via **Settings → Apps & Addons → Install Prebuilt Addon** (HTTPS URL + optional SHA-256) or CLI: `npm run addon:install -- <https-tarball-url> [sha256]`.
  3. GE extracts safely into `DATA_DIR/addons/<id>/` and mounts immediately.

---

## 4. External Service & Automation API

### 4.1 API Key Anatomy (CRITICAL)
Keys created in **Settings → API Keys** have two halves separated by a dot:
```text
ge_<authPart>.<decryptPart>
```
- **ALWAYS send ONLY the public half before the dot** (`key.split('.')[0]`) in header `x-api-key`. Sending the full key returns `400`.
- Default keys are **Calendar-only** (`GET /api/calendar/schedule`, returns `403` everywhere else).
  - Response: `{ version: 2, wrapped_calendar_key, jobs: [{ id, start_date, end_date, title /* encrypted */ }] }`.
  - Dates are plaintext (use directly to block dates on a booking picker); decrypt `title` locally using `<decryptPart>` (HKDF `"glassexpense/apikey-calendar/v2"` → unwrap `calendarKey` → AES-256-GCM decrypt with AAD `calendar-title|<jobId>`).

### 4.2 Opt-In Agent API (`/api/agent/v1/*`)
Requires `SERVER_WRAP_KEY` (32-byte base64) on the GE server + **Agent access** enabled on the key (`read` or `write`, `selected jobs` or `all_jobs`, optional `invoices: none|read|draft|finalize`, optional `research`). Rate limit: **120 req/min per key**.

| Method & Path | Scope | Purpose / Key Rules |
|---|---|---|
| `GET /api/agent/v1/me` | any | Key scope, job count, user, invoice permission |
| `GET /api/agent/v1/jobs?include_archived=true` | `read` | Decrypted covered jobs + `total_income`, `total_expenses`, `net`, `entry_count` |
| `GET /api/agent/v1/jobs/:id` | `read` | Single job including normalized `intake` |
| `POST /api/agent/v1/jobs` | `write` | Create job (`201`, or `200` + `duplicate: true` on repeated `external_ref`) |
| `POST /api/agent/v1/jobs/:id/description` | `write` | **Append-only** `{ append: "..." }` (max 100k chars total; idempotent) |
| `GET /api/agent/v1/jobs/:id/expenses` | `read` | Query `?from=&to=&type=&limit=&offset=` (limit ≤ 1000) |
| `POST /api/agent/v1/jobs/:id/expenses` | `write` | Single `{ amount, description?, entry_type?, date?, id? }` or `{ items: [...] }` (max 100; UUID `id` = idempotent) |
| `GET /api/agent/v1/jobs/:id/invoices` | `invoices: read` | Decrypted estimates/invoices for owned covered job |
| `POST /api/agent/v1/jobs/:id/invoices` | `invoices: draft` | Create Estimate (`docType: "estimate"` forced; idempotent per job / `external_ref`) |
| `PUT /api/agent/v1/invoices/:id` | `invoices: draft` | Edit unconfirmed estimate (`expected_rev` CAS; `409` if final or stale) |
| `POST /api/agent/v1/invoices/:id/confirm` | `invoices: finalize` | Turn estimate into Final Invoice (`{ note? }`; `409` if already final) |

**Structured Intake Payload (`POST /api/agent/v1/jobs` — Works for Any Trade):**
```json
{
  "external_ref": "unique-submission-uuid",
  "title": "Auto: 2020 Ford F-150 - Jane Doe",
  "mode": "budget",
  "start_date": "2026-12-10",
  "end_date": "2026-12-10",
  "client_name": "Jane Doe",
  "client_email": "jane@example.com",
  "client_phone": "555-010-0199",
  "client_address": "123 Main St, Roanoke, VA 24019",
  "vehicle": { "year": 2020, "make": "Ford", "model": "F-150", "engine": "3.5L V6", "vin": "optional" },
  "fields": { "license_plate": "VA-1234", "mileage": "84200" },
  "services": ["Brakes & Rotors", "Diagnostics & OBD-II Scanning"],
  "parts_policy": "own-parts",
  "symptoms": "Front brake squeal",
  "preferred": { "start": "2026-12-10", "end": "2026-12-10", "window": "Morning (8 AM - 12 PM)" },
  "quote": { "hourly_rate": 55, "base_fee": 45, "variables": { "tax_rate": 0, "rush_fee": 0 } }
}
```
- **Field naming rules:** `fields.<name>` matches `^[a-z][a-z0-9_]{0,30}$` (max 30 fields, ≤ 200 chars each; maps automatically into Invoicing 2.0 Detail Field Presets). `quote.variables.<name>` matches `^[a-z][a-z0-9_]{0,40}$` (numbers `0..1,000,000`; `tax_rate` sets sales-tax %, others bind to linked Fees). `external_ref` matches `^[\w.:-]{1,100}$`.
- **Explicit Agent Restrictions (by design):** Agents CANNOT delete anything, edit existing job fields (append-only description), upload/download receipts, assign tags, read/write `user_blobs` (tax/W-2/AI keys), manage orgs/members, record payments, or send invoice emails.
- **Browser Handoff:** When the owner next opens GE in a browser, GE automatically claims agent-created job keys (re-seals under `MK`), tops up `all_jobs` keys, assigns missing invoice numbers, and drafts an Estimate if auto-draft is enabled.

---

## 5. Quick Pitfalls Checklist

1. **Always strip the API key after `.`** (`key.split('.')[0]`) before setting `x-api-key`.
2. **Never call external hosts from browser addon code** — proxy through `dist/server/index.js` (`/api/addons/<id>/*`) to respect Helmet's `connect-src 'self'` CSP.
3. **Never bundle React in an addon client build** — alias `react` to `window.__GE_ADDON_RUNTIME__.React`.
4. **Always scope addon CSS** (e.g. `.my-addon-root`) so styles never leak into GlassExpense Core.
5. **Preserve Invariant C6** if ever modifying `JobBlob` in GE Core (`store.ts`, `handlers/jobs.ts`, `agent-core.ts`, `migration.ts`) and keep `/api/agent/v1/jobs/:id`'s external response keys backward-compatible.
6. **Always include PNG icons (`192x192` and `512x512`) in `pwa.icons`** — GlassExpense dynamically rewrites `<head>` (`manifest`, `apple-mobile-web-app-title`, `apple-touch-icon`, `theme-color`) for every `/apps/<id>` route, and iOS Safari requires PNGs (it ignores SVGs for Home Screen tiles).
7. **Never run `npm audit fix --force`** in `glassexpense` (it downgrades `vite-plugin-pwa` and `socket.io-client`).
