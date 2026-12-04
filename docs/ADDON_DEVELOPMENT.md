# GlassExpense Addon Development & Publishing Guide

GlassExpense supports **Odoo-style modular addons**: vertical apps that live inside your GlassExpense instance, share its single SQLite database and zero-knowledge E2EE vault, **and** install on mobile devices as their own standalone PWAs at `/apps/<addon-id>`.

---

## 1. Addon Directory Layout

```text
my-addon/
├── ge-addon.json           # Required manifest
├── dist/
│   ├── client/
│   │   └── index.js        # Required ESM browser entry
│   └── server/
│       └── index.js        # Optional Express router mounted at /api/addons/<id>/*
└── assets/
    ├── icon-192.png        # Optional PWA icons
    └── icon-512.png
```

### `ge-addon.json` Manifest
```json
{
  "id": "automotive",
  "name": "GE Automotive",
  "shortName": "GE Auto",
  "version": "1.0.0",
  "description": "Mobile technician PWA for VIN/plate OCR, job photos, mileage, and fleet tracking.",
  "routePrefix": "/apps/automotive",
  "pwa": {
    "themeColor": "#0f172a",
    "backgroundColor": "#0f172a",
    "icons": ["assets/icon-192.png", "assets/icon-512.png"]
  },
  "entry": {
    "client": "dist/client/index.js",
    "server": "dist/server/index.js"
  },
  "permissions": [
    "jobs:read",
    "jobs:write_intake",
    "jobs:attachments",
    "expenses:write",
    "invoices:draft",
    "app_records:read_write",
    "tax:provide_mileage"
  ]
}
```

---

## 2. Client Entry (`dist/client/index.js`)

GlassExpense loads your client entry dynamically via native browser ESM `import()`. To avoid bundling a second copy of React, GlassExpense exposes its React runtime on `window.__GE_ADDON_RUNTIME__.React`:

```js
const React = window.__GE_ADDON_RUNTIME__.React;

export function register(sdk, hooks) {
  // Optional: inject a panel into GE's main Job Detail view
  hooks.registerJobTab({
    id: 'summary',
    label: 'My Addon Summary',
    render: ({ job }) => React.createElement('div', null, `Hello from addon on ${job.title}`),
  });

  // Optional: contribute annual business miles into GE's Tax Center
  hooks.registerTaxProvider(async (taxYear, sdk) => {
    return { businessMiles: 0 };
  });
}

export function App({ sdk, addon, subpath }) {
  return React.createElement('div', { className: 'min-h-screen bg-[#121317] text-white p-6' },
    React.createElement('h1', { className: 'text-2xl font-bold' }, addon.name)
  );
}
```

### What `sdk` (`GeAddonSdk`) gives you (all E2EE-native)
- `sdk.host` — `{ name: 'GlassExpense', homeUrl: '/dashboard', iconUrl: '/icon-192.png' }` (use for the standard "Back to GlassExpense" header button below).
- `sdk.jobs.list()` / `sdk.jobs.get(jobId)` / `sdk.jobs.updateIntake(jobId, { vehicle, fields })` / `sdk.jobs.appendEstimateItems(jobId, items)`
- `sdk.attachments.list(jobId)` / `upload(jobId, file, opts)` / `downloadBlobUrl(jobId, att)` / `remove(jobId, attId)`
- `sdk.records.list(scopeType, scopeId, recordType?)` / `put({ scopeType, scopeId, recordType, data })` / `remove(id)` — stores encrypted JSON in `app_records` under `jobKey` (`job`), `orgKey` (`org`), or `udk` (`user`).
- `sdk.expenses.create(jobId, { amount, description, entry_type, date, receiptFile })`
- `sdk.orgs.list()` / `listMembers(orgId)` / `listAssignments(orgId, jobId?)`
- `sdk.ai.getSettings()` / `sdk.ai.ocrTextLocal(file)` — access the user's BYOK AI profile from their encrypted vault and GlassExpense's bundled on-device `tesseract.js` worker.
- `sdk.addonFetch(subpath, { method, body })` — authenticated calls to your optional server router at `/api/addons/<id>/<subpath>`.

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

## 3. Optional Server Entry (`dist/server/index.js`)

Use an optional server router for external API proxies (e.g. NHTSA VIN decoder, self-hosted OpenStreetMap) so GlassExpense's strict `connect-src 'self'` CSP stays intact:

```js
export default function registerAddonRouter(router, { addonId }) {
  router.get('/ping', (_req, res) => {
    res.json({ ok: true, addonId });
  });
}
```
All routes under `/api/addons/<id>/*` are automatically protected by GlassExpense's JWT session authentication.

---

## 4. Two Ways to Install Addons

### Mode A: Local Development / Build-Time Repo
Point GlassExpense at one or more local addon directories in `.env`:
```env
GE_LOCAL_ADDONS=/path/to/GE-Automotive
```
Restart GlassExpense (`npm run dev` or `npm start`) — it automatically discovers `ge-addon.json`, serves `/apps/<id>/manifest.webmanifest`, and mounts `/addons/<id>/*` + `/api/addons/<id>/*`.

### Mode B: Prebuilt Runtime Releases (GitHub Releases — No Rebuild Needed)
1. In your addon repo, bundle `src/` into `dist/client/index.js` (marking `react` as external/mapped to `window.__GE_ADDON_RUNTIME__.React`) and optional `dist/server/index.js`.
2. Package a release archive:
   ```bash
   tar -czf my-addon-v1.0.0.tar.gz ge-addon.json dist/ assets/
   shasum -a 256 my-addon-v1.0.0.tar.gz
   ```
3. Upload `my-addon-v1.0.0.tar.gz` to a **GitHub Release**.
4. Install into any running GlassExpense instance either:
   - **In the UI:** `Settings → Apps & Addons → Install Prebuilt Addon` (paste the GitHub Release `.tar.gz` HTTPS URL + optional SHA-256), OR
   - **Via CLI:**
     ```bash
     npm run addon:install -- https://github.com/user/my-addon/releases/download/v1.0.0/my-addon-v1.0.0.tar.gz <optional-sha256>
     ```

---

## 5. Standalone Mobile PWA Behavior
Every enabled addon automatically gets its own Web App Manifest at `/apps/<id>/manifest.webmanifest` with `start_url: "/apps/<id>"`, `scope: "/apps/<id>"`, and `display: "standalone"`. Opening `/apps/<id>` on iOS Safari or Android Chrome and tapping **Add to Home Screen** installs it as its own dedicated app icon.

See a complete minimal working example in [`docs/examples/hello-addon/`](./examples/hello-addon/).
