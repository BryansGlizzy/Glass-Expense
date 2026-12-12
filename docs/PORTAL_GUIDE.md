# GlassExpense Customer Portal & Recurring Customers Guide

This guide explains how to connect **any trade website, customer portal, or mobile app** (Next.js, React, Capacitor, React Native, Flutter, etc.) to GlassExpense as the central end-to-end encrypted data store for **Recurring Customers** and their **Saved Variables ("Subjects")** — such as Vehicles, Houses/Properties, Workplaces, Equipment, or Projects.

---

## 1. Core Concepts

| Concept | What it is |
|---|---|
| **Customer** | A recurring client belonging to a GlassExpense owner (`owner_id`), encrypted under a per-customer AES-256-GCM key (`HKDF(crmKey, customerId)`). Lookup by email/phone uses deterministic HMAC-SHA256 blind indexes so plaintext PII is never stored in SQLite. |
| **Saved Subject ("Variable")** | Any trade-specific asset attached to a Customer (`kind`: `vehicle`, `property`, `workplace`, `equipment`, `project`, `custom`) with arbitrary `fields` matching your Invoicing **Detail Field Presets** (e.g., `year`, `make`, `model`, `vin`, `mileage`, or `sqft`, `panel_amps`, `access_code`). |
| **Job-Scoped Sharing** | When a job is linked to a Customer (`job_customer_access`), only that job's Customer key is wrapped under `job_key`. Assigned technicians can view/enrich that job's Customer & Saved Subjects without ever accessing unrelated customers. |
| **Portal Access Levels** | Composable capability tiers configured per API key in **Settings → API Keys**: **Level 1** (Signup/Login, Profile, Saved Subjects, 1-Tap Bookings) or **Level 2** (+ Live Job Stage & Finalized Receipt/Invoice PDF downloads), or **Custom** subsets. |

---

## 2. Setting Up a Portal API Key in GlassExpense

1. Open **Settings → API Keys** in GlassExpense.
2. Enable **Agent access**.
3. Choose **Read + write** and **All jobs** (recommended for booking portals).
4. Under **Recurring Customers & Saved Assets (CRM)**, select **Read + Write**.
5. Under **Customer Portal Access Tier**, choose:
   - **Level 1**: `portal:auth`, `portal:profile`, `portal:subjects`, `portal:bookings`
   - **Level 2**: Level 1 + `portal:job_status`, `portal:documents` (finalized invoices & paid receipts PDFs)
   - **Custom**: pick any exact subset of capabilities.
6. Optional: **Auto-create customers on guest bookings**:
   - **Unchecked (Default — Opt-In)**: Guest bookings only create a new Customer + Subject when the form sends `save_customer: true` (e.g., visitor checked *"Save my details for faster booking next time"*).
   - **Checked (Full-Auto)**: Every guest booking automatically creates/links a Customer + Subject even if `save_customer` is omitted.
7. Copy the generated key and put **only the part before the dot** (or split on `.` in your server code) into your storefront's server-side `.env.local`:
   ```env
   GLASS_EXPENSE_API_URL=https://your-glassexpense-host
   GLASS_EXPENSE_API_KEY=ge_xxxxxxxxxxxx.private_half
   # Optional: send 6-digit login/verification codes from your own SMTP domain instead of GlassExpense SMTP
   PORTAL_EMAIL_DELIVERY=ge_smtp   # or "caller"
   ```

> **Security Rule**: Never expose `GLASS_EXPENSE_API_KEY` to browser JavaScript. Route browser calls through a lightweight Backend-for-Frontend (BFF) proxy (like `app/api/portal/[...path]/route.ts`) that injects `x-portal-key: <public_half>`.

---

## 3. Guest Bookings: Opt-In Default vs. Full-Auto

When an unauthenticated guest submits your booking form (`POST /api/agent/v1/jobs`):

| Scenario | `save_customer` | Result |
|---|---|---|
| **Brand-new visitor, checkbox unchecked (default)** | `false` (or omitted) | Job is created normally. **No** Customer record is created. |
| **Brand-new visitor, checkbox checked** | `true` | Job is created **and** a Customer + Saved Subject (from `vehicle` or `fields`) are created and linked. |
| **Returning visitor (email or phone matches existing Customer)** | `false` or `true` | Job is **silently linked** to the existing Customer on the backend. **Zero** saved customer/vehicle data is ever returned to the unauthenticated caller! |
| **Full-Auto website** | `save_customer: true` (or key-level `auto_save_customers: true`) | Every booking automatically creates/updates the Customer + Saved Subject. |

### Implementing the Opt-In Toggle in Your Form

```tsx
const [saveCustomer, setSaveCustomer] = useState(false); // Opt-in default!

// Submit to your server route:
await fetch("/api/contact", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    ...formData,
    saveCustomer,
    customerId: signedInCustomer?.id ?? null,
    subjectIds: selectedSubjectId ? [selectedSubjectId] : [],
  }),
});
```

And forward those fields from your server route to GlassExpense `POST /api/agent/v1/jobs`:

```ts
body: JSON.stringify({
  external_ref: submissionRef,
  title: jobTitle,
  client_name: name,
  client_email: email,
  client_phone: phone,
  client_address: address,
  fields: customFields,             // e.g. { panelAmps: "200A", propertyType: "Residential" }
  subject_kind: "property",         // "vehicle" | "property" | "workplace" | "equipment" | "project" | "custom"
  schema_key: "electrical",
  save_customer: raw.saveCustomer === true,
  ...(raw.customerId && { customer_id: raw.customerId }),
  ...(raw.subjectIds?.length && { subject_ids: raw.subjectIds }),
})
```

