---
title: Privacy policy
version: draft-2026-12-10
effective:
status: draft
---

> **DRAFT — NOT THE SHOP'S POLICY.** This file is an outline for the shop's lawyer. Everything in a grey box like [[LAWYER: this]] is something the lawyer or the owner must write or confirm. The lists under "What the system already does" are facts taken from the website's code and settings; the lawyer should check them against how the shop actually works and turn them into plain language.
> The website will not start in production while this file says `status: draft` or while any [[...]] box remains. To publish: replace every box, set `status: final`, set `effective:` to the date it takes effect (YYYY-MM-DD), and change `version:` whenever the text changes.

## Who we are and who to contact

[[LAWYER: the legal name and operating name of the business, and its address]]

[[OWNER: the Privacy Officer: a named person or title, a direct email and a phone number. PIPEDA requires someone accountable, and the shop must publish how to reach them. Give the developer the same name and email for the NEXT_PUBLIC_SHOP_PRIVACY_OFFICER and NEXT_PUBLIC_SHOP_PRIVACY_EMAIL settings; the website will not start in production without them.]]

[[LAWYER: a one-paragraph statement of the policy's scope: the website, the shop counter and phone, and the shop's POS]]

## What we collect

What the system already does:

- **Your account:** name, email address, phone number (optional), city (optional), and whether you want the swap reminder. Password is stored only as a salted hash.
- **Addresses** you save: street, city, province, postal code, phone.
- **Vehicles** you save or that checkout saves for you: year, make, model, trim, tire size, licence plate (optional) and a nickname.
- **Orders:** your name, email and phone as given at checkout, what you bought, prices, discounts, tax, payment status, any note you add, and the reference of the terms you accepted.
- **Appointments:** date, time, service, and any note you leave (often your vehicle and what is wrong with it).
- **Stored tires:** a storage reference and bay, the season, a description of the set, its size and the tread depth measured when we took it in.
- **Chat with the website's assistant:** the messages you type and the answers given. Card-number-like digit runs are removed before a message is saved. See "The chat assistant" below.
- **Sign-in and security:** your IP address and browser description for each signed-in session, the time of your last sign-in, and one-time links sent for password resets and email changes (stored only as a hash).
- **Notes the shop keeps about you:** a short note staff may add to your account or to an order (for example, a preference about wheel locks). It is included in your data download.
- **Consent records:** when you turned an optional email on or off, how (sign-up, your account, an unsubscribe link, or a request to staff) and the exact words you were shown.
- **Staff access records:** which staff account opened which customer, order or email record, and when. [[OWNER: keep this line only once the admin pages record staff reads. The recording code exists but the pages do not call it yet; confirm with the developer before publishing.]]
- **Emails we send you:** the address, subject and body of order and storage emails, so staff can see what was sent. The body of password, sign-in and account-security emails is never stored.

[[OWNER: anything collected outside the website: in-store camera coverage (the storage page mentions it), paper work orders, photos of stored tires, anything the counter writes down]]

## Cookies

What the system already does:

- `fh_session`: keeps you signed in. Set only when you sign in; lasts up to 30 days and ends when you sign out.
- `fh_cart`: remembers your cart. Lasts up to 180 days.
- No advertising, analytics or tracking cookies, and no third-party scripts that set them.

[[LAWYER: confirm the wording, and whether any notice beyond this section is needed]]

## Why we collect it

[[LAWYER: the purposes, each tied to the data above: taking and fulfilling orders; booking and doing the work; storing tires and returning them; the swap reminder; answering questions; account security; keeping the records tax law requires; handling complaints and disputes. State that the shop does not sell personal information and does not use it for advertising.]]

The register page already promises: "We do not sell your details and we do not email you about anything except your own tires." [[LAWYER: keep this promise consistent with the policy, or change both]]

## Consent and your choices

What the system already does:

