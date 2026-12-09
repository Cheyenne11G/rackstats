# RackStats subscriptions and payments

## Plans (source of truth: `public.billing_plans` / `billing_settings`, migration 0012)

| Plan | Price | What it unlocks (enforced in the database) |
|---|---|---|
| Player Free | R0 | Joining leagues, fixtures, results, submitting / confirming / disputing results, own statistics. Nothing core is paywalled. |
| Player Premium (`player_pro`) | R49/month or R499/year | `get_player_insights`: signature stats, break/pot success rates, head-to-head, recent 1v1 form. |
| Organiser Free | R0 | Own (create) **1** league (`billing_settings.free_owned_leagues`). Full management of it. |
| Organiser (`organiser_pro`) | R149/month | Own up to **3** leagues; extra leagues R100/month each (0–20), chosen at checkout. |
| Club (`club`) | R399/month | Unlimited leagues. |

- Prices live only in the database. The Membership page reads them from `billing_catalog()`, and the checkout price is computed by `billing_create_checkout()`, never by the browser. Changing a price is one `UPDATE public.billing_plans …`. On Live that is a data change and needs approval.
- League allowances count leagues the user **owns** (`leagues.user_id`). Existing leagues are never removed. Users above their allowance (including people who owned several leagues before 0012) keep their leagues, and only new creation is refused.
- Organiser and Club plans are monthly only. Annual billing applies to Player Premium only.

## Provider: PayFast (recommended)

| | PayFast | Paystack (ZA) | Peach Payments |
|---|---|---|---|
| ZAR, South African merchants | Yes, ZAR only | Yes | Yes |
| Native recurring subscriptions (monthly / annual) | Yes (`subscription_type=1`, frequency 3/6) | Yes (plans) | Card tokens; you schedule the charges yourself |
| Change the recurring amount (extra leagues, downgrades) | Yes, via the API `PATCH /subscriptions/{token}/update` | No; a plan has a fixed amount | You control it |
| Cancel via API | Yes | Yes | n/a |
| Sandbox | Yes, public sandbox | Yes | Yes |
| Notification security | MD5 signature with passphrase, plus a source-host check, plus a server postback (`/eng/query/validate`) | HMAC-SHA512 | Varies |

**Why PayFast:**
- It runs native ZAR subscriptions for both intervals.
- Its API can change a live subscription's amount, which the "extra leagues" pricing and scheduled downgrades need. Paystack plans have fixed amounts.
- It is the most widely used South African option, with a free sandbox.
- Its notifications use MD5 rather than HMAC. That weakness is offset by the server postback, which only PayFast can answer `VALID`, together with the host check and the database-side checks below.
- Paystack is the fallback. The database layer is provider-agnostic: a second provider would need another `billing_apply_<provider>_event` function and endpoint.

Merchant setup (manual, by the account owner):
1. Create a PayFast business account and complete verification. Merchant approval is needed for live payments.
2. In PayFast **Settings → Integration**:
   - set a **passphrase**, which subscriptions require;
   - enable **recurring billing / subscriptions**;
   - enable the API.
3. Create a **sandbox** account at sandbox.payfast.co.za for testing, and use its merchant ID, key and passphrase on Preview/Staging.
4. Fees: check PayFast's current pricing page before launch. Fees are not hard-coded anywhere.

The protocol details used were taken from PayFast's official PHP SDK: checkout signature order, ITN validation, the validate postback, and API signing. Before going live, check these against PayFast's sandbox:
- the frequency codes (3 = monthly, 6 = annual);
- that the API `amount` is in cents;
- the ITN `payment_status` values sent for failed and cancelled subscription payments.

The Staging procedure below exercises all three.

## How a payment flows
1. **Membership page → `POST /api/billing/checkout`.** The server checks the user's access token, then calls `billing_create_checkout` *as the user*. That creates a `pending` checkout priced by the database, and the server returns a PayFast form signed with the passphrase. The passphrase never leaves the server.
2. **The browser posts the form to PayFast.** Returning to `/?billing=return` only shows a "confirming" note and polls. **It grants nothing.**
3. **PayFast → `POST /api/billing/notify` (ITN).** The server rejects anything that fails *any* of these checks:
   - the signature, recomputed with the passphrase;
   - the merchant ID;
   - the source IP, which must belong to a PayFast host;
   - the PayFast server confirmation (`VALID`);
   - the currency, if one is sent: ZAR only;
   - the amount format.
