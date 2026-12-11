# Breach register — template

**Owner of this document:** the Privacy Officer (named in the privacy policy).
**Keep:** every entry for at least **24 months** after the shop determined the breach occurred (PIPEDA s.10.3 and the Breach of Security Safeguards Regulations, SOR/2018-64, s.6). The Office of the Privacy Commissioner (OPC) can ask to see it at any time.

A **breach of security safeguards** is any loss of, unauthorized access to, or unauthorized disclosure of personal information resulting from a breach of the shop's safeguards, or from a failure to establish them. Record **every** breach, including those that do **not** create a real risk of significant harm (RROSH). Only RROSH breaches must be reported to the OPC and notified to the people affected, but all of them go in this register.

This is a template, not legal advice. The shop's lawyer should review it, and should write the one-page incident-response procedure that goes with it (who decides, who calls whom, the lawyer's number).

A spreadsheet with these columns is fine. Keep it somewhere staff accounts on the website cannot reach.

---

## One entry per breach

| Field | What to write |
|---|---|
| **Entry number** | `BR-YYYY-NN` |
| **Date discovered** | When the shop first knew or suspected. |
| **Date(s) of the breach** | When it happened, or the best estimate of the period. Say if it is an estimate. |
| **Who recorded this entry** | Name and role. |
| **What happened** | A plain description of the circumstances: what failed or was exploited, and how it was found. |
| **Personal information involved** | Which categories (see the data inventory: account details, addresses, vehicles and plates, orders, appointment notes, stored-tire records, chat messages, consent records, IP addresses, email bodies). Say what was **not** involved too. |
| **Systems involved** | Website database (Supabase), hosting (Vercel), email provider, Kaissa POS, a staff laptop or phone, paper records, the premises. |
| **Number of people affected** | Count, or best estimate. How it was determined (see "Scoping a staff-account compromise" below). |
| **Was it contained? When and how** | Password resets, sessions revoked, key rotated, access removed, provider contacted. |
| **RROSH assessment** | Real risk of significant harm? Consider the **sensitivity** of the information and the **probability** it has been, is being or will be misused (PIPEDA s.10.1(8)). Record the reasoning and who made the call, even when the answer is no. |
| **Reported to the OPC?** | Yes/No. If yes: date, how (the OPC's breach report form), and the OPC file number. Required "as soon as feasible" for RROSH breaches. |
| **People notified?** | Yes/No. If yes: date, how (direct: email, phone, letter; or indirect where the Regulations allow), and a copy of the notice. |
| **Other organizations notified** | Any organization or government institution that could reduce the risk or mitigate the harm (e.g. the email provider, Kaissa, the police, a card processor). Date and who. |
| **Steps taken to reduce the risk of harm** | For the people affected. |
| **Steps taken to prevent a recurrence** | Fixes to code, configuration, process or training. |
| **Closed** | Date, and by whom. |

---

## Scoping a staff-account compromise

If a staff or owner login may have been misused, the website can answer "whose data did that account see?":

- **Once the admin pages call `recordStaffAccess()` (not wired yet: see below),** every staff view of a customer, order or email-outbox record is written to `audit_log` with `action = 'view'` and a namespaced entity (`view:customer`, `view:order`, `view:email_outbox`), so it never appears in an order's change history (who, which record, when). `staffAccessBetween(staffUserId, fromMs, toMs)` in `src/lib/compliance/access-log.ts` lists them for a window.
- Every change staff made is in `audit_log` with its own action name, before and after.
- Sign-in sessions for the account (with IP and browser) are in `sessions` while they last; revoke them all from the account's security page or by deleting its rows.

Run the query from a trusted machine, export the result, and attach it to the entry.

The view log only covers pages that call `recordStaffAccess()`. At the time of writing NO page calls it, so no staff view is logged yet; see the gaps at the end of `DATA-INVENTORY.md`. Views before it is wired are not recorded, and a review of that period must assume the account could see every customer.

---

## Entries

| # | Discovered | Summary | People affected | RROSH? | OPC reported | People notified | Closed |
|---|---|---|---|---|---|---|---|
| | | | | | | | |
