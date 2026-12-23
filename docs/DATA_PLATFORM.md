# Data Platform — Phase 1

Status: **Implemented** (2026-12-22). All changes are additive; existing collections, routes, and local dev fallback are unchanged.

## Canonical identity

- `_id` = normalized phone digits (8–15) in both `whatsapp_contacts` and `customers`.
- `whatsapp_contacts.opted_in` remains the **authoritative marketing consent flag** used by `/send`, `followup.js`, and `governance.js`.
- `customers` is the canonical business entity: `name`, `tags`, `status` (`lead|active|vip|inactive`), `opted_in`, `contact`, `source`, `consent_at`, `opted_out_at`, `first_seen_at`, `last_seen_at`, `created_at`, `updated_at`.
- `customers.syncFromContact()` keeps the projection aligned when legacy recipient routes add/import/remove contacts. `scripts/migrations/001-customer-backfill.js` backfills existing contacts; it is idempotent and never deletes records.

## Collections and indexes added (`src/services/mongo.js`)

| Collection | Purpose | Key indexes |
|---|---|---|
| `customers` | Canonical customer entity | `{phone:1}` unique, `{status:1,last_seen_at:-1}`, `{opted_in:1,created_at:-1}`, `{tags:1}` |
| `customer_notes` | Owner notes per customer | `{phone:1,created_at:-1}` |
| `customer_activities` | Unified activity log with `idempotency_key` | `{phone:1,created_at:-1}`, `{type:1,created_at:-1}`, `{idempotency_key:1}` unique sparse |
| `consent_records` | Append-only consent provenance | `{phone:1,created_at:-1}` |
| `data_export_requests` | Export packages + metadata | `{status:1,created_at:-1}`, `{phone:1,created_at:-1}` |
| `data_deletion_requests` | Confirmed erasure requests | `{status:1,created_at:-1}`, `{phone:1,created_at:-1}` |
| `system_settings` | Owner-verified business profile (`_id: 'business_profile'`) | default `_id` |

## Services

| File | Responsibility |
|---|---|
| `src/services/customers.js` | Customer upsert/sync/list/update/touch, consent history, notes CRUD, `getCustomer360()` merging legacy bookings/orders/preferences/handoff/timeline |
| `src/services/activities.js` | Typed activity logging with idempotency, filtered listing, `timelineFor()` merging curated + bounded legacy records |
| `src/services/governance.js` | Export package generation; confirm-gated deletion executing `records.deleteUserData()` + new collections, purging export payloads, anonymizing consent proof, audit logging |
| `src/services/overview.js` | Read-only baseline executive KPIs |
| `src/services/settings.js` | Zod-validated owner-verified business profile/services catalog (only `approved: true` services should be used by future AI context) |

## Admin API added (`src/routes/admin/data.routes.js`, inherits existing Bearer + Mongo guard)

- `GET /api/admin/overview`
- `GET /api/admin/customers?search=&tag=&status=&optedInOnly=&limit=`
- `GET /api/admin/customers/:phone` (Customer 360)
- `PATCH /api/admin/customers/:phone` (`name`, `tags`, `status`)
- `GET/POST /api/admin/customers/:phone/notes`, `DELETE /api/admin/customers/:phone/notes/:id`
- `GET /api/admin/customers/:phone/activities`, `GET /api/admin/customers/:phone/consent`
- `GET /api/admin/activities?phone=&type=&from=&to=&limit=`
- `GET /api/admin/data-requests`, `POST /api/admin/data-requests/export`, `GET /api/admin/data-requests/exports/:id`, `POST /api/admin/data-requests/delete` (`confirm: true` required)
- `GET/PUT /api/admin/business-profile`

## Migrations

Run against MongoDB only (refuses local fallback); idempotent; never delete existing records.

```
node scripts/migrations/001-customer-backfill.js [--dry-run]
node scripts/migrations/002-activity-backfill.js [--dry-run]
```

`002` derives deterministic `idempotency_key` values (`legacy:booking:<id>`, `legacy:message:<id>`) so repeated runs create no duplicates.

## Security / privacy

- All new endpoints inherit `ADMIN_DASHBOARD_TOKEN` Bearer auth and production Mongo requirement.
- All free text is redacted through `redactSensitiveText`; phone numbers in audit logs are masked.
- Deletion requires `confirm: true`, purges stored export payloads (HTTP 410 on later download), anonymizes retained consent records, and leaves append-only `audit_logs` intact.
- Export payloads are excluded from list responses both by projection and by explicit field stripping.

## Limitations carried forward

- RBAC (users/roles/permissions) is not yet implemented; all admin endpoints share the owner token.
- No transactional outbox / event catalog yet (Phase 2); activity records are written directly, not via events.
- Customer identity is phone-based; no cross-channel identity linking or dedupe across email/social yet.
- Frontend has no UI for these endpoints yet (Phase 4).
