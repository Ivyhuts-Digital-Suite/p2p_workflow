# Master Prompt: Hospital Pulse Save Platform

Build a full-stack enterprise Pulse Save platform for a hospital. The phases below are in the order they were requested, starting 29 Oct 2026. New requests are added at the end as new phases. Later phases override earlier ones. Where an early instruction was later replaced, it is marked **[Replaced in Phase N]**; build the later version only.

**Rules that apply throughout:**
- Do not add features that are not asked for.
- Every change must keep existing working features, database flows and permissions intact and stable.
- Real users must work, not only seeded demo data.

---

## Phase 1: Architecture and core modules

**Stack**
- Backend: Node.js, Express, TypeScript, MongoDB (Mongoose), JWT authentication.
- Frontend: React with Vite, organised in modules.
- Repo: monorepo with `backend/` and `frontend/` at the root.

**Deliverables**
- The full folder structure.
- Mongoose models for Users, Purchase Requisitions, Vendors, Bids, Purchase Orders, GRNs and Invoices.
- The server and API route files for each module.

**Modules**
1. **Purchase Requisition (PR).** Users create, update and submit PRs against department budgets. The HOD or Admin can cancel a PR. **[Deactivate removed in Phase 23.]**
2. **Vendor sourcing and live bidding.**
   - Procurement creates an RFQ or tender from an approved PR, and vendors submit bids.
   - A bidding dashboard shows the RFQ status, the number of bids and the top-ranked vendor, ranked on quality and price.
3. **Purchase Order and Delegation of Authority (DoA).** The winning bid becomes a PO. DoA approval limits are enforced.
4. **Goods Receipt Note (GRN).** Store checks the physical goods and creates a GRN, which updates inventory.
5. **3-way match.** The PO, GRN and vendor invoice must match before the liability is booked.
6. **Finance clearance.** Finance checks tax compliance (TDS and GST) and releases the bank payment.

## Phase 2: Local setup and signup must work

- Run the site locally, seed it with `npm run seed`, and make sure signup works for a new user. Fix whatever blocks it.
- Document the terminal commands that start the site locally.

## Phase 3: Roles, authentication and the end-to-end workflow

**Login and signup screens**
- Show a grid of role cards. Each card gives the role's full name:

  | Role | Full name on the card |
  |---|---|
  | Requester | Purchase Request / Business Unit |
  | HOD | Head of Department |
  | Procurement | Procurement & Sourcing Team |
  | Vendor | External Vendor / Supplier |
  | Store | Store / Warehouse Team |
  | Finance | Finance & Treasury Team |
  | Auditor | Internal & External Auditor |
  | Admin | System Administrator / Owner |

  The Accounts Payable card was in the original list. **[Removed in Phase 9: AP merged into Finance.]**
- Add a side panel, the "Quick Reference Guide", that says in one or two plain sentences what each role does.
- The signup form changes with the selected role card. For a vendor it asks for company name, contact person, email, password, phone, PAN and GSTIN.

**Account rules**
- Vendors can sign up freely and create many accounts.
- Each internal role has a single master account, so a second signup for that role is rejected. The master account can be logged into many times.

**Access control**
- Strict route guards on the frontend and role middleware on the backend. Each role sees only its own modules.
- Auditor: read-only access to every module, the audit trail, match logs and compliance records. An auditor can never approve or pay.
- Admin: oversees the whole system, manages users and changes configuration.

**Workflow**
1. **PR and budget lock.** The requester raises a PR. The HOD checks the department budget and approves or rejects it. Approval locks the funds.
2. **Sourcing and selection.**
   - Procurement publishes an RFQ, and vendors bid.
   - Bids are ranked automatically, lowest price first.
   - Procurement may pick a vendor other than the cheapest (L1), but must then write a justification, which is logged.
   - The PO is generated within DoA limits.
3. **GRN with physical inspection.** Store counts boxes and cartons and inspects for damage. The GRN is linked to the PO and records the invoice or challan number, the received quantities, and the reasons for any shortage or rejection.
4. **3-way match.** PO, GRN and invoice must agree, with a 2% price tolerance. Duplicate invoices are blocked.
5. **Tax compliance and payment.**
   - Finance verifies GSTIN, PAN and TDS (Section 194Q).
   - Maker-checker: the person who verifies tax cannot release the payment.
   - Payment is made by bank transfer, which closes the PO.

**Demo**
- One-click demo chips on the login page for every role. All demo accounts use the password `Password@123`.
- Final demo accounts: `requester`, `hod.it`, `hod.ops`, `procurement`, `store`, `finance`, `auditor`, `admin`, `vendor1`, `vendor2`. **[`procurement2` removed in Phase 23.]**

## Phase 4: Database resilience

- The backend must never crash with `MongoServerSelectionError` / `ECONNREFUSED 127.0.0.1:27017`.
- It must start even when MongoDB is down, and connect to the local instance correctly when it is up.
- When the database is unavailable, reconnect automatically and return a clear error (503) instead of an unhandled 500.
- Explain why this error happens in local Node.js and Mongoose setups.

## Phase 5: Production audit

- **Live dropdowns.** `/api/auth/signup-options` reads departments from MongoDB, so real users never see an empty list or an "Internal Server Error". The invoice "Select PO" dropdown reads live PO records.
- **Vendor PO filter.** When a vendor submits an invoice, the PO dropdown lists only POs awarded to and accepted by that vendor. A vendor never sees another vendor's POs.
- **Active and past POs.** The PO dashboard has Active and Completed/Past tabs or filters, covering completed, closed and fully paid POs. This is for Procurement, Finance and Vendors.
- **Award to PO.** Audit the RFQ award end to end. A genuine PO must be saved in MongoDB and appear immediately on the right dashboards.

## Phase 6: Vendor privacy

- Only the winning vendor sees that an RFQ was awarded, and only they see the PO reference.
- Losing vendors never see who won, that the RFQ was awarded, or the PO. They see their own bid history and that the RFQ has closed, with no competitor data.

## Phase 7: Workflow completeness review

Check that the flow is complete:

> requester raises the request → HOD approves → Procurement creates the RFQ → vendors bid → evaluation and PO → delivery and invoice → Finance verifies and pays

Fill in any missing enterprise steps, such as the GRN, quality inspection, partial shipments and multi-level financial approvals. Phase 8 builds these.

## Phase 8: Hospital go-live

**UI clarity**
- Procurement pages and all relevant tables show the vendor's name and the item name from their bid.
- Wherever a PO is chosen (GRN and elsewhere), the dropdown label reads `PO Number | Vendor Name | Company Name | Product/Item | Date/Time`.
- Procurement, vendor quote, order and invoice views show the price as `Actual Amount + Tax Amount = Total Amount`.
- Replace blocking pop-up alerts, such as the one shown when a vendor is selected, with toasts or inline confirmations.

**Journey path with blocking**
- A journey path at the top of each dashboard. It depends on the role: vendors see their RFQ-to-payment milestones, and internal staff see their approval tracks.
- Each step shows where work is stuck, e.g. "Pending at [Department / User]".
- If an action depends on another authority, its buttons are locked for everyone else and a banner says: *"Action locked: Process/Approval pending at [Department / User Name]. Please wait until completion."*

**Hospital features**
- **Batch, expiry and serial numbers.**
  - Captured on GRN lines (`POST /grn`) and in inventory.
  - Expired items are blocked, and there is a near-expiry report.
- **QC and quarantine.**
  - Endpoints: `GET /qc/inspections` and `POST /qc/inspections/:id/decision`.
  - Goods can be invoiced only after QC approves them.
  - QC is done by Store. [Changed in Phase 9.]
- **Technical evaluation.**
  - Endpoints: `PATCH /sourcing/bids/:bidId/technical-review` and `POST /sourcing/rfqs/:id/open-financials`.
  - Only technically qualified bids are ranked. **[Phase 23: review is optional; only disqualified bids are left out.]**
- **Budget re-check at award.** `POST /sourcing/rfqs/:id/award` refuses an award that exceeds the budget, or escalates it with a warning dialog.
- **[Removed in Phase 23]** Short-close a PO.
- **Vendor licences.**
  - Endpoints: `POST /vendors/me/documents` plus verification endpoints.
  - Expired licences block bids and awards, and vendors get expiry alerts.
  - **[The licence section on RFQs is removed in Phase 11.]**
- **Bank payments.**
  - A real bank integration in `bank.service.ts`.
  - A `POST /treasury/payments/webhook` endpoint and a queue of failed payments.
- **Further workflows:**
  - Returns (`POST /grn/:id/returns`)
  - Debit and credit notes (`POST /invoices/:id/debit-notes`)
  - Exception decisions
  - Service and commissioning sign-off
  - PR and payment approval chains under DoA
  - Emergency purchases (`isEmergency`)

## Phase 9: Role consolidation

- Remove the separate Quality Control, Accounts Payable and Treasury accounts, profiles and dashboards.
- Keep their responsibilities and move them:
  - QC inspection is done by **Store** during the GRN.
  - The 3-way match, payment approvals, tax checks and payment release are done by **Finance**.
- Final roles: Requester, HOD, Procurement, Store, Finance, Auditor, Admin, Vendor. Leave their workflows, buttons, permissions and dashboards exactly as they are.
- Keep all earlier UI work: rich PO dropdowns, price breakdowns, toasts, and journey paths with locks.

## Phase 10: Journey matches the merged roles

- Remove every journey step, stage or blocker that belongs to QC, AP or Treasury.
- Goods receipt and inspection becomes a single step owned by Store.
- Invoice verification, the 3-way match, tax checks and payment release are grouped under one Finance stage.
- Every lock and "pending at" message names an active role only.

## Phase 11: Twelve UI and workflow changes

1. **Journey colours:** completed steps blue, pending steps yellow.
2. **Popup forms:** New PR and the other core forms open as popups over the current page instead of on a separate page.
3. **Your action:** keep the "Your action" text on the journey and put a **"Go to task"** button next to it.
4. **[Removed in Phase 14]** A message box after an action, for notifying the next person.
5. **No licence section:** remove "Licences a vendor must hold, verified and current" from all RFQ and tender pages.
6. **[Replaced in Phase 13]** A "Start Bidding" button on approved PRs.
7. **Mandatory department:** a PR must have a department, so it routes to that department's HOD.
8. **Item types:** keep General goods, Drug / consumable (batch & expiry), Device (serial numbers), Equipment (serials & commissioning) and Service. Add:
   - Surgical Instruments
   - Capital Equipment / Medical Assets
   - Laboratory Reagents & Lab Supplies
   - IT & Electronics
   - Maintenance & Facility Items
9. **Item autocomplete:** typing an item description suggests matching items from the master catalog or inventory.
10. **Auto-fill:** picking a suggestion fills in its UOM (e.g. EA) and standard estimated unit price. **[Item Code removed in Phase 29.]**
11. **Justification dropdown:** common reasons such as "Urgent stock restock", "Monthly consumption items" and "Emergency clinical requirement", plus a custom text option.
12. **Font:** Poppins on every page, component, button and modal.

## Phase 12: Explain the workflow

Give a short plain-bullet explanation of the updated flow. It should cover:
- Live PR submission, with no drafts.
- Pending and completed journey statuses.
- The PR chat and its read receipts.
- Starting an RFQ from a PR, and the two bidding options.
- That completion popups have been removed.

## Phase 13: Journey, drafts, RFQ start and access

1. **Full journey.** Every PR shows its whole journey from the start; future steps are not hidden. Step text is specific: a pending step reads like "Waiting for HOD review", a finished one like "HOD approval completed".
2. **No drafts.**
   - Remove "Save as Draft". A submitted PR goes live straight away.
   - Each PR gets **Edit** and **Cancel** buttons after submission.
3. **PR chat.** Each PR has its own message thread. Every authorised user involved can post and see the full history. Read status uses WhatsApp-style ticks.
4. **Initiate RFQ.**
   - The PR tab lists every PR, each with its own working **"Initiate RFQ"** button.
   - Remove the standalone "New RFQ" form entirely.
   - "Initiate RFQ" opens the RFQ form pre-filled with that one PR's details only.
5. **Two ways to open bidding:**
   - **Publish to all vendors:** the RFQ appears under open RFQs for every registered vendor.
   - **Invite past vendors:** a list of past vendors to tick, and only those vendors receive the private invitation. Nothing is broadcast.
6. **Access.** Fix every routing and role-check bug. Every role should reach its own dashboards, modules and PR or RFQ actions: Requester, both HODs (IT and Ops), Procurement, Finance and Vendor. Authorised users must never hit an unexpected "Access Denied" page or a blank or false permission block.

## Phase 14: No popups, Start Chat, exact step labels (final)

1. **No completion popups.**
   - Remove every automatic completion message, reminder card and forced prompt that appears after a step such as HOD approval or a status change.
   - This includes the "message the next person" dialog and the Messages card.
   - Actions complete directly, with no interruptions, for every role.
2. **Start Chat.**
   - Every PR journey card on the dashboard has a **"Start Chat"** button placed **directly below "Go to task"**.
   - It opens a shared chat for that PR alone, and the same thread also appears in the PR view (`PrDetail.tsx`, `Workflow.tsx`).
   - Requesters, IT and Ops HODs, Procurement, Finance and Admin collaborate there in real time.
   - Read receipts: a single ✓ means sent and a blue ✓✓ means read. Hovering shows who read it.
   - Messages and read receipts are stored by the `PrMessage` model (`PrMessage.ts`) and handled in `requisition.controller.ts`.
3. **One exact label per step.**
   - A pending step shows a single, exact status, such as "HOD approval pending: waiting for HOD review", with no duplicate tags.
   - It changes to the completed text, such as "HOD approval completed", only after the step has actually been done.

## Phase 15: Resume, check and fix only what is broken (7 Nov)

**This phase adds no new features.** It confirms Phase 14 and tells the builder how to work:
- Do not rewrite features that already work, and do not regenerate code that already exists.
- Look at the current state of the work and find the tests that still fail and any unfinished edge cases, such as cancelling a PR.
- Fix only what is broken. All database flows and tests must pass cleanly.