4. **`billing_apply_payfast_event` (service role only)** re-checks from its own rows:
   - the checkout exists;
   - the **amount equals the expected price**;
   - the subscription token belongs to **this user's** checkout and subscription;
   - the token is not already used by another account.

   It records the event once: `(provider, event_key)` is unique, so a replay returns `duplicate` and changes nothing.

### Lifecycle

| Event | Result |
|---|---|
| First `COMPLETE` | `activated`: the plan is active for 1 month or 1 year |
| Later `COMPLETE` on the same token | `renewed`: the period is extended. A scheduled downgrade is applied when the amount equals the new price. If PayFast still charged the old price, the downgrade stays scheduled for the next renewal. Recurring notifications without `m_payment_id` are matched by token |
| `FAILED` | `past_due`, with `grace_until` set to the period end plus 7 days (today plus 7 only when there is no period end; migration 0014). The plan stays usable until then and expires afterwards. A late notice cannot lengthen grace or restore an expired plan, and later failures never move the first grace end |
| No renewal arrives | `renewal_due` for 7 days, then expired. This is computed from the clock, so no scheduler is needed |
| `CANCELLED`, or the user cancels in the app | The server cancels at PayFast first, then marks the subscription `cancelled`. The plan is kept until the paid period ends, with no grace |
| **Upgrade** (higher price, or monthly → annual) | A new checkout is paid in full now. When it is verified, the old PayFast subscription is cancelled through the API. There is no proration. A late payment on the old subscription is flagged `superseded_payment` (refund review) and cancelled again |
| **Downgrade** (cheaper, same interval) | Scheduled: the PayFast amount is updated through the API and the change applies at the next renewal. If PayFast refuses, the previous schedule, which still matches PayFast, is put back |
| Annual → monthly | Cancel, then subscribe monthly once the year ends |

## Security summary
- **Grants:**
  - `authenticated` can read its own `subscriptions` rows and nothing else; there are no write grants on any billing table. This fixes audit finding H2: `anon` and `authenticated` previously held ALL, including TRUNCATE.
  - `billing_checkouts`, `billing_events`, `billing_plans` and `billing_settings` have RLS on and no policies.
  - Users reach billing data only through the functions.
- **Server-only functions:** `billing_apply_payfast_event`, `billing_get_subscription`, `billing_mark_cancelled`, `billing_schedule_change`, `billing_clear_scheduled_change` and `billing_log_provider_call` are executable by `service_role` only. The migration self-check aborts otherwise.
- **The event log:** `billing_events` is append-only, enforced by a trigger. It stores no names, emails, card data or raw payloads.
- **Secrets:** `SUPABASE_SECRET_KEY` and `PAYFAST_PASSPHRASE` exist only in Vercel server environment variables. Tests check that the browser sources never name them.
- **Fail-closed config:**
  - Billing returns 503 unless every variable is present.
  - `PAYFAST_MODE=live` additionally requires `PAYFAST_LIVE_PAYMENTS=enabled` **and** the Live project.
  - Sandbox can never point at the Live project.
- **No fallbacks:** the frontend does not hide schema or permission errors; the Membership page shows the real error.

## Known limitations (deliberate)
- **Totals stay readable:** the raw signature totals (`players.golden_breaks` and so on) stay readable to league members through the existing column grants, because the opening-stats tools and the profile rely on them. Premium is the *insights* view (rates, head-to-head, form), served only by `get_player_insights`.
- **No proration on upgrades.**
- **Card updates for failed payments:** PayFast's card-update page is used; there is no in-app card form.
- **Refunds** are handled manually in the PayFast dashboard.
- **Preview deployments:** Vercel Authentication blocks PayFast's notification, and Vercel has no per-path exception.
  - The sandbox-only option is `PAYFAST_NOTIFY_PROTECTION_BYPASS`: a dedicated "Protection Bypass for Automation" secret, added only to the signed `notify_url`.
  - These secrets are project-wide, so revoke it after testing. See `docs/LIVE_LAUNCH.md` E1.
  - Production needs no bypass, because Production is public.
- **Request bodies on Vercel:** Vercel's Node helpers read the body before the function runs. `api/_lib/http.js` therefore takes the notification from the parsed `req.body`, rebuilding it in posted order, which is what the signature covers. It refuses repeated fields.
