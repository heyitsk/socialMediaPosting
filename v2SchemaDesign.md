# V2 Schema Design (Google Business Profile): interview progress

Status: **interview finished** (Dec 31, 2026). `main` is merged into local `v2` (not pushed). The schema and migration `20261231120000_add_gbp_tables` are committed on `v2`, not applied to any real database yet.
Method: `/arch` interview. One question at a time; Kushagra proposes, Claude challenges. No code until the design is settled.
Background: `v2Plan.md` and `v2Implementation.md` on the `v2` branch. Where this file differs from them, this file is newer.

Labels used below:
- **[Decided]** Kushagra proposed or stated it.
- **[Proposed]** Claude's refinement, not explicitly confirmed yet.

## 1. Scope: smallest useful version [Decided]

```
Owner connects Google Business and picks a location
   ↓
System fetches the profile; owner is told what is missing
   ↓
Staff can see the workspace and business as soon as it is connected
   ↓
Owner confirms business facts
   ↓
Staff research and enter 5 keywords, and confirm the map pin
   ↓
STOP
```

Tables in scope: `GbpLocation`, `BusinessFact`, `BusinessService` (added during the interview), `KeywordPlan`, `Keyword`, and `AuditEvent`.

Left for V2.1: `ContentPlanItem`, `GeneratedDraft`, `UsageLedger`, the new `MediaAsset` columns, and collecting tone of voice.

## 2. What we learned

### From the current schema
- `StaffMember` and `PlatformRole` already exist, so the plan's `STAFF_EMAILS` env allowlist is no longer needed.
- `AdminAuditLog` already exists, but `targetEmail` and `actorRole` (ADMIN/STAFF) are required and it has no before/after values.
- The `v2` branch does not have the admin panel migration (`20261225090000_add_admin_staff_and_revocation`). Bring `v2` up to date before writing migrations.

### From Google's API definitions (not checked against a live account)
- **Account:** ID, name, type, role, permission level, verification state.
- **Location:** ID, name, store code, language, labels, phones, website, address, service area, coordinates (sometimes), categories, regular/special/extra hours, description, services with optional price, open status, parent/child locations, Google Ads phone.
- **Location metadata:** place ID, Maps link, review link, pending edits, Google-made changes, duplicate flag, `hasVoiceOfMerchant`.
- **Separate calls:** attributes, verification details, reviews, photos, posts, performance.
- **Not in the location fields:** tone of voice, USPs, target customers, prohibited claims, keywords, current offer (offers exist as posts).