To switch a website built on `website-template` to **full-auto** mode, set `customerPortal.guestSaveMode = "auto"` in your preset (`data/presets/<trade>.ts`).

---

## 4. Standardized Customer Auth & Account Creation Flow

GlassExpense provides a complete, standardized auth API under `/api/portal/v1/*` supporting both **Email + Password** and **Passwordless 6-Digit Email OTP**, plus automatic **Guest-to-Account claiming** once email ownership is verified:

1. **Discover capabilities & schemas**: `GET /api/portal/v1/config`
   - Returns safe business name, granted `capabilities[]`, trade `schemas[]`, and `booked_dates[]` (dates only, never titles).
2. **Email + Password Signup**:
   - `POST /api/portal/v1/auth/signup` `{ email, password, displayName?, phone?, address?, delivery? }`
   - Sends a 6-digit verification code (expires in 15 minutes).
   - `POST /api/portal/v1/auth/verify-email` `{ email, code }`
   - Verifies email ownership, **safely claims any prior guest Customer & Saved Subjects matching that email**, and returns `{ access_token, refresh_token, expires_in, customer, subjects }`.
3. **Password Login**:
   - `POST /api/portal/v1/auth/login` `{ email, password }` → `{ access_token, refresh_token, customer, subjects }`.
4. **Passwordless 6-Digit Email OTP**:
   - `POST /api/portal/v1/auth/otp/request` `{ email, displayName?, delivery? }`
   - `POST /api/portal/v1/auth/otp/verify` `{ email, code }` → `{ access_token, refresh_token, customer, subjects }`.
5. **Password Reset**:
   - `POST /api/portal/v1/auth/password/forgot` `{ email, delivery? }`
   - `POST /api/portal/v1/auth/password/reset` `{ email, code, password }` (also accepts `newPassword`; revokes all existing refresh tokens).
6. **Token Rotation & Logout**:
   - `POST /api/portal/v1/auth/refresh` `{ refresh_token }` → new `{ access_token, refresh_token }`.
   - `POST /api/portal/v1/auth/logout` `{ refresh_token }`.

### Branded SMTP Delivery (`delivery: "caller"`)

By default (`delivery: "ge_smtp"`), GlassExpense emails the 6-digit code via its own configured SMTP server. If your website wants to send branded emails from your own domain (e.g. `no-reply@yourshop.com`), pass `delivery: "caller"` from your trusted server-side BFF proxy:
- GlassExpense returns `{ success: true, delivery: "caller", code: "123456", expires_in: 900 }`.
- Your BFF sends the branded email and **strips `code`** before returning `{ success: true }` to the browser.

---

## 5. Level 1 & Level 2 Authenticated Customer Endpoints

Send both `x-portal-key: <public_half>` and `Authorization: Bearer <customer_access_token>`.

| Endpoint | Capability | Level | Description |
|---|---|---|---|
| `GET /api/portal/v1/me` | `portal:profile` | 1 | Customer profile (private shop notes & tags always stripped) + saved `subjects[]` |
| `PATCH /api/portal/v1/me` | `portal:profile` | 1 | Update displayName, phone, company, addresses, preferences |
| `GET /api/portal/v1/subjects` | `portal:subjects` | 1 | List customer's saved Vehicles / Properties / Workplaces / Equipment |
| `POST /api/portal/v1/subjects` | `portal:subjects` | 1 | Add a new saved Subject |
| `PATCH /api/portal/v1/subjects/:id` | `portal:subjects` | 1 | Update a saved Subject |
| `DELETE /api/portal/v1/subjects/:id` | `portal:subjects` | 1 | Archive a saved Subject |
| `POST /api/portal/v1/bookings` | `portal:bookings` | 1 | 1-Tap Repeat Booking using saved `subject_ids[]` (single or multi-vehicle!) |
| `GET /api/portal/v1/bookings` | `portal:bookings` | 1 / 2 | List customer's appointments. Includes `stage` if `portal:job_status`, and `documents[]` if `portal:documents`. |
| `GET /api/portal/v1/documents/:invoiceId/pdf` | `portal:documents` | 2 | Streams `application/pdf` rendered in memory. **Only** allows finalized invoices (`docType === 'invoice'`), `Paid` receipts, or estimates explicitly marked `sharedWithCustomer`. Unshared drafts return `403`. |

---

## 6. Copy-Paste Reference Kit

Ready-to-use reference files are included in `futures-services/` and `futures-services/website-template/`:
- `lib/ge-portal.ts` — Zero-dependency TypeScript client SDK with automatic JWT refresh
- `app/api/portal/[...path]/route.ts` — Next.js App Router BFF proxy (with PDF streaming & optional `PORTAL_EMAIL_DELIVERY=caller`)
- `components/CustomerPortalBar.tsx` — Drop-in Returning Customer Auth modal (portaled to `document.body`), saved-asset autofill chips, and Level 2 Bookings & Receipts drawer
- **Recommended Post-Booking UX**: When an unauthenticated guest opts into saving their info (or on a full-auto site), show a confirmation card right after submit explaining they can autofill next time via **Sign In → Email Code**, with one-tap **Set a Password Now** and **Sign In with Email Code** buttons pre-filled with their name & email (implemented in `ContactForm.tsx` and `DynamicServiceForm.tsx`).
