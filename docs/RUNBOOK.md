# Agent mirror of RUNBOOK.html

BudgetSpin · Payment profile operations

General deployment and recovery guide

Payment profiles and bills

Use Bills to recognize recipients, review matching movements and assign a payment to a specific bill month. This guide covers the database addition and the one-time import of previously reviewed profiles.


1. RecognizeMerchant descriptor or destination, bank and currency.

2. ReviewConfirm purpose; ambiguous profiles stay provisional.

3. AllocateChoose one transaction and one bill month.Conceptual flow. Recognition alone does not settle a bill or change accounting totals.


Migration and recovery

Use the existing server deployment procedure. Before migration, take a consistent SQLite backup with the database backup API, not a file copy of a database with an active WAL. Keep financial files owner-only and outside the public repository. Rehearse migration on a private copy before applying it to the live database.

# On the server, inside the source/toolchain environment.
# DATABASE_PATH must point to the rehearsal copy first.
export DATABASE_PATH=<private-database-path>
npm run db:migrate
npm run typecheck
npm run lint
npm test
npm run build

The migration adds payment_profiles and bill_payment_links. It does not automatically import the private draft or reactivate archived bills. After building, start and stop the app using the existing deployment commands in the general runbook. This change adds no service, worker or scheduled job.


Import the reviewed profiles once

The private draft has a profiles array. Each entry contains service, billId, currency, and either last4 plus banks, or exact descriptions. Set uncertainPurpose: true for provisional entries. Import only an operator-reviewed file into its intended database. Bill IDs must belong to the local account. Validate results in the rehearsal copy first.

DATABASE_PATH=<private-database-path> node --import tsx \
  scripts/import-payment-profiles.ts <private-reviewed-draft.json>

The command runs in the source/toolchain environment, not the stripped production image. It uses one transaction and checks bill ownership, currency, rule shape and own-account destinations. Invalid entries roll back the batch. A migration marker makes retries no-ops without overwriting subsequent edits. The draft is not read by the application. Keep the input until database readback and app review succeed; retain or remove it afterward under the private artifact retention policy.


Operate from Bills

TaskExpected result


Add or edit a profileChoose a bill, status and up to eight alternative rules. Transfers require an explicit bank alias, currency and destination digits. Merchant rules use exact text and an empty bank.


Confirm a matchExpand matching payments, choose the bill month and link. An existing manual paid timestamp is preserved. The bank review status and accounting totals do not change.


Deactivate or restoreThe profile stops recognizing payments while inactive. Historical links remain. Reactivation is available in the inactive list.


Correct an allocationUnlink first. The paid checkbox remains until explicitly unchecked; unchecking removes the payment link too.


Review an archived billIts profile remains editable and visible. Creating or importing a profile does not reactivate the bill.



Diagnose and verify

Provisional, own-account, discarded, refunded, incoming and zero-amount movements cannot settle a bill.

A payment matching active profiles for multiple bills is ambiguous. Correct the rules; the application refuses allocation, including overlaps with provisional profiles.

A transaction cannot be reused for another bill or period. A bill month can have one payment link. Split payments and automatic installment allocation are outside this version.

A previously linked transaction discarded later shows a review warning. Profile edits preserve historical allocations.

No matches: check the selected transaction month, exact descriptor, bank spelling, currency, active flag and contacts marked as own accounts. The owner's card and collection networks do not identify a service.
Acceptance check: edit a synthetic profile, confirm a match, link to a month, try reusing the payment and observe rejection, unlink and uncheck. Compare source movements and financial totals before and after. Repeat unauthenticated mutations and expect login without writes.


Rollback

The added tables do not replace existing columns. Verify the previous app image against a migrated private copy before rollback. Preserve the new tables and links when rolling back the app. Restoring a database backup can lose later imports and user edits; reconcile those changes before any restore. Do not drop tables, clear migration markers or reset the database as a routine rollback.

Import collision rule: a pre-existing bill/profile name is reused only when its status and normalized rules agree with the reviewed draft. Different rules or statuses fail the complete import transaction without marking success.