It restates the Phase 14 requirements:
1. No task-completion popups, reminder cards or forced prompts after a step.
2. Every journey card keeps its PR chat, with ✓ for sent and a blue ✓✓ for read, and who read it shown on hover.
3. Step labels clearly separate pending from completed.

Also: when a confirm dialog has its own Cancel button for closing it, the confirm button must have a different name. For example, cancelling a PR asks the user to confirm with **"Cancel PR"**.

## Phase 16: Deploy on Vercel (12 Nov)

**[Removed in Phase 17: all Vercel-specific setup was taken out. Do not build this phase.]**

Build the project for Vercel and list the environment variables it needs.

**Deployment shape**
- Use one Vercel project with two services: the Vite frontend and the Express backend.
- `/api/*` goes to the backend. Every other path serves the frontend.
- Client routes such as `/requisitions` fall back to `index.html`, so reloading or opening a deep link works.

**Backend entry for Vercel**
- The backend gets its own serverless entry file, `backend/src/vercel.ts`.
- It exports the Express app and connects to MongoDB on the first request, reusing that connection afterwards.
- It runs the startup migrations once per instance.
- If MongoDB can't be reached, the request gets the usual 503 and the next request tries to connect again.
- Local development and `npm start` keep using `server.ts`, unchanged.

**Build**
- On Vercel, the backend's build step only typechecks.
- That way Vercel bundles from the serverless entry instead of picking up a compiled `dist/app.js`.

**Environment variables**
- `MONGO_URI` must point at a hosted MongoDB, such as MongoDB Atlas, that accepts connections from Vercel.
- `JWT_SECRET` is required.
- `INTERNAL_SIGNUP_CODE` allows staff signups in production.
- `BANK_API_URL`, `BANK_API_KEY` and `BANK_WEBHOOK_SECRET` enable real payments; without them, payment release is refused in production.
- `CLIENT_ORIGIN` should be the site's address.
- The rest are optional and have defaults.

## Phase 17: Remove the Vercel setup (12 Nov)

- Remove only the Vercel deployment files: `vercel.json`, `backend/src/vercel.ts`, and any build overrides or build output added for Vercel.
- Do not change core backend logic, frontend routing, database connections or workflow files.
- The project must stay clean and fully working for local development (`npm run dev`).

## Phase 18: One root directory for Vercel (12 Nov)

- Vercel's Git import must detect a single deployable directory, the repository root, instead of separate `frontend` and `backend` ones.
- Use one `package.json` at the root with every dependency and script. `backend/` and `frontend/` keep their code but have no `package.json` of their own.
- Local commands stay the same: `npm run dev`, `seed`, `build`, `typecheck` and `test:e2e`.
- Deploy from the root as one Vercel project:
  - `vercel.json` builds the frontend.
  - `api/index.ts` serves the backend under `/api`, connecting to MongoDB on the first request.
  - Client routes fall back to `index.html`.
- Do not change backend logic, frontend routing or database code.

## Phase 19: Demo accounts on the live database, and push to main (12 Nov)

- Check the seed script and make sure every demo test account works on the live (hosted) database. These are requester, hod.it, hod.ops, procurement, procurement2, store, finance, auditor, admin, vendor1 and vendor2, all with password `Password@123`.
- The seed script wipes all Pulse Save data before recreating the demo data, and it refuses to run with `NODE_ENV=production`. To seed a hosted database, run `npm run seed` locally with `MONGO_URI` pointing at it. Do this only when its existing data may be lost.
- Check git status, commit all the latest changes and fixes with a clean message, and push to `main`.

## Phase 20: Demo login chips on the live site (12 Nov)

- The one-click demo chips (requester, hod.it, hod.ops, procurement, procurement2, store, finance, auditor, vendor1, vendor2, admin; password `Password@123`) must appear on the deployed Vercel site, not only locally.
- They were hidden because they rendered only in development builds. Production builds must include them too.
- Optional: setting `VITE_HIDE_DEMO_LOGINS=true` at build time hides them once real users go live.
- Push the fix to GitHub (`main`) so Vercel redeploys.

## Phase 21: Debug "The database is temporarily unavailable" on Vercel (12 Nov)

- Check the backend's connection error handling and how `MONGO_URI` is read from the environment.
- Make `/api/health` report database connectivity in enough detail to debug a live deployment:
  - the connection state;
  - whether `MONGO_URI` is set;
  - the host and database, without credentials;
  - the last connection error, with a hint for the likely fix;
  - whether `JWT_SECRET` is set.
- Read `MONGO_URI` safely: trim spaces, line breaks and wrapping quotes.
- On Vercel, never fall back to the local database address or the development JWT secret. Report a missing value instead.
- Push the fix to `main`.

## Phase 22: Analyse 12 changes before building (13 Nov)

- Inspect the codebase and explain, for each of 12 changes: what was understood, how it works today, what will change, the workflow afterwards, and what stays untouched.
- Do not edit anything until the plan is approved. Ask only questions that genuinely need a decision.

## Phase 23: Simplified PR-to-GRN workflow, universal chat and display changes (13 Nov)

1. **PR edit until HOD approval.** The requester can edit their PR only until the HOD approves it. Enforced in the UI and the API. A rejected PR stays editable for resubmission.
2. **RFQ Initiated.** Once a PR has an RFQ, "Initiate RFQ" is replaced by an **RFQ Initiated** label and a **View RFQ** button that opens that exact RFQ, expanded, under RFQs & Bids. Duplicate RFQs stay blocked.
3. **[Replaced in Phase 27: the two-envelope tender and technical review are removed entirely]** **No mandatory Qualify/Disqualify gate.** Procurement can open the financials of a two-envelope tender without reviewing every bid. Technical review stays optional; disqualified bids are still not ranked or awarded. Prices stay sealed until opened, and vendors never see rival prices.
4. **One Procurement user.** Remove the `procurement2` demo account from the seed, login chips and tests (never delete it from a live database). The journey no longer has separate "PO approval" and "PO issued" stages: one **"PO generated"** step, which waits on HOD/Finance only when the PO is above Procurement's authority.
5. **Automatic PO.** Selecting the winning vendor generates the PO. If its Procurement approval level is within the Procurement user's DoA authority, it is approved automatically, and a PO with no further levels is issued at once. HOD/Finance levels, budget checks and escalations still apply, and the final approval issues the PO automatically.
6. **No vendor acknowledgement.** PO generated → Store GRN. Vendors can invoice as soon as the PO is issued. Vendors still see their POs.
7. **Remove Short-close and Deactivate.** Remove the PO short-close action and the PR deactivate action completely (buttons, endpoints and UI). Leave the Admin user and DoA-rule activate/deactivate toggles untouched.
8. **[Icon placement replaced in Phase 24]** **Universal chat icon.** A chat icon with an unread badge for every role (Requester, HODs, Procurement, Store, Finance, Auditor, Vendor, Admin). Counts are per user, exclude the user's own messages, and update on reading. Read receipts: ✓ sent, blue ✓✓ read, hover shows who read it and when. Each role sees only the conversations it is allowed to see.
9. **[Replaced in Phase 29: one Item / Product Name field per line]** **Product title × quantity.** Item lines get an optional product title, shown as "Product title × quantity" in tables, with the description still available. Older lines fall back to the description.
10. **Journey cards.** The PR/PO number in blue, then a labelled Title and a labelled Description. A PO's title is its RFQ title; a PR's description is its justification.
11. **GRN PO dropdown.** Each option: PO number | PO title | vendor name | company | product | description | date and time. The value stays the PO ID.
12. **Live bids first** on the Bidding Dashboard.

## Phase 24: Chat icon on every journey card (13 Nov)

1. Remove the chat icon and central inbox from the sidebar completely.
2. On every PR and PO journey card, replace the "Start Chat" button with a compact chat icon (💬) and a per-user unread badge for that card's conversation.
3. The icon appears on every role's journey cards: Requester, HODs, Procurement, Store, Finance, Auditor, Admin and Vendor.
   - Internal cards open the PR conversation.
   - Vendor cards open the vendor's private conversation with Procurement on that RFQ, which continues once it becomes their PO. Only that vendor, Procurement and Admin take part; the Auditor reads it.
   - **[Replaced in Phase 26: the awarded vendor joins the PR/PO conversation]** Internal PR conversations stay internal. On a card with an RFQ, Procurement, Admin and the Auditor also see a tab per vendor conversation.
   - A vendor sees the buyer's team name, never staff names.
4. Keep the WhatsApp-style read receipts (✓, blue ✓✓, who read it and when on hover) and per-user unread tracking.

## Phase 25: Unread badge missing on the journey chat icons (13 Nov)

- The 💬 icon showed on PR/PO journey cards but its unread badge never appeared. Each icon must show the user's unread count for that card's conversation (1, 2, 3 …) and update as soon as it is read.
- Cause: the API dev server had not reloaded the new chat routes (its file watcher missed the changes in the OneDrive folder), so `/api/chat/unread` returned 404 and the card treated the failure as zero. Restart `npm run dev` after backend changes if the API does not reload by itself.
- A failed unread request must never look like "no unread messages": the journey card says the counts could not be loaded and keeps the last badges shown.

## Phase 26: The awarded vendor joins the PR/PO conversation (13 Nov)

**[Partly replaced in Phase 27: the vendor joins from the moment they are selected, not once the PO is issued.]**

1. **Vendor chat access.** The vendor a PO is awarded and issued to can read the full history of that PR/PO conversation, see replies from internal users, and post in it, with per-user unread badges and WhatsApp-style read receipts.
   - Only for their own live PO: never a losing vendor, never before the PO is issued, and not after their PO is cancelled and the PR sourced again.
   - The vendor sees internal senders and readers by team ("Procurement", "Finance"), never by staff name.
   - The vendor's journey card shows the order conversation and their private conversation with the buyer, each with its own unread count.
2. **Never count your own messages.** A message is unread only for users other than its sender, in every kind of conversation.
3. Run the typechecks and tests afterwards.

## Phase 27: No envelopes, direct vendor selection, vendor chat from the RFQ stage (20 Nov)

1. **Remove the two-envelope and Qualify/Disqualify workflow completely**, backend and frontend:
   - Remove the technical evaluation gate, the Qualify/Disqualify buttons, the technical review scores and remarks, and the "Open financials" step and button.
   - Remove it from the RFQ creation form, the RFQs & Bids panel and the bidding dashboard.
   - Show every submitted bid, with its details and prices, in the bids list as soon as it is submitted. There are no sealed envelopes, and the list refreshes while bidding is open.
   - Put a **Select vendor** button next to every submitted bid. It works during bidding (selecting then closes bidding for every vendor) or after it.
   - Selection still runs the existing checks and generates the PO automatically: a non-L1 justification, licences, the budget re-check and escalation, and DoA.
   - Vendors still never see each other's bids, and a losing vendor never learns of the award.
2. **Vendor chat from the RFQ stage.**
   - An invited vendor has their private conversation with the buyer (Procurement and Admin; the Auditor reads it) from the moment they receive the RFQ, through bidding, selection and the PO stage. It shows the full history and internal replies by team name, lets the vendor send messages, and has per-user unread badges and ✓ / blue ✓✓ read receipts.
   - The selected vendor also joins the shared PR/PO conversation **from the moment they are selected**, not when the PO is issued. They can post there. **[Replaced in Phase 28: they see only messages from their selection on.]**
   - A losing vendor never joins it, and the vendor leaves it if their PO is cancelled.
   - A user's own messages are never unread for them, in any conversation.
3. Update the end-to-end tests, run the typechecks, and make sure every test passes.

## Phase 28: Hide earlier PR messages from the selected vendor, then push (20 Nov)