- **Order, appointment and account emails** are sent because you asked for the order or the account. They are not marketing and carry no offers.
- **The swap reminder** (one email before winter and one in spring, about tires you store with us) is asked about with its own box when you create an account and in your account details; whichever way you answer is recorded. It can be turned off at any time: from the unsubscribe link at the foot of every reminder (no sign-in needed, and mail programs that offer a one-click "Unsubscribe" button use the same link), from your account, or by asking the shop in person or by phone. Turning it off takes effect immediately, and a reminder already waiting to be sent is not sent.
- **Every reminder** carries the shop's name, mailing address, phone number and email address, and its unsubscribe link.
- **If you close your account**, your opt-out is kept as a one-way keyed code of your old email address (it cannot be turned back into the address), so the reminder does not start again if the address is used later, unless you sign up again and tick the box.
- **Offers and news:** the shop sends none. [[OWNER: decide whether the shop will ever send promotional email. If yes, the lawyer must approve separate opt-in wording, and every such email will carry an unsubscribe link and the shop's contact details.]]
- Every change of consent is recorded with the date, how it was made and the wording shown.

[[LAWYER: how a person withdraws consent to other uses, and the consequences of withdrawing it (for example, the shop cannot hold an appointment without a way to reach you)]]

## Who else handles your information

The shop uses these service providers. Each processes information only to provide its service to the shop.

What the system already does:

- **Vercel Inc.** hosts the website. [[LAWYER: Vercel's processing locations (United States and its global network) and the data processing agreement]]
- **Supabase Inc.** hosts the database that holds everything listed above. The database is in Supabase's Canada (Central) region, `ca-central-1`. [[OWNER: confirm the region of the production project and that point-in-time backups are enabled]]
- **The email provider** delivers the shop's emails, and so receives each recipient's address and the message. [[OWNER: name the provider actually configured (Postmark or Amazon SES) and its region]]
- **Kaissa**, the shop's point-of-sale system, receives each web order with your name, email and phone so the counter can fulfil it. [[OWNER: confirm who hosts the shop's Kaissa system and where]]
- **Payment:** online orders are reserved online and paid at the counter; no card details are taken by the website. [[OWNER: name the card terminal provider used at the counter, if the policy should cover it]]
- **Error reporting:** if enabled, server errors are sent to Sentry with personal details removed. [[OWNER: confirm whether Sentry is enabled, and its region]]
- **Google (Gemini):** the chat assistant can be switched to Google's Gemini model. It is OFF: the assistant runs on the shop's own rules and sends nothing to Google. It will not be switched on unless this policy is updated to name Google first (see "The chat assistant" below).

[[LAWYER: a statement that some providers may store or process information outside Canada, where it may be accessible to the authorities of that country]]

## The chat assistant

What the system already does:

- **What is kept:** each message you type and each answer given, as one conversation. If you are signed in, the conversation is linked to your account; if not, only to a random code held by your browser tab, and nobody but that tab can continue it.
- **Card numbers:** digit runs shaped like a payment card number are replaced with "[redacted]" before a message is saved. Please do not type card details, passwords or health information into the chat.
- **How long:** a conversation is deleted automatically 90 days after its last message.
- **Clear:** the Clear button in the chat window deletes the stored conversation straight away, not only the copy on your screen.
- **Your data and closing your account:** conversations linked to your account are included in your data download at [/account/data](/account/data), and are deleted when you close your account.
- **What it can look up:** tire prices, stock, sizes and the shop's details, for anyone. For a signed-in customer, and only for them, that customer's own recent orders (reference, status, date, total and what was on them). It cannot see anyone else's orders or any staff notes.
- **Who answers:** today the assistant answers from the shop's own built-in rules, and nothing you type leaves the website. [[OWNER: decide whether the assistant will ever be switched to Google's Gemini model. If yes, keep the next item and have the lawyer approve it before the switch; if no, delete the next item.]]
- **If the shop switches the assistant to Google's Gemini model:** what you type, the conversation so far and, for a signed-in customer, the orders the assistant looks up for you are sent to Google LLC to produce the answer, and are processed in the United States and elsewhere outside Canada, where they may be accessible to the authorities of those countries. The shop uses a paid Google service on which Google does not use these messages to train its models. [[LAWYER: confirm this disclosure against Google's current terms before the assistant is switched to Gemini]]

## How long we keep it

What the system already does (these are the settings the website runs with; the nightly clean-up applies them):

- Chat conversations: deleted 90 days after the last message in them. Clear deletes one sooner.
- The body of emails the shop sent you: removed 90 days after the email was sent or given up on. The record that an email was sent (address, subject, date) is kept.
- Password-reset, email-confirmation and similar one-time links: deleted 7 days after they are used or expire. Each is stored only as a one-way hash.
- Signed-in sessions: a customer's session lasts at most 30 days (12 hours for staff), and is deleted when it expires, when you sign out, or when you sign out everywhere.
- Carts left unfinished: set aside after 90 days untouched, and deleted 90 days after that. The cart cookie in your browser lasts up to 180 days.
- Attempt counters for signing in, signing up, password resets and the chat (keyed by the IP address or account an attempt came from, to stop password guessing and abuse): deleted by the nightly clean-up once their time window has ended. The longest window is 24 hours.
- Staff access records: kept for at least 24 months. [[OWNER: see the note under "Staff access records" above; remove this line too if staff reads are not yet recorded.]]
- Orders, payments, refunds and the record of changes staff made: kept, because tax law requires the shop to keep its business records. [[LAWYER: state the period (the Canada Revenue Agency's general rule is six years from the end of the tax year they relate to) and confirm with the shop's accountant]]
- Consent records: [[LAWYER: state how long consent evidence is kept after consent is withdrawn]]
- Stored-tire records: [[LAWYER: state the period after a storage contract ends]]

## Seeing, correcting and deleting your information

What the system already does:

- **See it:** signed-in customers can download their information from **Account → Your data** at [/account/data](/account/data).
- **Correct it:** name, phone and city can be changed in your account. Your email address and the details on past orders can be changed by asking the shop.
- **Close your account:** from [/account/security](/account/security). Closing it erases your name, email, phone and city from the account, deletes your saved addresses, vehicles, chat conversations and sign-in sessions, removes the body and recipient of every email sent to you, and removes your name and contact details from your past orders. What you bought, the amounts and the dates are kept as business records. It cannot be done while the shop is storing tires for you or while an order or appointment is still in progress. Copies of orders held in the shop's Kaissa system are removed by the shop by hand. [[LAWYER: confirm this description and the promise it makes]]

[[LAWYER: how to make a written access request to the Privacy Officer, the 30-day response time, any fee, and what happens if the shop refuses]]

## How we protect it

[[LAWYER: a short description of safeguards. Facts the lawyer can use: passwords are hashed; sign-in sessions and emailed links are stored only as hashes; staff and owner accounts require two-factor authentication; staff see only what their role needs; data in transit is encrypted. Pending, do not state until the developer confirms it is live: staff reads of customer records are logged.]]

## If something goes wrong

[[LAWYER: how the shop handles a breach of security safeguards: notifying affected people and the Office of the Privacy Commissioner of Canada where there is a real risk of significant harm, and keeping a record of every breach for 24 months]]

## Questions and complaints

[[LAWYER: how to complain to the Privacy Officer, and the right to complain to the Office of the Privacy Commissioner of Canada, with its contact details]]

## Customers in Quebec

[[OWNER: decide whether the shop accepts customers resident in Quebec. If yes, the lawyer must add what Quebec's Law 25 requires; if no, say so here.]]

## Changes to this policy

[[LAWYER: how changes are announced, and that the version and effective date at the top identify the current text]]