Two findings that change the plan:
1. **Coordinates are often missing.** `latlng` is only returned if a user-supplied value was accepted at creation, or the pin was changed on the Business Profile website. The staff pin step is essential.
2. **Storage limit.** [Google's policy](https://developers.google.com/my-business/content/policies) says stored content must be temporary (30 calendar days at most), secure, and not "manipulated or aggregated". It also forbids using the API to automatically revert Google's changes. How the limit applies to data used only inside our own app is uncertain, so we design for the strict reading.

## 3. Core rule

- `GbpLocation` = what **Google says**. [Decided]
- `BusinessFact` = what a **person confirmed** (owner, or staff for the pin). [Decided; wording widened to cover staff]
- `BusinessFact` values are written only when someone confirms them. Drop the plan's `API_IMPORT` source, because copying Google data in automatically would keep it past 30 days. [Decided]

## 4. Tables so far

All values are made up.

### `GbpLocation`

| Column | Sample |
|---|---|
| `id` | `loc_1` |
| `workspaceId` | `ws_1` |
| `connectedAccountId` | `acc_1` |
| `googleLocationId` | `locations/987654` |
| `name`, `phone` | Sharma Dental Clinic, 801-555-0222 |
| `website`, `address` [Decided] | from Google |
| `hours` | `{ mon: "9-5", ... }` |
| `categories` | `{ primary: "Dentist", additional: [...] }` |
| `services` | JSON; each sync replaces the whole list |
| `description` | text |
| `latitude`, `longitude` [Decided] | Google's own values, nullable, used to detect a change |
| `hasVoiceOfMerchant` | whether the owner's edits can go live |
| `dismissedFields` [Decided] | `["hours"]`: fields where the owner chose "Keep mine" |
| `lastSyncedAt` | Jan 5 |
| `disconnectedAt` [Proposed] | null while connected; needed by the one-workspace rule |

### `BusinessFact` (one row per location, one column per fact, null if missing) [Decided]

| Column | Sample |
|---|---|
| `id` | `fact_1` |
| `gbpLocationId` | `loc_1` (unique) |
| `name`, `phone`, `hours`, `categories`, `description` | confirmed values |
| `website`, `address` [Decided] | confirmed values |
| `currentOffer`, `offerEndsAt` | 20% off whitening, Jan 31 |
| `latitude`, `longitude` | 40.7608, -111.8910 (confirmed by staff) |
| `pinConfirmedBy`, `pinConfirmedAt` [Proposed] | staff user, Jan 5 |
| `confirmedBy`, `confirmedAt` [Proposed] | owner, Jan 5 |

### `BusinessService` (separate table) [Decided; columns refined]

| `id` (PK) | `gbpLocationId` (FK) | `name` | `price` | `currency` | `removedAt` |
|---|---|---|---|---|---|
| `svc_1` | `loc_1` | Laser whitening (was Teeth whitening) | 199 | USD | null |
| `svc_2` | `loc_1` | Root canal | null | null | Feb 2 |

- Keywords store the service ID, so a rename in our app keeps the link. Removing a service sets `removedAt` and keeps the row.

### `KeywordPlan` (new row for each change; old rows stay) [Decided; columns refined]

| `id` | `gbpLocationId` | `version` | `createdBy` | `createdAt` | `supersededAt` | `reviewNeededAt` |
|---|---|---|---|---|---|---|
| `plan_1` | `loc_1` | 1 | staff A | Jan 5 | Feb 3 | null |
| `plan_2` | `loc_1` | 2 | staff A | Feb 3 | null (current) | null |

- A partial unique index on `gbpLocationId` where `supersededAt` is null allows one current plan per location. It also covers two staff saving the first plan at once. [Proposed]
- Two staff editing at once: no edit lock. The save sends `basePlanId`; one transaction supersedes that plan only if it is still current, then inserts the new plan, keywords and audit row. If it is no longer current, reject the save. [Proposed]
- On rejection, the staff member's entries stay on screen and are not saved to the database. [Decided] Show the newer plan beside them. [Proposed]
- Category, description and offer are looked up through `gbpLocationId`, not copied into the plan. [Proposed]

### `Keyword` (one row per keyword, 5 per plan) [Decided]

| `id` | `keywordPlanId` | `position` | `phrase` | `serviceId` |
|---|---|---|---|---|
| `kw_1` | `plan_1` | 1 | teeth whitening salt lake city | `svc_1` |
| `kw_2` | `plan_1` | 2 | root canal salt lake city | `svc_2` |
| `kw_6` | `plan_2` | 1 | teeth whitening salt lake city | `svc_1` |
| `kw_7` | `plan_2` | 2 | dental implants salt lake city | `svc_3` |

- Kushagra first suggested columns `k1` to `k5` with a "current" marker on keywords. Claude suggested one row per keyword with the marker on the plan, because each keyword needs its own service link and V2.1 posts must point to one keyword.
- `serviceId` can be null, because a keyword may be about the business in general. [Decided] Staff pick "General, no specific service" explicitly. [Proposed]
- Staff see the business once connected but cannot enter keywords until the owner has confirmed the facts. [Decided] The backend checks `BusinessFact.confirmedAt` is not null, not just that the row exists, because the staff pin step can create the row first. [Proposed]
- A plan always has exactly 5 keywords; no unfinished plans. Saved in one transaction, with the rule in the frontend, backend and database. [Decided]
- The backend enforces exactly 5 different phrases, after trimming and lowercasing. The database enforces `position` 1 to 5, unique `(keywordPlanId, position)` and unique `(keywordPlanId, phrase)`, which gives a maximum of 5 and no duplicates. No trigger for the minimum. [Proposed]

### `AuditEvent` (separate from `AdminAuditLog`) [Decided; columns refined]

`AdminAuditLog` stays for admin and staff actions on people. `AuditEvent` records decisions people make about a business.

| Column | Plan replaced | Hours changed | "Keep mine" on phone |
|---|---|---|---|
| `actorRole` | `PLATFORM_STAFF` | `WORKSPACE_OWNER` | `WORKSPACE_ADMIN` |
| `actorUserId`, `actorEmail` | staff A | owner | Priya (workspace admin) |
| `action` | `plan.replace` | `fact.update` | `fact.keep_mine` |
| `targetType` | `KeywordPlan` | `BusinessFact` | `BusinessFact` |
| `targetId` | `plan_2` | `fact_1` | `fact_1` |
| `before` (JSON) | `{ planId: plan_1 }` | `{ hours: 9-7 }` | `{ phone: 111 }` |
| `after` (JSON) | `{ planId: plan_2 }` | `{ hours: 9-8 }` | `{ phone: 111 }` |

Also: `id`, `workspaceId`, `gbpLocationId`, `createdAt`.

- Separate table, and separate `before` and `after` columns. [Decided]
- They hold only the changed fields. If the old row survives, store its ID; if it is overwritten, store the old value. [Proposed]
- "Keep mine" writes a row with the confirmed value on both sides, never Google's value. [Decided] It has its own action name. [Proposed]
- Changes the sync job only notices write no row: storing them would keep Google data past 30 days, and comparing `GbpLocation` with `BusinessFact` already shows them. So there is no `SYSTEM` actor for now. [Proposed]
- Actor is plain columns, not a JSON object. [Proposed]
- Store the person's actual role at the time. [Decided] Values: `WORKSPACE_OWNER`, `WORKSPACE_ADMIN`, `PLATFORM_STAFF`, `PLATFORM_ADMIN`, because "ADMIN" exists in both `WorkspaceRole` and `PlatformRole`. [Proposed]
- Workspace owners and admins can confirm or change facts. [Decided] Members can only view them. [Proposed] "Owner" elsewhere in this file means either of the two.

## 5. Sync behaviour

1. A background job re-syncs from Google before day 30. The owner acts only if access was revoked. [Decided]
2. If syncing stops working, clear the Google content but keep the `GbpLocation` row, because plans point to it. [Decided]
3. Compare Google's values with the confirmed facts and show the owner **only the fields that differ**. [Decided]
4. Compare exactly after tidying formats, not by similarity. Each field gets "Use Google's" or "Keep mine". [Decided]
5. "Keep mine" adds the field to `dismissedFields`. A later change on Google's side removes it, so the owner is asked again only then. [Decided]
6. **Coordinates are staff-only:** hidden from the owner, and staff approve or reject changes. [Decided] The backend must also block owner edits, and a missing value from Google means "no information", not a change. [Proposed]
7. A service renamed on Google is treated as one removed and one added: once confirmed, set `removedAt` on the old row and insert a new one. No rename detection. [Decided] Editing a name in our own app still updates the same row and keeps its keyword links. [Proposed]
8. Staff are notified to review the plan when services, description and similar fields change. [Decided] This is triggered by changes to **confirmed** data, by setting `reviewNeededAt` on the current plan. Staff keep the plan (clears it) or create a new one. [Decided]
9. Every fact change writes an audit entry with before and after values, which gives history without another table. [Decided]
10. If Google's value changed after the owner opened the page, do not save. Show the new value and ask again. [Decided] The browser sends `seenValue`; the backend compares and saves in one transaction with the `GbpLocation` row locked. "Keep mine" gets the same check. [Proposed]
11. **Disconnect:** clear the Google content on `GbpLocation` but keep the row and `googleLocationId`. Keep facts, plans and keywords. [Decided] Also keep services and audit rows, and clear `dismissedFields`. Set `GbpLocation.disconnectedAt` in the same transaction as `ConnectedAccount.disconnectedAt`. [Proposed]
12. **Reconnect:** reuse the same `GbpLocation` row. [Decided] Find it with a unique rule on `(workspaceId, googleLocationId)`. If a different Google login is used, update `connectedAccountId`. Sync, then compare with the confirmed facts as usual. [Proposed]
13. **To verify:** that Google's policy allows keeping the bare location ID past 30 days.
14. **One workspace per location:** a Google location can be connected in only one workspace, so nobody can post to one business from many workspaces. [Decided] Enforced by a partial unique index on `googleLocationId` where `disconnectedAt` is null. After a disconnect another workspace may connect it, starting fresh with no access to the old data; the first workspace is then blocked if it returns. The error message does not name the other workspace or owner. [Proposed]
15. **Deleting a workspace** must also set `disconnectedAt` on its locations. Workspaces are soft-deleted, so the row would otherwise keep blocking other workspaces. [Proposed]

**Enums and settings [Proposed]:** add `GOOGLE_BUSINESS` to `Platform` and `GOOGLE_BUSINESS_LOGIN` to `ConnectionMethod`; reuse `RefreshStrategy.ON_DEMAND`. Leave `geotagEnabled` and `embedAltTextEnabled` for V2.1, because they only affect media in posts.

## 6. Test plan [Proposed]

Run against a real Postgres, because many of these check database rules. Google's API is faked.

### A. Owner confirmation
1. Workspace owner confirms facts -> values saved, `confirmedBy` and `confirmedAt` set, audit row says `WORKSPACE_OWNER`.
2. Workspace admin confirms -> saved, audit row says `WORKSPACE_ADMIN`.
3. Workspace member tries to confirm -> refused, nothing saved.
4. Location just connected, nobody has confirmed -> `BusinessFact` holds no Google values.
5. Owner changes hours 9-7 to 9-8 -> audit row has only `hours`, with both values.
6. The audit write fails -> the fact change is rolled back too.
7. Owner sends coordinates in the request -> refused; the staff pin is unchanged.

### B. "Use Google's" and "Keep mine"
8. Confirmed 111, Google 222 -> only the phone is shown as different.
9. Same number in two formats, "(801) 555-0222" and "801-555-0222" -> no difference shown.
10. "Use Google's" with `seenValue` 222, Google still 222 -> 222 saved, audit row 111 to 222.
11. "Use Google's" with `seenValue` 222, Google now 333 -> nothing saved, owner is shown 333.
12. "Keep mine" -> fact stays 111, `phone` is dismissed, audit row `fact.keep_mine` has 111 on both sides and 222 nowhere.
13. Next sync still says 222 -> owner is not asked again.
14. Next sync says 333 -> `phone` is no longer dismissed, owner is asked again.
15. "Keep mine" with `seenValue` 222, Google now 333 -> nothing dismissed, owner is shown 333.
16. Google's pin moves -> staff see it, the owner does not.
17. Google returns no coordinates -> not treated as a change.

### C. Services
18. Service renamed on Google and confirmed -> old row gets `removedAt`, new row added, old keywords still point to the old row.
19. Service name edited in our app -> same row, keyword links unchanged.

### D. Keyword plans
20. Facts not confirmed -> staff cannot save a plan.
21. Only the staff pin is confirmed, so the `BusinessFact` row exists -> still cannot save a plan.
22. 5 different keywords -> plan, keywords and audit row all saved.
23. 4 or 6 keywords -> refused, nothing saved.
24. "Root Canal " and "root canal" in one plan -> refused as duplicates.
25. Keyword without a service -> saved.
26. Keyword linked to another location's service -> refused.
27. One keyword fails to save -> the old plan is still current and no new rows exist.
28. Two staff save from `plan_1` at the same time -> exactly one succeeds, one current plan.
29. Two staff save the first plan at the same time -> exactly one succeeds.
30. Plan replaced -> `plan_1` and its keywords are unchanged apart from `supersededAt`.
31. Confirmed services or description change -> `reviewNeededAt` set. Google changes but nobody confirms -> not set.
32. Staff choose to keep the plan -> `reviewNeededAt` cleared, no new plan.

### E. Disconnecting and reconnecting
33. Disconnect -> Google content and `dismissedFields` cleared; facts, services, plans, keywords and audit rows kept.
34. Reconnect the same location -> same `GbpLocation` row, old plan still current.
35. Reconnect through a different Google login -> same row, new `connectedAccountId`.
36. Google changed while disconnected -> owner is shown the differences after reconnecting.
37. Location connected in `ws_1`, `ws_2` tries -> refused, message does not name `ws_1` or its owner.
38. Two workspaces connect it at the same time -> exactly one succeeds.
39. `ws_1` disconnected, `ws_2` connects -> new row, no access to `ws_1`'s data. `ws_1` then tries to return -> refused.
40. Workspace deleted -> its locations are released.

### F. Sync and the 30 days
41. Location last synced close to 30 days ago -> the job re-syncs it.
42. Syncing keeps failing -> Google content is cleared before day 30; row and confirmed facts kept.
43. After cleanup, search every table for the unconfirmed Google value -> not found, including in audit rows.
44. Sync notices a change -> no audit row.
45. **Owner disconnects while a sync is running -> the sync must not write the Google data back.** The sync therefore checks `disconnectedAt` is null in the same transaction as its write.

### G. Access
46. Member of `ws_2` requests any `ws_1` location, fact, plan or audit row -> refused, nothing revealed.
47. Staff can open every connected business; a normal user cannot open the staff pages.
48. Removed staff member -> refused straight away.
49. Workspace owner tries to write a keyword plan -> refused.

## 7. Next steps

1. Push `v2` and apply the migration to the dev database.
2. Verify that Google's policy allows keeping the bare location ID past 30 days.
3. Build the connect flow, sync, confirmation and keyword features, with the tests in section 6.