- In the shared PR/PO conversation, a selected vendor sees **only messages sent at or after their selection** (the RFQ's `awardedAt`).
- Their unread counts exclude everything sent before it, and reading the conversation leaves no read receipt on the hidden messages.
- Every internal message sent on that PR before the selection stays completely hidden from the vendor.
- Internal staff (Requester, HOD, Procurement, Finance, Store, Admin, Auditor) keep the full history.
- Once all tests pass, commit everything, including the Phase 27 changes, and push to `main`.

## Phase 29: Remove Item Code; one Item / Product Name per line (20 Nov)

**Strict constraints**
- Do not change any Pulse Save workflow logic, approval flows, status transitions, permissions or business rules.
- Leave the New Purchase Requisition header fields exactly as they are: Title, Department, Priority, Business justification and the Emergency purchase checkbox.
- Make no other UI, styling or feature changes.

**Changes**
1. **Remove Item Code completely**, in the frontend and backend:
   - Pages, modals and line-item tables for PRs, RFQs and bids, POs, GRN and service sign-off, and invoices and the 3-way match.
   - Mongoose schemas, controllers, validation, catalog suggestions, seed data and API payloads.
   - Item codes already stored on existing lines are removed on start-up.
   - Stock is keyed by the item name, as items without a code already were.
2. **One Item / Product Name field per line**:
   - The New PR line-item table becomes Item / Product Name (with the catalog autocomplete), Type, Qty, UoM, Est. unit price and Line total. The separate Item Code, Product title and Description columns are gone.
   - Downstream RFQ, vendor bid, PO, GRN and invoice tables show that single name, with no description line under it.
   - An older line with a separate product title shows, and edits as, that one name.
3. Run the typechecks and update and run the existing tests.

## Phase 30: Clear "Your action" labels and Close Bid & Select Vendor (20 Nov)

**Strict constraints**
- Do not commit or push.
- Do not change workflow logic, validation, status transitions, permissions or business rules.
- Change only labels and wording.

**Changes**
1. **Procurement's journey card during bidding:**
   - RFQ open with 0 bids: "Waiting for vendor bids". This is a passive wait, so it is not shown as Procurement's action.
   - RFQ open with 1 or more bids: "Your action: Close bid & select vendor".
   - Bidding closed and no vendor awarded yet: "Your action: Select vendor".
2. **RfqBidsPanel:**
   - While bidding is open, the button next to each bid reads **"Close Bid & Select Vendor"**. The confirmation dialog says that confirming closes bidding for all vendors and awards that vendor immediately.
   - Once bidding has closed, the button stays "Select vendor".
3. **Audit "Your action" for every role and stage:**
   - "Your action" names what the user actually does: Submit PR, Approve PR, Initiate/Publish RFQ, Close bid & select vendor, Select vendor, Approve the budget escalation, Create PO, Approve PO, Submit bid, Record GRN, Sign off the service/commissioning, Submit invoice, Verify invoice, Ratify the emergency purchase, Verify tax, Approve payment, Release payment, Invoice the rest of the PO.
   - A passive wait is never shown as the user's action; the card shows what it is waiting for instead.
   - Every other role sees the existing "pending at …" message.
4. Update the journey-card and end-to-end tests, run the typechecks, and make sure every test passes. Leave the changes uncommitted.

## Phase 31: "Your action" labels must show on the live dashboard (20 Nov)

- The dashboard still showed raw step names ("Your action: Bidding", "Vendor selected", "Bid submitted").
- Cause: the local API dev server was still running code from before Phase 27, because `tsx watch` misses file changes in the OneDrive folder. The card then fell back to the step name.
- Fixes:
  - The only place that renders "Your action" is the journey card (`TrackView`), used by the dashboard and the PR view. It never shows a raw step name: without an instruction from the server, it shows the card's waiting message instead.
  - When bidding closes with 0 bids (by time or closed manually), Procurement sees "No bids received" as a wait, not "Select vendor".
  - Restart or reload the dev servers so `localhost:5173` serves the latest code. Re-saving `backend/src/server.ts` makes `tsx watch` reload.
- Verify with tests and typechecks, and against the running API. Do not commit or push.

## Phase 32: Remove "Re-run match" from Finance's invoice list (20 Nov)

- On the Invoices page (`/invoices`), remove the **Re-run match** button from the invoice action column.
- Keep **Book liability**, **Reject** and **Add note**.
- Do not change the backend 3-way match, the invoice approval workflow or any business rule.
- Update the tests if needed, run the typechecks, and leave the changes uncommitted.

## Phase 33: Remove "Add note" from Finance's invoice list (20 Nov)

- On the Invoices page (`/invoices`), also remove the **Add note** button (debit/credit notes) from the invoice action column. Only **Book liability** and **Reject** remain.
- Its dialog is then unused in the UI, so it goes too.
- Do not change the backend invoice workflow, the 3-way match, the debit/credit note endpoints or any business rule.
- Update the tests if needed, run the typechecks, and leave the changes uncommitted.

## Phase 34: Final verification and audit (20 Nov)

- Confirm git is clean and `main` matches `origin/main`, and that the Vercel production deployment of the latest commit succeeded and is live.
- Audit every role end to end for leftover `itemCode`, broken links, console errors and stale labels.
- Confirm these all work: the two-envelope removal, Close Bid & Select Vendor, vendor chat and its `awardedAt` filter, the "Your action" labels, "No bids received", and the `/invoices` actions (Book liability and Reject only).
- Fix any remaining edge case, run the tests and typechecks, and push to `main`.
- Fixes found in this audit:
  - Older RFQs and bids still returned the removed two-envelope fields (`technicalEvaluation`, `financialsOpenedAt/By`, `technicalStatus`, `technicalRemarks`, `technicalReviewed*`). They are now cleared at startup.
  - The PR detail view still keyed its "the vendor can read this conversation" notice on "PO generated". It now uses "Vendor selected", like the journey card.
  - Production occasionally answered the first request after an idle spell with 503 "database temporarily unavailable". A new Vercel instance connects to Atlas on its first request and had only 5s to do it. Now an instance's first connection waits up to 10s and is tried twice, with concurrent requests sharing each attempt. After that, every attempt is one ordinary 5s try, so requests still fail fast during a real outage. Local development is unchanged.

## Phase 35: Vendor invoice before the GRN, per-PO Submit Invoice and Create GRN, GRN photos (22 Nov)

**Constraints**
- No extra features or UI beyond the request. Do not change unrelated pages. Leave the changes uncommitted.
- Strict per-PO isolation: each row's Submit Invoice or Create GRN is bound to its own PO (and, for the Store, that PO's own vendor invoice). It never mixes data with another PO.

**Changes**
1. **New order:** PO generated and issued → **vendor invoice** → Store GRN & inspection (or service sign-off) → Finance invoice verification & 3-way match → tax verification → payment release.
   - Remove the rule that blocked a vendor from invoicing before a GRN or sign-off.
   - An invoice ahead of its goods is SUBMITTED with match PENDING (waiting at the Store), not an exception.
   - The match re-runs automatically when a GRN or sign-off is recorded.
   - The journey for every role, and the dashboard's Pulse Save flow bar, follow the new order.
2. **Vendor:**
   - "Your action: Submit invoice" → Go to task opens `/purchase-orders`.
   - Each PO with something left to invoice has **Submit Invoice** on its row. It opens the invoice popup fixed to that PO and filled in from it: PO, vendor, lines and quantities open to invoice, prices, GST and totals. The vendor enters only the invoice number (and date).
   - Remove **+ Submit invoice** from the vendor's `/invoices`; Finance keeps it for paper invoices.
3. **Store:**
   - "Your action: Record GRN" → Go to task opens `/purchase-orders`.
   - Each PO whose vendor has invoiced has **Create GRN** on its row. It opens the GRN popup fixed to that PO and filled in from its oldest invoice with goods still to arrive: PO, vendor, invoice / challan number, and received quantities. Inspection fields stay editable.
   - **Attach Photo**, before the submit button: JPEG, PNG or WebP, one or more, with thumbnails and ×. Photos are compressed in the browser (about 4 MB in all, inside Vercel's request limit), stored on the GRN, and shown in the expanded GRN under Recent GRNs.
   - Remove only **+ Receive goods** from `/grn`; everything else there is unchanged.
4. Update the tests (journey order, early invoices waiting and re-matching, two-PO isolation, photos). Run `npm run typecheck`, `npm run test:e2e` and `npm run build`.

**Decisions confirmed before building**
- Finance keeps its own Submit invoice.
- There is no backend block on a GRN before the invoice; the Create GRN button appears only once the PO has an invoice.
- Quantities stay editable for partial dispatches and short deliveries.
- Photos show on `/grn` only (Store, Auditor, Admin).
- Service-only POs go Invoice → HOD service sign-off.

## Phase 36: Bidding end/close date, boxes on the vendor invoice, Store's View Invoice (22 Nov)

**Constraints**
- Nothing beyond the request; no unrelated pages. Leave the changes uncommitted.
- Strict per-PO isolation: boxes and View Invoice come only from each PO's own invoice.

**Changes**
1. **Bidding date on the journey (all roles):**
   - The Bidding step shows the RFQ number and the bidding date: "RFQ-… · Ends 22 Nov 2026" while open, "· Closed 22 Nov 2026" once closed.
   - The date is the RFQ's closing time: the deadline, or the moment a vendor was selected early. A manual close keeps the scheduled date.
   - The vendor's "Bidding closed" step shows the same date.
2. **Boxes / cartons on paperwork:**
   - A whole-number field (0 or more, default 0) on the vendor's Submit Invoice popup, saved on the invoice.
   - The Store's Create GRN popup fills "Boxes / cartons on paperwork" from that PO's invoice. "Boxes / cartons counted" stays the Store's own count.
3. **View Invoice (Store, `/purchase-orders`):**
   - On every PO with a submitted vendor invoice, both while its GRN is pending and after it, a **View Invoice** button opens a read-only bill for that PO's own invoice(s).
   - The bill shows: invoice reference, vendor invoice / challan #, date, status, PO #, vendor and contact, boxes on paperwork, and the item lines (name, quantity, unit price, GST %, line total), with subtotal, total tax and grand total.
   - The data comes with the PO row, for the Store only. The Store still has no Invoices tab.
4. Update the tests, run `npm run typecheck` and `npm run test:e2e`. No browser walkthrough.

## Phase 37: View Photos (N) on Recent GRNs, with a zoomable viewer; commit and push (22 Nov)

- On `/grn` Recent GRNs, each GRN with photos shows **View Photos (N)** on its own row. A GRN without photos leaves that cell empty.
- The button opens a popup for that GRN only, titled `Photos: <GRN #> · <PO #>`, with a Close button. It shows the selected photo large, with zoom in, zoom out and reset; clicking the image toggles zoom, and you scroll to pan when zoomed in. With several photos, Previous/Next and thumbnails switch between them.
- The GRN # expand stays as it was.
- Run the typecheck, end-to-end tests and build, then commit all accumulated changes (Phases 35–37) and push to `main`.

## Phase 38: Recent GRNs table must not overflow its card (22 Nov)

- On `/grn`, the Recent GRNs table ran past its card's right edge, hiding the Photos column and its View Photos (N) button.
- Fix: the table scrolls horizontally inside the card, and the Photos column sits right after GRN #. Nothing else changes.
- Run the typecheck and build, then commit and push to `main`.

## Phase 39: Interactive technical architecture page (2 Dec)

Build `architecture.html` at the repo root: one self-contained HTML file, with only Google Fonts loaded externally and no build step. Research the real code first, then build. It explains the system to a new teammate or a non-technical manager and includes:
- an animated SVG system diagram: people, the web app, the API, MongoDB Atlas, outside services, hosting boundaries, plus removed and not-connected parts;
- 3–5 playable journeys, with a moving packet, focus mode, a step list and a details panel;
- "Show whole system" (an ambient mode);
- inventory, notifications, design-decision and environment-variable sections (names only, never secrets).

Verify in a headless browser: no console errors, journeys play and loop, screenshots at 1440×900 and 390×844, and a secret scan.

## Phase 40: Publish architecture.html on GitHub Pages (2 Dec)

- Publish the page publicly: an orphan `gh-pages` branch holding only `index.html` (the architecture page) and `.nojekyll`. `main` is untouched.
- Live at `https://ivyhuts-digital-suite.github.io/p2p_workflow/`. Republish to `gh-pages` after editing the page.

## Phase 41: Fix intermittent cold-start 503s on Vercel and the unread-count banner (2 Dec)

1. **Vercel API connection** (`backend/src/config/db.ts`, `api/index.ts`):
   - Cache the connection attempt on `globalThis`, shared by concurrent requests; a failed attempt is forgotten so the next request tries again.
   - Connection settings: `maxPoolSize: 5`, `serverSelectionTimeoutMS: 15000`, `connectTimeoutMS: 15000`, `socketTimeoutMS: 30000`.
   - Two quick retries, 1 s apart, on `MongoNetworkError` and `MongoServerSelectionError`.
   - `connectDB()` runs before every `/api/*` request whenever `readyState !== 1`. Start-up migrations run once per instance.
   - Local development keeps its own reconnect loop and immediate 503s.
2. **Frontend:**
   - The shared API client retries a 503 once after 1.5 s.
   - The 15 s unread-count poll quietly keeps the last counts on a 503 or network failure, with no banner, and tries again on the next tick. Other errors still show the notice.
3. Run the typecheck and build, then commit and push to `main`.

## Phase 42: Dedicated local dev ports 5001 and 5174 (10 Dec)

- Local development uses its own ports so it never collides with other projects on 5000/5173:
  - the API defaults to **5001** (still overridden by `PORT`), and `backend/.env` / `.env.example` set `PORT=5001`;
  - Vite serves on **5174** and proxies `/api` to `http://localhost:5001`;
  - the CORS default origin is `http://localhost:5174`.
- MongoDB and the Vercel deployment are unaffected.
- Typecheck, build, commit and push. Verify locally (`:5001/api/health` and `:5174`) and on Vercel (site, `/api/health`, login, Pulse Save branding).

## Phase 43: Dark purple + yellow-gold UI polish (18 Dec)

The user chose to restyle this app, which was light with a blue primary, to a dark purple + yellow-gold theme. No changes to logic, API calls or routes; leave uncommitted for preview.
1. **Surfaces:** a near-black plum canvas; a distinct sidebar with a `1px rgba(255,255,255,.07)` right border; raised purple cards, panels and tables with `1px rgba(255,255,255,.08)` borders and a gentle hover highlight; thin, low-opacity dividers.
2. **Active nav:** a 3px gold left bar on a soft purple-to-gold gradient pill.
3. **KPI cards:** bigger, bolder tabular figures; each icon in a soft gold rounded square; a muted sub-label worked out from the same counts; a gold accent when something waits on the user.
4. **Buttons:**
   - primary CTAs are solid gold, with a soft glow on hover;
   - secondary buttons are clean outlines;
   - row and card primary actions are gold-tinted;
   - destructive actions are a muted ghost style with a red tint on hover (a dialog's destructive confirm stays red).
5. **Attention and chips:** "your action" journey cards and the leading bid row get a 3px gold left accent on a warm tint; status chips get a dot icon, border and hover; tables get tabular amounts, row hover and roomier padding.
6. **Kept on purpose:** the blue read-receipt ticks and red for errors.


## Phase 44: Fix login locally (`5174`/`5001`) and on Vercel (18 Dec)

Find the exact root cause of the failing login, both locally and on the live site, then apply a minimal safe fix. Do not change business logic, user roles, schemas, or unrelated features and routes.
1. **What to check:**
   - backend auth: `login`, `me` and `refresh`, token handling, `CORS_ORIGIN`, `JWT_SECRET`, and `MONGO_URI` / database readiness;
   - the frontend login page and API client: `baseURL`, the Vite proxy to `:5001`, and the Authorization header;
   - whether the port change or the Pulse Save rename broke anything.
2. **Verification:** typecheck, build, and test login locally (200 with a token) and on Vercel. Commit and push only if there is a real code fix.

## Phase 45: Journey card polish (18 Dec)

Keep the purple + gold palette. No changes to API calls, RBAC or workflow logic; leave everything uncommitted for preview.
1. **Step pills:** compact rounded-rectangle pills, at least 32px tall, so one-line and two-line pills align. The active gold pill gets dark high-contrast text and a subtle border and glow.
2. **FINANCE group:** a thin border, even padding and gap, and the row vertically centred so the "Closed" pill lines up.
3. **Card header:** the PR/PO ID in a compact monospace badge, the title in bold white beside it, and the description in muted grey below. Drop the uppercase "Title" and "Description" labels. The pending label and chat icon stay top right.
4. **Summary strip:** three KPI cards above the journey list (Total requests, Pending your action, Completed), worked out only from the journey list already loaded.

## Phase 46: Match the canvas to Pulse Track (18 Dec)

Change the main page background to Pulse Track's near-black plum (`#100A15`). Cards stay slightly raised above it, with subtle `1px solid rgba(255,255,255,0.08)` borders. Do not change layout, buttons, API calls or logic, and leave everything uncommitted.

## Phase 47: Softer sidebar divider (18 Dec)

Make the sidebar's right-edge divider much softer: `1px solid rgba(255, 255, 255, 0.06)` instead of the bright line. Change nothing else. The screenshot was of Pulse Track (`hospital-claim-saas`), so the change went into its `Sidebar.tsx`.

## Phase 48: Journey and KPI cards on the FINANCE plum (18 Dec)

Give all PO/RFQ journey cards and the three journey KPI cards the FINANCE box's deep plum surface. Keep the `1px solid rgba(255,255,255,0.08)` card borders. Keep the nested FINANCE box distinct with a `1px dashed rgba(255,255,255,0.12)` border and a slightly lighter tint. Do not change layout, pills, API calls or logic, and leave everything uncommitted.

## Phase 49: Clickable journey summary filters (18 Dec)

Make the three "Your journey" summary cards clickable filters for every role, in the shared journey component, using only the journey data already loaded. Do not change business logic, `isMyTurn` rules, routes or card layouts.
1. **Total requests:** the default; shows every card.
2. **Pending your action:** shows only cards where it is the user's turn, or "No actions pending for you." when there are none.
3. **Completed:** shows only cards that count as completed.
4. **Feedback:** a pointer cursor, a hover state, keyboard focus, `aria-pressed`, and a highlight on the selected card.
5. **Ship:** typecheck, build, then commit and push to `main`.

## Phase 50: Sign-in page restyle to match "Your journey" (18 Dec)

Restyle only the sign-in page and its Quick Reference Guide. Visual styling only: no changes to login logic, one-tap handlers, fields, routes, API calls or guide text.
1. **Surfaces:** the journey page's dark plum background and card surfaces, with purple-tinted card borders.
2. **Role cards:** a muted purple card with a hover glow; when selected, a gold border with a gold tint and glow, and white text.
3. **Inputs:** a dark background, a purple-tinted border and a gold focus ring.
4. **Sign-in button:** solid gold with bold dark text, and a muted gold version when disabled.
5. **Demo pills:** styled like the completed purple step pills.
6. **Ship:** typecheck, build, then commit and push to `main`.

## Phase 51: Royal purple + warm gold brand palette (18 Dec)

Restyle the whole app to the royal purple + warm gold brand theme shown in the IVYhuts "Pulse" screenshot. No changes to routes, API calls, RBAC, workflow logic or layout, and leave everything uncommitted for preview.
1. **Canvas:** a richer royal plum (`#160b24` to `#1c0e2e`) with a soft violet radial glow at the top right.
2. **Dividers:** a distinct dark plum sidebar with a crisp right divider (white at 12%), and crisp horizontal dividers (white at 10%).
3. **Surfaces:** raised purple cards with `1px rgba(255,255,255,0.08)` borders and hover highlights. Nested boxes stay darker or get a dashed border.
4. **Gold:** bright warm gold (`#f5c542`) on primary buttons, the active nav item, focus rings, key badges and active step pills, with dark text on solid gold. Disabled states stay muted.
5. **Text:** white headings and grey-lavender secondary text, with strong contrast.

## Phase 52: Uniform gold-edged journey cards (18 Dec)

Give every PR/PO/RFQ journey card, for all roles, the same plum surface and a subtle warm-gold edge, like Pulse Track's email review cards. No changes to routes, API calls, RBAC, logic or layout, and leave everything uncommitted.
1. **Left bar:** remove the thick gold left bar that only "your action" cards had.
2. **Edge:** every card gets a thin `1px solid rgba(245,197,66,0.35)` border, a soft `0 0 0 1px rgba(245,197,66,0.12)` gold halo, and a faint gold-to-plum tint from the left.
3. **Kept:** the gold step pills, "Go to task" buttons, purple completed pills and the typography stay as they are.

## Phase 53: Softer, uniform gold edge on journey cards (18 Dec)

First check whether the gold edge appears only on cards with a "Go to task" action. It doesn't: Phase 52 already made it uniform for every card and role. Then soften it: a `1px rgba(245,197,66,0.25)` border, a very faint `0 0 12px rgba(245,197,66,0.05)` glow and a lighter gold tint. No changes to routes, API calls, RBAC or logic, and leave everything uncommitted.

## Phase 54: Phase 53 clean-up and verification (18 Dec)

Remove the unused "your action" class name (`journey-mine`) from the journey card component. Confirm that every journey card, for every role, has the same softened gold border, faint glow and 4% tint, with no override on "Go to task" cards. Confirm the canvas, card surfaces and buttons match the royal plum + gold theme. Leave everything uncommitted.

## Phase 55: Fix `EADDRINUSE :5001` on `npm run dev` (18 Dec)

The user's `npm run dev` failed: the API could not bind port 5001 (`EADDRINUSE`), so the Vite proxy got `ECONNREFUSED` on `/api/auth/login`. Port 5001 was held by the test API Claude had started in Phase 44 and left running (pid 6680 and its children). Claude stopped only that process tree. No code changes.

## Phase 56: Admin > Settings: Gmail and Google Drive connections, known addresses (23 Dec)

Phase 1 of the email work. Settings only: no 30-second poller, Mailbox page or Gemini classification yet. After a review that listed the risks, the user approved the build with all recommended fixes, and answered four questions: put the page at `/settings`, strictly Admin-only; request `gmail.readonly`, `gmail.send` and `drive.file`; include a Disconnect button; keep known addresses as plain emails with an optional vendor link. Not committed or pushed yet.
1. **Storage:** one `IntegrationSettings` document for the company (the app has no tenants). Refresh tokens are encrypted with AES-256-GCM (fresh IV each time, the field name bound in), and are not selected by default.
2. **Routes** under `/api/admin`, ahead of the existing admin routes, each with its own guard:
   - `GET /settings/integrations` (status);
   - `PUT /settings/known-addresses`;
   - `GET /integrations/:kind/connect`, which returns `{ url }` as JSON because a redirect cannot carry the bearer token;
   - `POST /integrations/gmail/check-now` (a real Gmail profile call, then the timestamp);
   - `POST /integrations/:kind/disconnect` (revokes at Google, then clears);
   - public `GET /integrations/{gmail,drive}/callback`, trusting only a signed, single-use state.
3. **Protections:**
   - A strict Admin guard: unlike `authorize`, it does not let the Auditor through on GET requests.
   - The consent state uses its own signing key and a `uid` claim, so it cannot be replayed as a login token.
   - Google errors are reduced to a short code before logging.
   - A refresh token is never overwritten with nothing, and the granted scopes are checked.
4. **Drive status:** a 5-second lookup, cached for 6 hours (1 minute after a failure). A revoked token shows "reconnect needed"; any other failure falls back to "Connected.".
5. **Frontend:** `/settings` with three cards (Gmail, Drive, known addresses), Admin-only in the route guard and the sidebar, in the dark purple + gold theme.
6. **Env:** new keys in `backend/.env.example` and the local `backend/.env` (generated encryption key, never printed). The `GOOGLE_*` values are left blank for the user.
7. **Verified:** typecheck and build pass, 713 end-to-end checks pass (48 new, using a fake Google), and the page was checked in a browser.

## Phase 57: Check for restrictions before adding a second Admin (23 Dec)

The user wanted `preetamsingh5621@gmail.com` added as an `ADMIN`, keeping the demo admin, with a check for restrictions first. Claude found the Single Master Account Policy:
- **Code:** `MASTER_ROLES` covered ADMIN, AUDITOR, FINANCE and STORE, enforced by the unique index `single_master_account` and by the sign-up check.
- **Database (read-only lookup):** the email did not exist, and `admin@p2p.local` was the only Admin.

Claude changed nothing and offered three options.

## Phase 58: Option B: several Admins allowed; new Admin created (23 Dec)

1. **Roles:** `ADMIN` removed from `MASTER_ROLES`, so the unique index now covers only AUDITOR, FINANCE and STORE. A new `SINGLE_SIGNUP_ROLES` list (Admin plus the master roles) keeps Admin self sign-up closed once an Admin exists, because a self-signed Admin is active at once with no spending limit. Further Admins are created by an Admin.
2. **Index migration:** a new start-up step, `ensureUserIndexes()` in `seed/migrate.ts`, drops an old index that still covers ADMIN and rebuilds it. Claude ran it on the live database. A throwaway test confirmed the deployed older code tolerates the new index: index setup logs a conflict, but writes still work and nothing crashes.
3. **Account:** created `preetamsingh5621@gmail.com` ("Preetam Singh", ADMIN, active, the same DoA limit as the demo admin) through the app's User model, so the password is bcrypt-hashed the same way. The password is not recorded here. `admin@p2p.local` was verified byte-for-byte unchanged.
4. **Docs and tests:** README updated. Typecheck and build pass, and 723 end-to-end checks pass (10 new). Not committed or pushed.

## Phase 59: Plan the remaining email and Drive features (23 Dec)

The user asked for a plan, with no code, covering everything left: real Gmail sync, a Mailbox page, Gemini classification, automatic workflow emails with journey breadcrumbs, Drive storage for GRN photos and email attachments, and env cleanup. Claude proposed Phases A to F and asked six questions. No files changed.

## Phase 60: Build Phases A to F (23 Dec)

The user approved the plan with these answers:
1. **Domain:** production is `https://pulsesave.ivyhuts.com`, not `p2p-workflow.vercel.app`. It is used for `APP_BASE_URL` and in docs and links. The user has already set `GOOGLE_REDIRECT_BASE_URL` on Vercel and added the redirect URIs in Google Cloud.
2. **Vercel plan:** Hobby. Cron jobs run once a day; the main sync happens when the Mailbox opens, on Check Mail Now, and every 60 seconds while the Mailbox is open.
3. **Mailbox access:** Procurement, Finance and Admin see all mail; the Auditor sees all, read-only; Store sees only PO-matched mail; Requester, HOD and Vendor get no Mailbox.
4. **Gemini:** approved for trimmed content. Rules run first, Gemini is optional behind `GEMINI_API_KEY`, and it only suggests links for a person to confirm.
5. **Outbound email:** `EMAIL_PROVIDER=off` by default until the user switches it to `gmail` on Vercel.
6. **Process:** commit Phases 56 to 58 as a checkpoint first (done: `ea12b0e`), then build A to F continuously and report at the end. Do not push.

## Phase 61: Gemini key, local commit of Phases A to F, final checklist

The user asked for three things, with nothing pushed to GitHub:

1. Add `GEMINI_API_KEY` to the local `backend/.env` (it is already a Production Secret on Vercel). Put a comment above `GEMINI_API_KEY` in both `backend/.env` and `.env.example` explaining that it is used mainly for email segregation: sorting incoming mail into quote, invoice, delivery/GRN, query, spam and other, and suggesting PR/RFQ/PO/vendor links on top of the fixed keyword and attachment rules. It stays strictly a suggestion layer and never links anything without a person confirming.
2. Commit Phases A to F locally. Do not push.
3. Give a final status checklist in two parts: the code and repo side (commit hash, clean working tree, nothing pushed) and the remaining manual steps for the user (`APP_BASE_URL`, `CRON_SECRET`, Google Cloud APIs and OAuth production status, testing, push and deploy).

## Phase 62: Verify the local Gemini key

The user asked to check `backend/.env` for `GEMINI_API_KEY`, add it with the email segregation comment if it was missing, empty or commented out, check whether any other `.env` file (such as a root `.env`) is needed or read by the backend, and report the exact file and line. No commit or push.

## Phase 63: Fix the Vercel TypeScript error in admin.validation.ts

Vercel deployment logs showed `admin.validation.ts(89,11): error TS2769`: the `levels` type `{ level?: number; role?: Role }[]` is not assignable to `{ role: Role }[]`. Redeploying `8d59261` failed on it. The user asked to check `main` at `2ad627b`, fix the `.refine()` type if the error is still there so typecheck and build pass, and confirm before pushing. Do not push yet.

## Phase 64: Commit the Vercel type fix locally

The user asked to commit the 3 changed files (`admin.validation.ts`, `EmailMessage.ts`, `MASTER_PROMPT.md`) locally as "fix: make approval-chain validation type-check on Vercel". Do not push: they will test locally first and say when to push.

## Phase 65: Mailbox at the top of the sidebar, Received and Sent tabs, unread badges

The user asked for three things:

1. Move `Mailbox` from between Finance and Audit & Compliance to the top of the sidebar, between the Pulse Save brand header and Dashboard, with a distinct highlighted style that fits the royal plum and gold theme.
2. Give the Mailbox page two tabs, **Received** and **Sent**, each with an unread badge. The count goes up when an email is received or sent, and clears or updates when the user views emails or marks them as read.
3. Show the total (`receivedUnread + sentUnread`) as a badge on the sidebar `Mailbox` item. It should be visible on every page that shows the sidebar and update as counts change.

Keep existing workflows and tests working, run typecheck and build, and do not commit or push until the user has reviewed and tested locally.

## Phase 66: Mailbox UI clean-up (HTML entities, work mail by default, structured toolbar)

The user asked for three Mailbox improvements without changing existing backend workflows:

1. Decode HTML entities (`You&#39;ve`, `&amp;`, `&quot;`, `&lt;`, `&gt;`, `&nbsp;`) in email previews, snippets and subjects before rendering, safely and without `dangerouslySetInnerHTML`.
2. On the Received tab, hide `Other` and `Spam` by default so only work mail (Quote, Invoice, Delivery/GRN, Query) shows. Add a toggle such as "Show Other" or "Include Other & Spam", and keep the unread badge consistent with the default view.
3. Restructure the cluttered header and filter toolbar to fit the royal plum and gold theme:
   - Row 1: title, status subtitle and Check now.
   - Row 2: Received and Sent tabs with badges, and Mark all as read on the right.
   - Row 3: search, Search button, Category and Status dropdowns.
   - Row 4: compact filter chips (Unread, Not linked, With attachments, Unverified sender on Received only, Show Other) with a collapsible or right-aligned date range.

Keep all tests passing, run typecheck, build and tests, and do not commit or push until the user has reviewed locally.

## Phase 67: Sidebar layout so the sign-out button stays on screen

After the highlighted Mailbox item was added, the sign-out button at the bottom of the sidebar was pushed off-screen. The user asked to fix `Layout.tsx` and `styles.css` by making the sidebar a fixed-height flex column (`height: 100dvh; display: flex; flex-direction: column; overflow: hidden;`) in three parts:

1. A fixed top (`flex-shrink: 0`) with the Pulse Save header and the highlighted Mailbox link.
2. A scrollable middle (`flex: 1; min-height: 0; overflow-y: auto;`) with the links from Dashboard down to Settings and a subtle matching scrollbar.
3. A fixed bottom (`flex-shrink: 0`) with the user block and the sign-out button.

Run typecheck and build afterwards. Do not commit or push.

## Phase 68: Sidebar pinning, automatic sender matching, per-user Mailbox, "View Email Thread" on journey cards

The user asked for four updates, without breaking existing workflows, security rules or tests:

1. **Sidebar layout:** a fixed-height flex column (`100dvh`) with the Pulse Save header and highlighted Mailbox pinned at the top, the links from Dashboard to Settings scrolling independently with a subtle plum and gold scrollbar, and the user block and sign-out button pinned at the bottom. (Already done in Phase 67.)
2. **Automatic email matching:** match incoming mail against the primary email of every registered vendor and every active internal user automatically. Keep the Settings list only for additional or alternate addresses (such as `billing@vendor.com`) linked to a vendor or team.
3. **Per-user Mailbox:** Admin, Owner and Auditor keep full visibility. Other roles (for example Requester, HOD, Store and Finance) get a Mailbox showing only mail relevant to them:
   - Sent: emails triggered or sent by that user, or matching their email address.
   - Received: emails addressed to their email, or linked to PRs, POs or RFQs they own or are involved in.
   - Unread badges count only what that user can see, and no user can view another user's private emails.
4. **"View Email Thread" on journey cards (PR, PO, RFQ):** a button with a count badge (for example `View Email Thread (3)`) that opens a drawer or modal listing the linked Received and Sent emails in chronological order. Opening an email shows the sender, recipients, time, subject, plain-text body with decoded entities, and attachments with preview and download links (including Google Drive links).

Run typecheck, build and tests. Do not commit or push until the user has reviewed and tested locally.

## Phase 69: Plan first: toolbar cleanup, outgoing email UX, API health check, engineering feedback

The user asked for a plan only (no code until they approve; never commit or push), covering:

1. **Mailbox toolbar cleanup:**
   - Keep the Search button.
   - Remove the "Show Other & Spam" chip and keep Other, Spam and All categories in the category dropdown, with "All work mail" as the default.
   - Remove the "Unverified sender" chip, keeping Unread, Not linked, With attachments and Date range.
   - Rename "Open (not dismissed)" to "Active" or "Open".
2. **Outgoing workflow email UX:**
   - Before a workflow email is sent (RFQ, PO, GRN discrepancy, invoice notice), list the record's stored documents (Drive or MongoDB), pre-checked, so the sender can untick any.
   - Use short combined labels on buttons that both act and email (such as "Approve & Send PO", "Issue & Email Vendor", "Send RFQ").
   - After sending, show a toast with sender, recipient and roles, for example `Email sent: From admin@hospital.com (Admin) → To ps123@gmail.com (Vendor)`.
3. **Full API and integration health check:** Gemini (key loaded, calls succeeding, actually used when rules are unsure), Gmail (token decryption, sync, parsing, `EMAIL_PROVIDER`), Drive (OAuth, the "Pulse Save Documents" folder, uploads going to Drive), MongoDB, internal routes and other integrations, presented as a status table.
4. **Engineering feedback:** drawbacks and weak spots, missing pieces for real hospital procurement, and prioritised improvements.

## Phase 70: Build the approved plan: toolbar, outgoing email UX, Gemini, Drive check, database separation

The user approved the Phase 69 report with these decisions ("proceed with development for everything you can fix in code"). The message says both "still NO commit or push" and, at the end, "commit and push to git", so committing waits for an explicit confirmation:

1. **Toolbar (A):**
   - Keep the Search button.
   - Remove the "Show Other & Spam" and "Unverified sender" chips.
   - Rename "Open (not dismissed)" to "Active".
   - Keep "All work mail" as the category default, with "All categories", "Other" and "Spam" in the dropdown.
2. **Outgoing email UX, built in the order B2, B3, B1:**
   - **B2:** combined button labels, shown only while email is on: `Publish & Email Vendors`, `Issue & Email Vendor`, `Submit & Notify HOD`, `Approve & Notify`, `Record GRN & Email Vendor`, `Reject & Email Vendor`, `Release & Email Vendor`.
   - **B3:** a toast after sending, naming the shared inbox and the person and role it was sent for, e.g. `Email sent: From procurement.inbox@... (Pulse Save, for Priya · Procurement) → To ps123@gmail.com (Vendor)`.
   - **B1:** a send dialog before vendor-facing actions only (RFQ publish, PO issue, GRN record, invoice reject, payment release), with basic generated PO and RFQ PDFs next to GRN photos and linked email attachments. The ~15 MB cap and a server-side ownership check apply.
3. **Gemini:**
   - Default model `gemini-3.5-flash-lite`.
   - Re-classify the 2 emails filed as "Other", or provide a one-time command to run locally if the shared Atlas database should not be touched.
4. **Drive:** a safe test upload to "Pulse Save Documents", deleted straight after, or a script to verify it.
5. **Local database separation:** `.env.example` and notes, so local development can point at a separate database name or URI.
6. Run typecheck, build and the tests, then commit and push.

## Phase 71: Commit and push Phases 65–70, then a final verification and audit

The user approved committing everything from Phases 65–70 to `main` as one commit and pushing it to GitHub. After the push (and the deployment, if it can be checked), they asked for a checklist report:
1. **Git:** everything committed and pushed to `main`, `backend/.env` not committed, no secrets leaked.
2. **Integrations and API health:**
   - MongoDB Atlas is healthy, and the 2 old "Other" emails are now Spam (the user ran `npm run mail:reclassify -- --apply` locally).
   - Gemini (`gemini-3.5-flash-lite`) answers without a 503 or timeout.
   - Gmail and Drive tokens and connections are valid, and the Drive folder check passes.
   - The live `https://pulsesave.ivyhuts.com/api/cron/mail` no longer returns 404, and answers properly with and without `CRON_SECRET`.
3. **Anything pending:** what is left to test in the browser, env var mismatches, and recommended next steps.

## Phase 72: Diagnose why a real incoming email does not appear (no code changes yet)

The user sent a real test email to `pulsesaveofficial@gmail.com`. It does not show up on localhost (`EMAIL_PROVIDER=gmail`, the `p2p-database` Atlas database) or on production. They asked for a diagnosis only, with no commit or push, and to wait for confirmation before changing code:
1. Gmail sync and ingestion: does the connected account have the email (Gmail API), and what do `POST /api/admin/integrations/gmail/check-now` and `GET /api/mail?page=1&sync=1` return?
2. Database and filters: is it already in `p2p-database` (perhaps under Other or Spam), or skipped by `MAIL_SYNC_INITIAL_DAYS`, `MAIL_SYNC_MAX_MESSAGES` or the query filters?
3. Is `/api/cron/mail` on production running and returning 200, or failing (401 or 500)?
4. Token validity, sync logs and Gemini classification logs: any silent failures?
Report the exact root cause and the proposed fix first.

## Phase 73: Stop losing mail that Gmail files as spam

The user approved fixes 1–4 from the Phase 72 diagnosis, to be built locally with no commit or push, then typecheck, build and the e2e tests run:
1. Import mail Gmail files as spam (category Spam, marked as Gmail's verdict) instead of skipping it. It stays out of work mail and the badges, and anyone who manages mail can re-file it.
2. Follow label changes as well as new messages, so mail moved into the Inbox (for example "Not spam") is imported, or taken out of Spam if it was already saved.
3. A one-time catch-up script (dry run by default, `--apply` to save) for mail already skipped.
4. E2e tests for all of it.

## Phase 74: Review a cleaner split between Gmail folders and work categories (no code changes yet)

The user proposed separating two ideas that were mixed together: Gmail's folder (Inbox or Spam) and Pulse Save's work categories (Quote, Invoice, Delivery / GRN, Query, Spam, Other). Short real emails in the Inbox (for example "Ananya") were being filed as Spam by Gemini or the rules, while mail Gmail filed as spam (for example "ABC") was skipped. The proposal:
1. Gmail's folder decides Spam: mail with Gmail's spam label is imported as Spam (kept out of work mail and the badges); Inbox mail is never filed as Spam automatically.
2. Gemini and the rules sort Inbox mail into Quote, Invoice, Delivery / GRN, Query or Other only.
3. Mirror label changes (into or out of Spam) on the next sync.
4. A one-time catch-up script (dry run, `--apply`) for the last 7 days, with no duplicates.
They asked for honest feedback (pros, cons, edge cases, changes to filters, badges or how Other behaves) without editing, committing or pushing.

## Phase 75: Build the folder and category split

The user approved all 8 adjustments from the Phase 74 review, to be built locally with no commit or push, and answered the open questions:
1. Show Other by default in the Received view and the unread badge; hide only Spam and Dismissed.
2. Add a daily 7-day Gmail label reconcile to the existing cron.
3. Add a warning on unverified emails that mention bank or payment changes.
Then run typecheck, build and the e2e tests, and give the command that runs the extended catch-up (re-sorting the 6 emails wrongly filed as Spam).

## Phase 76: Review Mailbox access and labelling across roles (no code changes yet)

The user described confusion in the Mailbox: everyone signs in with their own email, but every workflow email is sent from the one shared Gmail account (`pulsesaveofficial@gmail.com`), and the Mailbox shows that shared account. For example, the approval email for Riya's `PR-2026-00009` appears under Sent for both Riya and Harish (HOD), not under Received for Harish. Vendors should only ever see mail exchanged with their own address. Outbound mail should still come from the shared account, with no personal Gmail connections. They asked for honest feedback, without edits, on:
1. Restricting the full Company Mailbox to Admin, Procurement and Finance, hiding it from Requester and HOD, and scoping vendors to their own mail.
2. Keeping it visible but renamed ("Company Mailbox" / "Shared Procurement Desk") with a clear subtitle, still scoping vendors.
3. A role-scoped, per-user view, if better.

## Phase 77: Walk through the real-world email flow (no code changes yet)

Before building Option 3, the user asked how email will really behave once real hospital staff and vendors use their own addresses, based strictly on the code and without edits:
1. Staff: is the login email used only to sign in, or are real emails sent to and received from it? What happens in Harish's real inbox versus in Pulse Save when Riya submits a PR? Where does a staff reply go and how is it handled? Does anything ever go out from a personal address?
2. Vendors: the same questions, plus how a vendor's reply to an RFQ or PO email appears and is linked in the shared mailbox.
3. Blind spots and risks when moving from `@p2p.local` demo accounts to real addresses, and a practical plan for testing with dummy accounts that behave like real users.

## Phase 78: Build Option 3 (role-based Mailbox views) and four real-world fixes

Build locally only, with no commit or push, and without touching `.env`:
1. **Option 3.**
   - Admin, Auditor and Procurement keep the full shared view. It is titled "Company mailbox", with the subtitle "pulsesaveofficial@gmail.com: everything Pulse Save sends and receives". Received and Sent keep the real Gmail direction. No "My mail" switch for now.
   - Requester, HOD, Store and Finance get "My mail", with tabs from the viewer's point of view. Received: emails Pulse Save sent to them, plus incoming mail linked to their records (scoped as today). Sent: emails their own actions sent to other people. An email both triggered by and addressed to them shows under Received only.
   - The unread badge and "mark all read" use the same per-user filter. Journey cards are unchanged. Finance stays scoped. Vendors keep no Mailbox (403) and get no Messages view yet.
2. **Recipient user ids.** Record the recipient user ids on sent email (group emails such as all HODs of a department keep working, each with their own read state). Add a one-time backfill script (dry run by default, `-- --apply` to save, safe to run twice).
3. **Four fixes.**
   - No real sending to `.local`, `.test` or `.example` addresses.
   - Auto-link a reply only when Gmail verified the sender or the sender was one of the original recipients; otherwise it becomes a suggestion.
   - Audience-specific footers: internal, "Approve or reject in Pulse Save: replies don't change the requisition."; vendor, "Submit quotes through the Vendor Portal: emailed quotes are not counted as bids."
   - No fallback to emailing every HOD when a PR has no department.
4. **E2e tests** for all of it, then typecheck, build and e2e, and a report: files changed, test results, the exact backfill commands, and edge cases to check locally.

## Phase 79: Finish the recipient backfill, refresh unread badges at once, and a transaction reset script

Minimal and local only: no refactoring of unrelated code, no change to existing workflows, no commit or push.
1. Run `npm run mail:recipients -- --apply` to backfill the existing sent email (`PR-2026-00009`).
2. When a message or thread is read, or "Mark all as read" is clicked, update unread state at once: the sidebar badge ("Company mailbox" / "My mail"), the Received and Sent tab counts, and the journey card "Check thread" unread dot or count all go down immediately and hide at 0. A new unseen email brings the badge back from 1, driven strictly by the server's unread count.
3. Add `npm run data:reset-transactions` (dry run by default, `-- --apply` to delete).
   - Deletes only transactions: PRs, RFQs, bids and quotes, POs, GRNs and service sign-offs, invoices, payments and treasury, journeys, chat messages, notifications and `EmailMessage` records. Resets document number counters to start from `00001`, and moves the Gmail sync cursor to the current latest `historyId` so old Gmail mail is not imported again.
   - Keeps users, vendors, master data, the Admin, Gmail, Drive and Gemini settings, and all code.
   - Run only a dry run on Atlas, printing the counts; never `--apply`.
Then typecheck, build and the relevant tests, with a brief report: changed files, dry-run output and the `--apply` command.

## Phase 80: Make the 9-step procurement flow run end to end over email

Check the existing code against this flow, say what already works and what is missing, then fill only the gaps (keep all existing features and UI):
1. A team member raises a PR; on submit the HOD is emailed for approval.
2. The HOD replies "approved" (no sign-in); the system verifies the reply came from the HOD and marks the PR Approved.
3. The PR creator floats an RFQ from the platform; every competing vendor is emailed an invitation.
4. Vendors bid in a live reverse auction; when the timer ends the auction closes by itself and takes no more bids.
5. The PR creator reviews the bids, picks the winner and confirms; the winning vendor is emailed.
6. The PO is made in a separate system and emailed to the vendor with the system address in CC; the system reads it, takes the PO document and attaches it to the right PR.
7. The Store emails the GRN (to the PR creator, the central team or others) with the system address in CC; it is attached to the same PR/PO.
8. The vendor emails the final invoice with the system address in CC; it is attached to the same PR/PO.
9. With the PO, GRN and final invoice in, all three are kept side by side on the record and it is flagged for Finance to verify.
Read each document type (HOD reply, PO, GRN, final invoice) accurately so nothing is attached to the wrong PR. Then give a summary of the changes and a simple checklist to test every step end to end.

## Phase 81: Procurement keeps floating RFQs and selecting the winner

Confirmed: do not let the PR creator raise RFQs or pick the winning vendor. The Procurement team keeps doing both (steps 3 and 5 of Phase 80). No code change.

## Phase 82: Four small fixes in user management, the auth screens and the journey card

Without touching existing workflows or unrelated code:
1. The Single Master Account Policy counts only active users: once a user is deactivated, the Admin can create a new active user for the same role or department straight away (user creation and the signup role-availability check).
2. Administration → Users gets a Remove button with a confirmation dialog. An Admin cannot remove their own signed-in account. Removing a user deletes them from the Users table and frees their role or department slot.
3. Every password field (login, signup, Admin's temporary password, reset or change password) gets a show/hide (eye) toggle.
4. The journey card's View Email Thread button shows one unread badge, not two. It clears as soon as the emails are read (in the drawer or the Mailbox) and comes back from 1 when a new unseen email arrives.
Then typecheck, build and e2e, and commit and push to `main` once they pass.

## Phase 83: Stop browser autofill on the auth and user-creation forms, with recent-email suggestions on Login

Without touching existing workflows:
1. Login, Signup and Administration → Create user: `autoComplete="off"` on the form and the email input, and `autoComplete="new-password"` on the Signup and temporary passwords, so the browser does not pre-fill a previous user's details. The fields start empty unless a demo button fills them.
2. Login: remember recently signed-in emails in `localStorage` (emails only, never passwords) and offer them as suggestions in a `<datalist>` on the email field, without filling it.
Start straight away if it makes sense, otherwise give feedback first. Then typecheck, build and e2e, and commit and push to `main`.

## Phase 84: Direct Google Drive upload wherever a document link or file applies

Audit the app for every place users share a document link or could upload a file (vendor licences and renewals, PR attachments, RFQ and quote files, PO, GRN and invoice documents, and so on) and add direct Google Drive upload there, without breaking existing features or the URL link options:
1. A reusable backend upload helper using the connected Drive (the same one as GRN photos and email attachments), filing under "Pulse Save Documents" in subfolders such as `Vendor Documents`, `PR Attachments` and `PO-GRN-Invoices`. Allow pdf, png, jpg, jpeg and webp up to about 5 MB, store the Drive file id or view link on the record, and give a clear error if Drive is not connected.
2. A reusable Choose File control (`.pdf,.png,.jpg,.jpeg,.webp`) wherever there is a document or copy URL field or a "files can't be uploaded here yet" note. Keep the URL input as an alternative (either a file or a link), update the outdated text, show the chosen filename and an uploading state, and let the authorised roles (Requester, HOD, Procurement, Store, Finance, Admin, Vendor) open the files from the lists and detail views.
3. Don't change existing workflows or break URL-based records. Then typecheck, build and e2e, and commit and push to `main`.

## Phase 85: Show how approvals happened, cut FYI emails, plain-language email wording

First a read-only audit and proposal (Journey card approval labels, every outgoing email trigger, email wording, edge cases). Then, with these decisions:
- Remove the "PR approved" email to the requester (#2).
- Email the vendor about a GRN (#10) only when something is rejected or short-received.
- For a refused "Approved" reply, show `Email reply received but not applied: <reason>` on the Journey card AND send the approver a short reply explaining why.
- Keep the award email (#6) and the PO email (#8) separate.

Required changes only:
1. A `source` field (`email` | `portal`) on each PR approval step, backfilled from the "Approved by email reply" remark.
2. Completed Journey steps show how, who and when for every role except Vendor (`Approved via email reply by <Name> · <date/time>` or `Approved in portal`). File `pr.ready` under the final approval step instead of "RFQ published".
3. Plain, layman-friendly email templates with "Why you're getting this" and "What you need to do" at the top. Send one email when the documents email (#9) and the invoice-received email (#11) apply to the same PO.
4. For Auditors, link "via email reply" to that email in the thread.

Keep it minimal, run typecheck, build and e2e, then commit and push to `main`.

## Phase 86: Reject a PR by email reply

Let an approver reject a PR by replying to the `pr.approval` email, mirroring the "Approved" reply. First asked for an opinion on whether it was logical, then approved with all six suggested adjustments:
1. A reply starting `Reject` or `Rejected`, followed by ":", "-", "," or a space and a reason, rejects the PR with that reason. The reason is the first paragraph only (no sign-off or signature), capped at 500 characters, with the quoted email stripped.
2. It uses the same checks as approval: Gmail verified the sender, the reply came from the approver the email went to, the step is still pending, and it answers the current round. The step records `source: "email"`, and the reply is found through the email's recorded outcome, as for approvals.
3. A bare `Reject`, a `Rejected?` or a `Not approved` changes nothing. It is recorded on the Journey card, and the approver gets a short reply explaining how to answer (`Approved`, or `Reject: <reason>`). Other replies stay ordinary emails.
4. The `pr.approval` email's "What you need to do" line and its footer both mention `Approved` and `Reject: <reason>`.
5. The Journey card shows "Rejected via email reply / in portal by <Name> · <date/time> · Reason: …". For Auditors, "via email reply" links to the reply.
6. The requester gets the existing `pr.rejected` email with the reason.

Then typecheck, build and e2e, and commit and push to `main`.

## Phase 87: "Send follow-up" on a waiting PR approval

Add a **Send follow-up** button on the Journey card's current pending approval step (HOD or any later level), visible only to the Requester, Procurement and Admin, and hidden once the step is approved or rejected:
1. It emails the waiting approver the same plain-language `pr.approval` email, with the subject starting `Reminder:`. Replying `Approved` or `Reject: <reason>` to it still works.
2. Allow one per step per hour, show `Follow-up sent · <date, time>` on the card, and record it on the PR.
3. Test sending one, the cooldown, and that it is gone after approval or rejection.

Then typecheck, build and e2e, and commit and push to `main`.

## Phase 88: Precision OCR auto-fill (Gemini Vision)

Add one shared Precision OCR auto-fill service using the existing Gemini setup, keeping changes minimal:
- **What it reads:** documents (PDF, PNG, JPG) that are uploaded or arrive as a CC'd email attachment, so their fields are pre-filled and people only review them.
- **Precision:** tell apart 0/O, 1/l/I, 5/S and 8/B. Keep decimals, quantities, rates, tax % and totals exact, along with ₹/INR/$, %, /, -, GSTIN, HSN/SAC codes and PR/PO/RFQ/GRN/invoice numbers. Handle English, Hindi, Marathi and mixed text without garbling names.
- **Fields returned:** document type (PO, GRN, invoice, quote or other), category, reference IDs, vendor, date, line items (name, qty, rate, tax, amount), subtotal, tax and grand total, each with a confidence (high, medium or low).
- **Mailbox and CC'd emails:** zero-cost subject and file-name rules first, then OCR on the attachment to set the document, the category and the matching PR/PO/RFQ. Save automatically only when confidence is high; otherwise leave it "Not set" for review.
- **Manual upload forms (PO, GRN, invoice, RFQ files and quotes):** scan on upload and pre-fill the matching fields, all fully editable. Show an "Auto-filled via OCR" badge and highlight low-confidence fields.
- **Safety:** never overwrite a field the user has edited, fail gracefully on errors or timeouts, and validate Gemini's JSON so malformed numbers or types never break the UI.

Then typecheck, build and e2e, and commit and push to `main`.

## Phase 89: Email confirmation, documents recheck, Admin override, compact Journey card, PO approver choice

Proceed with the four recommendations in this order: 1, 2, 4, 3. Add the PO approval improvements and the OCR auto-set check, and keep the changes minimal:
- **#1 Email confirmation:** show sending, sent or failed on the Journey card, fix the vendor's step name, name the vendor, and show the toast when email is switched on.
- **#2 Documents 0/3:** keep the "sent to the vendor" rule. Do a read-only check on `PR-2026-00003` in the live database to see why `pulse PO.png` stayed "Not set", and refresh the counter at once when someone sets a Document by hand.
- **#3 Admin scope:** "Open task" on every pending step. "Do it myself" only on approval and sign-off steps, with a required reason, recorded as an Admin override. No override on vendor steps, the GRN count or payment release.
- **#4 Compact Journey card:** keep the approver's name in the pill, put timestamps and email lines behind a "Show details" toggle on each card, and keep the active and blocked lines visible.
- **OCR auto-set check:** confirm that CC'd attachments and uploads go through OCR and auto-detection to set the Document (PO, GRN or invoice) and Category when confidence is clear, without weakening the PO "sent to vendor" rule. Fix anything missing.
- **PO approver choice:** when a PO needs approval above its creator's limit and several people can approve it, show a "Send PO for approval to" dropdown. When only one person can, select them automatically.
- **`po.approval` email:** send it to exactly the approver chosen, in the "Why you're getting this" and "What you need to do" format, and confirm it with a toast and a Journey line ("PO approval email sent to <Name>").

Then typecheck, build and e2e, and commit and push to `main`.

## Phase 90: Admin "Do it myself" without popup, compact card buttons, email routing guide, spam-safe emails, OCR check

Apply these together in one pass, with minimal changes:
1. **Admin "Do it myself":** remove the popup and its warning text. The button goes straight to the page where the task is done (PR approval, PO approval or service sign-off), focused on that record. Approving there needs no reason; rejecting still does.
2. **Compact card buttons:** put Go to task, Show details, View Email Thread and the chat icon in one horizontal row that wraps on narrow screens.
3. **Email routing guide:** show the real To, CC (the connected Pulse Save mailbox) and Subject for each document:
   - PO: Procurement to the vendor, subject `Purchase Order <PO>`.
   - GRN: the Store to Procurement and Finance, subject `GRN <PO>`.
   - Final invoice: the vendor to Finance, subject `Invoice <PO>`.
   Show it in workflow emails as a "How to send by email" line, and say that replying to the PO email with the invoice attached also works. In the portal, show an "Email instead?" strip with Copy buttons in the invoice form, the goods receipt form and the PO files area.
4. **Spam prevention:** plain subjects under about 60 characters, with no `|`, no capitals-only and no spam words. Every email has a plain-text part, a clear From name, a Reply-To and minimal HTML, and keeps the "Why you're getting this" and "What you need to do" lines.
5. **Precision OCR:** check that it stays on for CC'd attachments and upload forms, never overwrites edited fields, and fails gracefully.

Then typecheck, build and e2e, and commit and push to `main`.

## Phase 91: Readable OCR auto-fill highlight on the dark theme

After `pulse invoice.png` was uploaded to Submit Invoice, OCR worked ("Auto-filled via OCR (6 fields)", total ₹17.70). But the fields it filled (Invoice number, Invoice date, Qty billed, Unit price, GST %, Invoice total as printed) and the "Auto-filled via OCR" badge had a solid white background behind light text, so the values could not be read. Replace it with a subtle amber tint, an amber border and high-contrast text. Check the GRN and quote forms too, since they share the same classes. Then typecheck, build and e2e, and commit and push to `main`.

## Phase 92: "Invoice received via email" badge

When a vendor emails an invoice with the Pulse Save mailbox in CC, and the mailbox sync links it to a PO with Document = Invoice, show a small "Invoice received via email" badge on the vendor's PO row and on the Journey card. Keep the Submit Invoice button available for when Finance still needs the structured form. Then typecheck, build and e2e, and commit and push to `main`.

## Phase 93: Emailed invoice completes the Invoice step, role wording, readable caption

Three fixes for the Journey card when an invoice was emailed in:
1. **Wording by role:** the vendor sees "Invoice sent via email" on the PO row and the card's Invoice step. Everyone else sees "Invoice received via email".
2. **Readable caption:** the badge sat inside the yellow active pill with white text on amber, and could not be read. Show it as a plain caption in the card's own palette instead: dark text on the active pill, and muted text on a finished, folded step.
3. **Advance the step:** once an emailed invoice is linked to a PO (Document = Invoice), mark "Waiting for the vendor invoice" as done for every role, with the date and the role's wording. Move the active step on to Goods receipt & inspection (the Store), and keep Submit Invoice on the PO row in case Finance still needs the structured form.

Update the e2e checks for the wording, the caption styling and the step progression. Then typecheck, build and e2e, and commit and push to `main`.

## Phase 94: OCR verification before an emailed invoice completes the Invoice step

Points 1 and 2 of Phase 93 are done. Mark "Waiting for the vendor invoice" as done only when Gemini OCR verifies the emailed attachment linked to the PO:
1. its document type is Invoice;
2. the PO number it shows is this PO's;
3. the vendor and total match the PO, allowing minor rounding differences.

If OCR cannot verify it (a wrong PO number, an unreadable scan, a document that is not an invoice, or a clear amount mismatch), keep the step pending and show a subtle "Needs review" or "Invoice mismatch" caption. Keep Submit Invoice on the PO row unchanged. Update the e2e checks, then typecheck, build and e2e, and commit and push to `main`.

## Phase 95: Retryable OCR reads, smarter attachment choice, time-safe invoice backfill

Implement the three recommended improvements, in order:
1. **Retryable failed reads:** when the Drive or Gmail download, a timeout or Gemini fails, clear the "read" mark, count the attempt (at most 3) and keep the last error. Show the real reason in the Journey card and PO row caption (file over 4 MB, download failed, timeout).
2. **Attachment choice:** prefer a file named "invoice" or "inv", otherwise the largest readable PDF or image under 4 MB. If the only file is over 4 MB, skip OCR and show "Needs review: file too large".
3. **Time-safe backfill:** at the end of the regular sync, after the document recheck, read incoming emails that:
   - are filed as Document = Invoice and linked to a PO;
   - arrived in the last 30 days;
   - have not been read yet and have failed fewer than 3 times.
   Take them newest first, at most 2 per sync and up to 5 on the daily cron, within the 4-reads-a-minute cap. Never start a read without enough time left, and cap each read at the time left.

Update the e2e checks for retries, attachment choice, the over-4-MB caption and the time-safe backfill. Then typecheck, build and e2e, and commit and push to `main`.

## Phase 96: Unified document review, buyer accepts emailed invoices, medium-agnostic Finance gate

Keep the Journey step count unchanged.
1. **Unified review panel (PO, GRN and invoice), emailed or in the portal:**
   - Show the attachment preview beside the OCR-filled fields, all editable.
   - Put a match / flag banner at the top against the PO and GRN records: "Matched with PO-… (+ GRN)", or flags such as "Total ₹x ≠ remaining billable PO ₹y", "Vendor mismatch" or "PO number mismatch".
   - Before any GRN, show the neutral note "GRN not received yet"; GRN quantities are checked in Finance's 3-way match.
   - Check for a duplicate vendor + invoice number across emailed and portal invoices.
2. **One reviewer:** the PO's creator (Procurement) accepts or rejects an emailed invoice on the portal.
   - The card shows "Your action: Review emailed invoice" with Go to task, for that person only. The vendor sees "Invoice sent via email · awaiting review".
   - Accept creates the portal invoice from the reviewed fields, linked to the email, and shows "Reviewed via platform · date".
   - Reject needs a reason, emails the vendor (`invoice.rejected`) and returns the step to the vendor.
   - Finance does only the 3-way match, in the portal.
3. **Medium-agnostic Finance gate:** send `po.documents` from the connected mailbox to every active Finance user (from the database) once PO, GRN and invoice are all present, however each arrived.
   - Attach the three documents with the OCR summary and match status.
   - Keep the 15 MB cap; anything over it becomes a Pulse Save in-app link.
   - It is portal-only: a "Review on Portal" button, and the line "3-way match and approval cannot be completed by replying APPROVE/REJECT to this email. Please review and verify on the platform."

Update the e2e checks, then typecheck, build and e2e, and commit and push to `main`.

## Phase 97: Auto-accept clean OCR-matched emailed invoices; manual review only when flagged

Keep changes strictly minimal and limited to the two points below; list any gaps or risks at the end instead of fixing them.

1. **Auto-accept clean matches:** when an emailed invoice (Document = Invoice) linked to a PO finishes OCR and passes every check, accept it automatically with the Phase 96 Accept logic: create the portal invoice (linked to the email), run the 3-way match and complete the Invoice step. The checks:
   - high confidence;
   - the PO number matches;
   - the vendor matches;
   - the total matches the remaining billable amount (within rounding);
   - not a duplicate vendor + invoice number, across emailed and portal invoices.
2. **Manual review only when mismatched or flagged:** if any check fails (mismatch, low confidence, OCR read error, duplicate), the step stays pending for Procurement (PO creator / Admin) with "Your action: Review emailed invoice" and a clear banner, "Not matched — please review on your own", plus the specific flags.
   - Accept / Reject, the vendor's neutral status and the portal-only `po.documents` email stay unchanged.

Update the e2e checks (auto-accept on a clean match; manual review on a mismatch or duplicate), then typecheck, build and e2e, and commit and push to `main`.

## Phase 98: Journey owner text for emailed invoices, working task links, `/invoices` review list, Phase 97 cleanups

Keep changes strictly minimal and limited to the items below; list any other gaps or risks at the end instead of fixing them.

1. **Journey card owner text and visibility:**
   - The assigned reviewer (the PO's buyer) sees "Your action: Review emailed invoice" with Go to task opening the review panel on Purchase Orders.
   - Everyone else, Admin included, sees "Invoice received via email · awaiting review at Procurement (<Buyer name>)". Admin is never named as the owner, but may still open and perform the review.
   - The vendor keeps the neutral "Invoice sent via email · awaiting review".
2. **Task links and `/invoices`:**
   - Open task / Go to task on an emailed invoice awaiting review opens the Purchase Orders review panel (preview, OCR form, Accept / Reject), not an empty `/invoices`.
   - `/invoices` lists emailed invoices pending review, each with a Review & Approve action, so Admin or Finance never see a dead "No invoices." while one waits.
   - Audit every other Open task / Go to task link and fix any that lands on a page where the action cannot be done.
3. **Phase 97 cleanups:**
   - Replace the first-word vendor check with a fuller normalized comparison, so similarly named vendors cannot pass.
   - Remove the unused `notifyRecord` import in `mail.controller.ts`.
   - Stop the "Not matched" chip repeating the mismatch flags on the review panel.

Update the e2e checks, then typecheck, build and e2e, and commit and push to `main`.

## Phase 99: Role-accurate review button, billed POs off the pending list, buyer named on the card's summary line

Keep changes strictly minimal and limited to the three fixes below.

1. **Role-accurate button on `/invoices`:** in "Emailed invoices awaiting review", show "Review & Approve" only to those who can accept or reject (the PO's buyer and Admin). Finance and Auditors see "View Details", matching the read-only panel they open.
2. **Exclude billed POs:** leave out any PO that already has a non-rejected portal invoice, matching the journey card's pending rule.
3. **Buyer on the summary line:** change the card's top line from "Emailed invoice awaiting review by the PO's buyer" to "Emailed invoice awaiting review at Procurement (<Buyer name>)", matching the step caption. Fall back to "at Procurement" when the buyer's account no longer exists, and never show Admin as the owner.

Update the e2e checks, then typecheck, build and e2e, and commit and push to `main`.

## Phase 100: Documents review panel: workflow column order, Final invoice "Review details" toggle

Fix only these two UI issues in the PO / Invoice / GRN documents review panel (no other changes, no refactors):

1. **Column order:** change `Purchase order | Goods receipt (GRN) | Final invoice` to `Purchase order | Final invoice | Goods receipt (GRN)`, matching the workflow.
2. **Final invoice overflow:**
   - By default the Final invoice column stays clean and the same width as the others: status banner, OCR summary, attachment link / preview, and a **Review details** button.
   - Clicking **Review details** widens the Final invoice column inside the panel, or spans it cleanly without overflowing. The invoice number, date, total, the line-items table (Line, Qty billed, Rate, GST %) and Accept / Reject must render properly, with no squished text or horizontal overflow.

Run typecheck and build, then commit and push to `main`.

## Phase 101: Journey card header: buttons pinned top right, status line below

Fix only the Journey card header layout across all roles (no other changes, no refactors):

- Pin the action buttons (Show details, View Email Thread, Documents and the chat icon) in the top-right corner, on one fixed row that never wraps (`shrink-0`, `whitespace-nowrap`).
- Keep the card title (PO/PR number + item + category) top left.
- Put the status summary line (e.g. "Emailed invoice awaiting review at Procurement (...)", "Task pending at Procurement") below the header row, so a long status can wrap freely without pushing or misaligning the buttons.

Run typecheck and build, then commit and push to `main`.

## Phase 102: Journey card buttons top right (already in Phase 101); clearer email subjects and three-line bodies

Fix only these two items (no other changes, no refactors):

1. **Journey card buttons top right, all roles:** Show details, View Email Thread, Documents and the chat icon pinned top right on one non-wrapping row; the title top left; the status line below the header row. (Already shipped in Phase 101.)
2. **Clearer email subjects and action-oriented bodies:**
   - Subjects keep the `PR-`/`RFQ-`/`PO-` code for reply matching, and add a short action tag after the item name, e.g. `PR-2026-00003: keyBoards — Approval needed (HOD) | Pulse Save` and `PR-2026-00003: keyBoards — Approved, raise RFQ | Pulse Save`. Apply the same pattern to every RFQ, PO, GRN and Finance (`po.documents` / invoice) email.
   - The body has three short lines: **Why** (who triggered it, and the item and amount), **Action needed** (the exact step), **What happens next** (one line on what follows).

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 103: Automatic GRN request email to the Store; "Email sent" toast after every emailing action

Add only these two items (no other changes, no refactors):

1. **GRN request email to the Store:**
   - **Trigger:** once per PO, when it reaches "Waiting for the Store to receive and inspect the goods" (e.g. its emailed invoice is accepted or auto-accepted, or it is issued). No duplicates.
   - **Recipients:** the Store user(s).
   - **Subject (Phase 102 format):** `<PO-NUMBER>: <item> — Goods received? Send GRN | Pulse Save`, under 90 characters.
   - **Body (three lines):**
     - **Why:** the invoice/PO for the item (and amount) is ready for goods receipt and inspection.
     - **Action needed:** once goods arrive, create and send the GRN by email with the Pulse Save mailbox in CC, or record it in Pulse Save.
     - **What happens next:** once the GRN is received, it moves to Finance for the 3-way match.
   - Logged in the PO's Email Thread view.
2. **"Email sent" toast:**
   - Whenever an action sends an email (a Send button, or automatically after an approval, acceptance, rejection, issue or task completion), show a bottom toast once the action completes: "Email sent: from <sender> to <recipients>" (comma-separated, or a count when many).
   - Return the sent email's from/to in the API responses, so the existing toast shows it without extra network calls.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 104: Finance emailed only once PO, GRN and invoice are all in, with all three attached

Fix only this Finance email gating and attachments issue (no other changes, no refactors):

1. **No Finance email before the GRN:** stop sending "Invoice <INV> to verify" to Finance when an invoice is accepted or created while the GRN is missing. Email Finance once, when the PO, GRN and a non-rejected invoice are all present (the existing `po.documents` trigger).
2. **Attach all three saved documents:** that email attaches the saved PO, GRN and invoice documents from the database or storage, within the 15 MB limit (in-app download link beyond it). It uses the Phase 102 subject (`<PO-NUMBER>: <item> — Ready for 3-way match (Finance) | Pulse Save`) and the three-line body (Why / Action needed / What happens next).

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 105: Documents modal stacked, a Download button per attachment, "Follow up Store" for a pending GRN

Fix only these three items (no other changes, no refactors):

1. **Documents modal stacked:** show the Purchase order, Final invoice and Goods receipt (GRN) sections in one full-width column instead of three side by side. Long text, OCR details, filenames and subjects wrap inside their own card and never overlap.
2. **Download beside preview:** clicking an attachment chip still opens the preview. A small Download button next to each chip (and in the preview dialog if simple) downloads the file directly through the existing file endpoint.
3. **"Follow up Store" for a pending GRN:**
   - Show it on the Journey card / PO row only when a goods PO has an invoice recorded and the GRN is still pending ("Waiting for the Store to receive and inspect the goods"), and only to the PO's buyer and Admin.
   - On click, email the Store users a reminder in the Phase 102 format: subject `Reminder: <PO-NUMBER>: <item> — Goods received? Send GRN | Pulse Save` (PO code kept, under 90 characters), and a three-line body (Why / Action needed / What happens next) asking them to email the GRN with the Pulse Save mailbox in CC or record it in Pulse Save.
   - Log it in the PO's Email Thread view and show the existing "Email sent: from … to …" toast.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 106: Fix "Internal server error" on the follow-up buttons

Debug and fix only the `Internal server error` on follow-up buttons across the app (no other changes, no refactors):

1. Audit every follow-up / reminder button and its endpoint: the new Follow up Store button, the approval follow-up and any other reminder.
2. Find the exact root cause of the 500 on Follow up Store, and check whether any other follow-up endpoint has the same bug.
3. Fix the root cause on every affected endpoint, and return a clear message instead of a bare "Internal server error".
4. Verify each follow-up logs to the Email Thread view and returns the "Email sent: from … to …" toast header without crashing.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 107: Email Thread modal newest first

Change only the sort order inside the Email Thread modal (`Email thread: PO-...` / `Email thread: PR-...`), for every role (no other changes):

- Show the newest email at the top (descending by time), for every user role.
- Change the subtitle from "oldest first" to "newest first".

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 108: Store recipients and email replies checked; GRN request and emailed-invoice rejection say where to send, and that a reply works

Do only these items, in order:

- **Part A, read-only first:**
  1. Confirm where Follow up Store (and the automatic Store GRN email) gets its recipients: fresh from the database on each click, or cached? An Admin's change to a Store user's email should apply to the very next click.
  2. Confirm that a direct reply to the Pulse Save mailbox with a GRN (to `grn.request`) or a corrected emailed invoice (to `invoice.rejected`) is ingested and stored, linked to the PO and its Email Thread. If not, fix the ingestion so direct replies work end to end.
- **Part B, two templates (and their footers if they contradict):**
  1. **`grn.request` and its Reminder:** Action needed says to send the GRN to the buyer (Procurement) and Finance with the connected mailbox in CC, or reply directly with the GRN attached, or record it in Pulse Save. The footer must not contradict that a reply with the GRN works.
  2. **`invoice.rejected` (emailed invoice only):** Action needed says to resend the corrected invoice to Finance with the connected mailbox in CC, or reply directly with it attached. Keep the portal-resubmit wording for portal invoices.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 109: Journey step buttons on one row; 1-hour disabled cooldown on every follow-up

STRICT SCOPE, across all roles. (1) In Journey step cards, put the action buttons (Send follow-up, Follow up Store, Open task, Do it myself) on one horizontal, wrapping row, with Open task to the right of Follow up Store, so the cards are shorter. (2) After a follow-up (Follow up Store or the approval Send follow-up) is sent, disable that button for 1 hour instead of hiding it. Enforce this on the backend from the last-sent time in the database (HTTP 429 "Follow-up already sent. Try again in X min.") and on the frontend, so it stays disabled after a refresh. Show a muted, not-allowed state with the minutes left.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 110: Emailed GRN filing fixes; clearer document-send guidance in emails

STRICT SCOPE. (A) Drop the bare PO number pattern from `WORDS.PO`, so a subject that is only "PO-2026-00001" doesn't name a PO document and the attachment name (e.g. "Pulse GRN.png") decides. Use OCR-read PO numbers only when nothing else identifies the PO. Show "GRN received by email; quantities to be recorded" on the Goods receipt step while an emailed GRN has no portal quantities. Re-run filing for the stuck GRN email on PO-2026-00001 so Documents shows 3/3. (B) In grn.request and its Reminder, po.issued and emailed invoice.rejected, make Action needed give To (role and live address), CC (the connected Pulse Save mailbox), and "reply directly with the document attached, or send a new email with the subject 'GRN - PO-…' / 'Invoice - PO-…'". Add e2e tests for a bare PO number subject, an attachment named GRN, a Store sender and a conflicting OCR PO number.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 111: Journey card spacing; readable disabled follow-up buttons

STRICT SCOPE, CSS only (`frontend/src/styles.css`). Remove extra top or bottom padding, min-height and empty space from every Journey stage card for all roles (current, done, locked, and the Finance group box), so the padding is balanced and compact and the `.step-actions` row sits tightly. Make the disabled "Follow up Store" and "Send follow-up" button text clearly readable on the yellow current card.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 112: Confirm GRN from email; no duplicate vendor invoice; View Invoice opens the original

STRICT SCOPE. (1) When a PO has a filed emailed GRN and no portal GRN, the Purchase Orders list flags it (`grnEmail`). The Store's button reads "GRN received via email · Record quantities" and opens the Receive Goods form pre-filled from the emailed file's OCR (falling back to the quantities still to receive), with that file attached. Saving creates a normal portal GRN, so the journey moves to Finance on its own. (2) `canInvoice` is false while an emailed invoice waits for review; the vendor sees "Invoice received via email · Under review". (3) The PO list includes the invoice's `files`; Store and Procurement may open `GET /invoices/:id/files/:fileId`; View Invoice has "Open original file", falling back to the emailed invoice's attachment. Add focused e2e tests.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 113: Documents badge for portal records; OCR precision; stored emailed-GRN quantities; partial deliveries; Finance email

STRICT SCOPE. (1) The "Documents X/3" badge counts as refreshDocumentSet does: the PO itself, any portal or emailed GRN, any non-rejected portal or emailed invoice. The Documents modal lists each portal GRN's files (opened at `/grn/:id/files/:fileId`). (2) OCR: ignore read PO or GRN numbers that don't exist or aren't this vendor's; a number one or two characters off from the expected PO is a "possible misread", not a conflict. GRN lines require only name and quantity. The prompt carries the expected PO number and item names ("report what is actually printed"). (3) An emailed GRN is read once when filed and its line quantities stored; "Record quantities" pre-fills from them without a second Gemini call. (4) The `grnEmail` flag follows the quantities still to receive: a later emailed GRN for the rest of a partial delivery is offered, one already recorded is not. (5) The Finance "documents ready" email says the attachments are for reference only and verification, 3-way match and payment release happen in the portal, with a "Review in Portal" link to the PO. Add focused e2e tests.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 114: "Do it myself" for Admin on every active stage; compact spacing everywhere

STRICT SCOPE. (1) Keep showing where each task is pending. For Admin, every current Journey stage (HOD approval, Procurement RFQ/bidding, Store GRN / record quantities, Finance 3-way match / tax / payment) gets a "Do it myself" button that opens the exact screen where that step is done, at its record where the page supports it, with no backend or permission changes. (2) Apply the same compact, balanced padding and single-row button layout across all roles and portals: Journey cards, the Finance group box, dashboard cards and action rows; remove leftover min-height and uneven gaps. CSS and layout only.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 115: Preview in Receive Goods; OCR boxes; hide "Email instead?" once filed by email

STRICT SCOPE. (1) In the Receive Goods / Create GRN form, each attached document (the emailed GRN or a newly chosen file) gets a Preview button that opens it in a new tab before saving. (2) OCR reads the boxes or cartons printed on a GRN, both when an emailed GRN is filed and on manual upload, and pre-fills the form's box fields; both stay editable. (3) Hide the "Email instead?" banner on Receive Goods and the other forms once a verified email document for that step is filed on the PO.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 116: Helper text under the Receive Goods upload fields

STRICT SCOPE, label text only. Under "Attach photo": "Optional: photo of physical goods, boxes, or any damage for inspection proof (not scanned by OCR)." Under "Delivery challan or signed GRN (document)": "Upload signed GRN / delivery challan (PDF or image) — scanned by OCR to auto-fill quantities & boxes, and shown to Finance in Documents."

Run typecheck and build, and commit and push to `main`.

## Phase 117: No false "Delivery issue" on a clean GRN; Preview in the vendor email dialog

STRICT SCOPE. (1) In Receive Goods, "Record GRN & Email Vendor", the vendor email dialog (subject "Delivery issue, action needed") and the orange highlight appear only for a real shortage, over/under-receipt against what is still to receive, or rejected quantity, matching the server, which emails the vendor only then. An OCR-filled quantity that matches what is still to receive gets a neutral mark. (2) In the "Record the GRN … and email the vendor" dialog, each attachment (the PO PDF, emailed files) has a Preview button that opens it in a new tab before sending.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 118: Finance "documents ready" only after a portal GRN

STRICT SCOPE. An emailed GRN is a raw, uninspected file. The Finance "documents ready" email (and the PO's ready-for-Finance flag) fires only when the PO exists, a GRN has been posted in the portal by Store or Admin, and a non-rejected invoice exists (portal or emailed). The "Invoice to verify" Finance email also waits for the portal GRN. "Documents X/3" counts only a portal GRN; an emailed-only GRN shows as "GRN emailed, not recorded". The emailed-GRN "Record quantities" flag stays as it is.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 119: Readable Treasury item names; payment receipt on release; in-app document preview; Finance waits for an accepted invoice

STRICT SCOPE. (1) On `/treasury`, a line named only by a code (e.g. "1226") reads with its PO's RFQ title, e.g. "keyBoards (1226)", in the Items columns of every Finance table. (2) The "Release PAY-… and email the vendor" dialog has an optional "Browse / Attach payment receipt" (PDF or image) that is uploaded to the payment and sent with the vendor's email; attachment rows are one clean line (checkbox and name left; size and Preview right). (3) Every document Preview (Receive Goods, Documents modal, email threads, the vendor/payment email dialogs, record files, View Invoice) opens one in-app preview modal: images inline, PDFs in a frame, "Open in new tab" fallback, Previous/Next with "2 / 3", ← → and Esc (arrows ignored while typing). (4) Finance's "documents ready" and "Invoice to verify" emails need the PO, a portal GRN and a portal invoice (an emailed one only once its buyer accepts it).

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 120: Manual payment release when no bank is configured

STRICT SCOPE, the payment release check on `/treasury`. When `BANK_API_URL` isn't configured, Finance/Admin can still release a payment made outside the app (NEFT/RTGS/UPI): it is marked as a manual release (reference `MANUAL-<mode>-<payment ref>`, or a UTR if one is given) and the vendor confirmation email still goes out with any attached receipt. With `BANK_API_URL` configured, the bank is called as before.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 121: PO approval lock card names the approver; Reassign approver

On `/purchase-orders`, a PENDING APPROVAL PO locked for its creator says which person holds the approval ("Approval pending with <Name> (<email>).") and the DOA chain tooltip shows it. The PO creator (or Admin) gets a compact **Reassign approver** button next to Cancel to pick another eligible, active approver for the waiting level (never the PO creator). Reassigning updates the waiting step, records who reassigned it, from whom, to whom and when in the audit trail, and emails the approval request to the new approver.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 122: PO approval email with PDF, sender toast, approve/reject by email reply

The PO approval email (on creation and on every reassignment) says who sent it, the PO number, title and amount, attaches the PO PDF and links to Pulse Save. The sender sees a toast "PO approval mail sent to <Approver> for <PO #>" (or that it was not sent because Gmail is not connected). The assigned approver can reply "Approved" or "Rejected" (optional reason): the sync checks Gmail verified the sender, that they are the currently assigned approver (not the PO creator, not a reassigned-away approver, not an older request), then approves ("Approved via email") or rejects the PO ("Rejected via email", status REJECTED), records it in the audit trail and emails the creator on rejection. Refused replies are answered. The Reassign approver dialog shows `<Name> (<email>) · <Department>`.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 123: Reassign approver showed no toast and sent no email

Debug why reassigning a PO approver showed no toast and seemed to send no email. Root cause: Gmail is connected and the approval emails (with the PO PDF) were queued, but every approver address was on a reserved test domain, so each email was skipped as undeliverable and no toast was reported. Fix: the sender is told "PO approval mail NOT sent to <Approver> for <PO #>: their email address (…) cannot receive mail. Update it in Admin → Users", and "Email is off: notify <Approver> to approve <PO #> in Pulse Save." when email is switched off.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 124: "Upload / Record manually" in the Documents modal

In the `Documents: <PO #>` modal, the Purchase order column stays as-is (it is always a portal record, so it shows ✓ with no upload button). The Goods receipt (GRN) and Final invoice columns, when "Not received yet.", get a compact **Upload / Record manually** button (GRN for the Store, invoice for Finance; Admin too). It opens the existing GRN or invoice recording form on `/purchase-orders` for that PO, under the same rules, so work can go on when the email CC was missed. CC email ingestion and the Finance verification gate are unchanged.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 125: 3-tier PO/PR matching for incoming email, with a "Needs linking" queue

Incoming CC'd email is matched to its PO or PR in three tiers so a missing subject line never drops a document: (1) a `PO-YYYY-NNNNN` / `PR-YYYY-NNNNN` number in the subject, or else the body, from a verified sender who belongs on it; (2) when the words have none, the PO/PR number in the attached PDF's text, then OCR's reading of the attachment (rate-limited, never failing the sync), linked as "Matched via attachment" when it is a real PO/PR the sender belongs on; (3) otherwise the email is flagged `needsLinking` and shows a **Needs linking** badge in the Mailbox, with a filter and a one-step **Link to PO/PR** dropdown of open POs and PRs (`GET /mail/link-targets`). Linking by hand runs the same document rules as an automatic match; the Finance verification gate is unchanged.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 126: a document's own PO number wins over a PR reference

A no-subject email with a PO image (PO NUMBER `PO-2026-00002`, PR REFERENCE `PR-2026-00003`) was filed on `PO-2026-00001`: OCR read the PO number as the document's own number, which was not used, and the PR's (closed) PO was taken instead. Fix: OCR's document number is used first when it is a PO number; an explicit PO number always wins over a PR/RFQ reference (a PR whose PO conflicts is ignored); the PR → PO lookup skips closed POs; the attachment tier reads the document number too and tries PO numbers before PR numbers. In the Documents modal an emailed PO is labelled "PO received via email" beside the portal PO. The two misfiled live emails were re-filed to `PO-2026-00002` (approved one-off write).

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 127: one card per emailed document; no false "not found on the document"

In the Documents modal, the same document emailed more than once (same files by name and size, same OCR number and total) is shown as one card, the latest copy (or the one already reviewed), noting how many times it was emailed; every email stays in the PO's email thread. The document check now counts OCR's own document number as a PO number, so a PO image whose "PO NUMBER" was read no longer shows "<PO #> not found on the document".

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 128: a backdated email no longer sinks in the Mailbox

An email that arrived on 28 Dec was dated 25 Dec by Gmail, so it sorted below older mail and looked missing. Fix: an email's date is the later of Gmail's time and its Date header (never later than now); mail found through Gmail's change history is never dated before the history position was taken (`gmailHistoryAt`); the Mailbox has a **Received order** toggle that lists mail by when Pulse Save took it in. The one live email was re-dated to 28 Dec 2026, 20:24 IST (approved one-off write).

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 129: speed and live updates (region, indexes, non-blocking Mailbox, quiet auto-refresh, one-time migrations)

Five safe optimizations, nothing else changed: (1) Vercel functions run in `bom1` (Mumbai), next to Atlas `ap-south-1`; (2) Mailbox indexes `{direction, receivedAt}` and `{direction, createdAt}`; (3) the Mailbox list and unread counts answer from the database and start the usual Gmail check after the reply (Sync now and the daily cron unchanged); (4) a quiet visible-tab refresh (every 30 s, on focus/visibility, paused while hidden or while a dialog is open or someone is typing, never overlapping) for Dashboard journeys, email threads, the PO and PR lists and the Mailbox, replacing data and showing a small toast only when something changed; (5) start-up data migrations run once per database (one marker per step, written after success); the user index checks still run every time.

Run typecheck, build and e2e, and commit and push to `main`.

## Phase 130: PO documents that name their PO, unfiled documents flagged, OCR retried daily

Minimal changes, mainly in `mailWorkflow.service.ts` and `backend/scripts/e2e.ts`. Existing workflows, UI and API shapes stay as they are.
1. When the PO number is named (in the document, subject or body), relax the PO-document sender rules. Staff or the Store: file it on that PO without the vendor in To or Cc. The PO's own vendor: file it as a reference copy only, with no status change. When no PO number is found, keep the stricter rules.
2. When an email is linked to a PO but its document cannot be filed (vendor not copied, sender not allowed, another PO or vendor), flag it under "Needs linking" with the exact reason instead of failing silently.
3. The daily cron retries OCR for "Needs linking" emails with fewer than 3 OCR attempts.

Run typecheck, build and e2e, and commit and push to `main`.
