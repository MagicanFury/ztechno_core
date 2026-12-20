# Changelog

## [Unreleased]

### Added
- Optional `MailServiceOptions.resolveEnvelope(mail)` lets a consumer apply one central policy for `from`, `replyTo` and `cc` in `ZMailService.send`. It may return `{ from?, replyTo?, cc? }`: a missing key keeps the value of the caller, `null` removes `replyTo` / `cc`. The resolved values are used for the SMTP login (`smtp.accounts`) and the mail log. Without the option nothing changes. `MailEnvelope` is exported.
- `ZUserService.update(user_id, patch, { pass? })` updates `email`, `role`, `admin` and configured custom columns (other fields are rejected). The password hash is salted with the email, so an email change requires `opt.pass`; a new password also rotates the session. `ZUserService.setPassword(user_id, pass)`, `ZUserService.rotateSession(user_id)` (invalidates all logins and login links) and `ZUserService.delete(user_id)` are new. Existing methods are unchanged.

### Fixed
- `InvoicesOrm.create` serializes object `metadata` to JSON. Creating a credit note with a reason failed with `Unknown column 'credit_note_reason'` because the object was expanded into `key = value` pairs.

### Added (0.0.164)
- Credit notes. `mollie_invoices` gets `document_type` (`'invoice'` | `'credit_note'`, default `'invoice'`) and `credited_invoice_id` (added by `InvoiceService.autoInit`). A credit note is a normal invoice row in the same number sequence with negative line quantities (negative `amount_due`) that points to the invoice it credits.
- `InvoiceService.createCreditNote(originalId, { items?, description?, note? })` creates a draft credit note for an issued, non-archived invoice. Without `items` all service lines are credited; subsidy lines are never credited, VAT rates must occur on the original, and the total can never exceed what is still creditable (`getCreditableAmount`, `listCreditNotes`). The original keeps its status. The credit note copies the customer snapshot of the original.
- `InvoiceService.settleCreditNote(id, { method, paid_at?, reference?, note? })` records a manual refund (negative manual payment, status `paid`). Refunds through Mollie are not supported.
- `sendInvoiceEmail` sends credit notes as "Creditnota ..." without pay button (log category `credit_note`, attachment `creditnota-<nr>.pdf`). `InvoicePdfRenderInput` gets an optional `creditedInvoice`; the default renderer titles it "Creditnota" and omits payment details.
- Credit notes have no pay link: `ensurePayLink`, `createMolliePaymentForInvoice`, `markInvoicePaidManually`, `unmarkInvoicePaid`, `updateInvoice` and `duplicateInvoice` reject them. Custom renderers and consumers that list invoices should check `document_type`.

---

## [0.0.163] - 2026-12-19

### Added
- Invoices freeze the customer details they print (name, company, VAT number, address) in a new `mollie_invoices.customer_snapshot` column (added by `InvoiceService.autoInit`). The snapshot is taken when the invoice is first sent, or the first time a non-draft invoice without one is rendered, so later edits to the customer no longer change existing invoices; drafts keep following the live customer. E-mail, phone and ids stay live. `InvoiceService.freezeCustomerSnapshot` and the `ZInvoiceCustomerSnapshot` type are exported. Existing sent/paid invoices are frozen at their next render, with the customer details of that moment.

---

## [0.0.161 - 0.0.162] - 2026-12-19

### Added
- Optional `smtp.accounts` (From address -> `{ user, pass }`) lets `ZMailService` log in with a different SMTP mailbox per sender address, for servers that only accept a sender matching the login. Other senders keep using `smtp.auth` or `auth`.

### Fixed
- `ZMailBlacklistOrm.genEmailUnsubscribeHash` regenerates a stored hash that is not in the `<iterations>$<hex>` format (e.g. overwritten with garbage), keeping `is_blacklisted`, instead of returning it forever. `ZMailBlacklistOrm.isValidHash` is exported with the class.

---

## [0.0.159 - 0.0.160] - 2026-12-19

### Added
- `ZMailService` now logs every mail in a new `email_log` table: `sent`, `failed` (transport error or all recipients rejected, including the SMTP error) or `skipped_blacklisted`. Only recipient, subject and delivery details are stored, never the body. Logging failures never affect sending.
- Optional `meta` (`category`, `contextType`, `contextId`) on mail options links a log row to e.g. an invoice; it is not passed to the transport.
- `ZMailService.ensureLogTable()` creates the table and `ZMailService.listLog()` returns a filtered, paginated page. `ZMailLogOrm` and the `ZMailLog*` types are exported.
- `InvoiceService.sendInvoiceEmail` tags its mails with the invoice id.
- Optional `smtp` (`host`, `port`, `secure`, `auth`) on `ZMailService` sends mail through an own SMTP server instead of Gmail. Without it the behaviour is unchanged. `MailSmtpOptions` is exported.
- Mails without a `body` now get a text/plain alternative derived from the HTML. `sendAdvanced` builds it from `inject.title` and `inject.content`.
- `sendAdvanced` injects `:preheader` (plain, escaped, max 150 characters, derived from `inject.content` unless given) for the hidden inbox preview text of a template.
- Optional `unsubscribeUrl(email, hash)` on `ZMailService` makes `sendAdvanced` add `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) headers and an unsubscribe line in the text part. Not applied when the recipient has a display name. Mail options accept custom `headers`.
- `ZMailService.renderAdvanced(opts, { dryRun })` returns the finished mail that `sendAdvanced` would send, without sending it. With `dryRun` no unsubscribe hash is stored. Useful for previews.
- Delivery means accepted by the SMTP server; later bounces are not tracked.

### Fixed
- `sendAdvanced` no longer misreads `$` sequences (such as `$&`) in injected values.
- Placeholder injection is now a single pass: an injected value that itself contains a placeholder (e.g. `:content`) is left as is instead of being replaced again, which could loop forever.

---

## [0.0.157] - 2026-11-26

### Fixed
- Pay links could open an unrelated invoice: when a token was no longer the invoice's current token (superseded by a resend), `InvoiceService.resolvePayToken` loaded the invoice by the id inside the token without checking it belonged to that invoice. Two databases sharing the pay token secret and reusing an id could therefore expose each other's invoices.

### Changed
- Newly issued pay tokens are bound to the invoice record (id and creation time, read as UTC wall-clock so the process timezone does not matter). A superseded token only opens the invoice when this binding matches.
- Tokens issued before this release carry no binding and keep working after a resend, but only for invoices that are not yet paid or finalized.

---

## [0.0.156] - 2026-11-20

### Added
- Optional `pdfRenderer` on `InvoiceService` replaces the invoice PDF layout with a custom renderer (`InvoicePdfRendererLike`, input type `InvoicePdfRenderInput`, both exported). Without it the built-in `InvoicePdfRenderer` is used unchanged.

---

## [0.0.152] - 2026-11-17

### Added
- Optional `paymentDetailsInHeader` on `InvoiceService` and `InvoicePdfRenderer` places payment details beneath the supplier's VAT number, right-aligned, instead of in the footer. Defaults to `false`; payment terms and invoice description remain in the footer.

---

## [0.0.150] - 2026-10-20

### Added
- `ZMailService.send` now supports an optional `replyTo` option (`MailOptionsBase.replyTo`)

---

## [0.0.135] - 2026-03-27

### Fixed
- Corrected column order in invoice PDF: BTW % now appears before Aantal

---

## [0.0.134] - 2026-03-27

### Added
- `hideProductPrice` option on `InvoiceService` constructor — when enabled, hides unit price and line total columns from the invoice PDF

---

## [0.0.133] - 2026-03-24

### Changed
- **Breaking**: `archived` removed from `ZInvoiceStatus` ENUM — archive state is now tracked via a separate `archived_at DATETIME` column on `mollie_invoices`, preventing Mollie webhooks from overwriting the archived flag
- `archiveInvoice()` now sets `archived_at` timestamp instead of changing `status`
- Added `unarchiveInvoice()` method to `InvoiceService`
- `updateInvoice()` now rejects archived invoices
- Migration `ensureArchivedAtSchema()` adds the `archived_at` column (replaces old `ensureArchivedStatusSchema`)

---

## [0.0.132] - 2026-03-24

### Added
- **Payment audit trail**: every invoice and payment status transition is now persisted
- New `mollie_invoice_status_log` table tracking invoice status changes with actor attribution
- New `mollie_payment_status_log` table tracking payment status changes per Mollie payment
- `InvoiceStatusLogOrm` and `PaymentStatusLogOrm` ORM classes
- `InvoiceAuditService` with timeline/history query API:
  - `getInvoiceTimeline(invoiceId)` — unified chronological view of all status events
  - `getInvoiceStatusHistory(invoiceId)` — invoice-level transitions
  - `getPaymentStatusHistory(invoiceId)` — payment-level transitions
  - `getPaymentHistory(molliePaymentId)` — single payment transitions
  - `backfillAuditLog()` — one-time backfill from existing data
- `InvoiceService.getAuditService()` accessor
- `ZAuditActorType`, `ZAuditContext`, `ZInvoiceStatusLogEntry`, `ZPaymentStatusLogEntry`, `ZInvoiceTimelineEvent` types
- Audit context (`actor_type`, `note`, `mollie_payment_id`) on all status mutation paths:
  invoice creation, webhook sync, archive, email send, and payment creation
- Audit log tables are auto-created via `autoInit()`

---

## [0.0.131] - 2026-03-24

### Added
- `updateStatusConditional()` on `InvoicesOrm` — conditional status update to prevent concurrent modifications

### Fixed
- Invoice status now transitions from `draft` to `pending` when sending invoice emails

---

## [0.0.130] - 2026-03-19

---

## [0.0.129] - 2026-03-19

### Fixed
- Set default invoice status to `draft` on creation

---

## [0.0.128] - 2026-03-19

### Added
- `deleteByInvoice()` method on `InvoiceItemsOrm`
- `updateInvoice()` method on `InvoiceService` for editing draft invoices (customer, description, payment terms, due date, line items)

---

## [0.0.127] - 2026-03-19

### Added
- `InvoiceItemTemplatesOrm` for reusable invoice line item templates, integrated with `InvoiceService`
- `InvoiceService.getInvoiceItems(invoiceId)` method
- `CHANGELOG.md`

---

## [0.0.126] - 2026-03-11

### Fixed
- Prefer-const lint fixes

### Added
- `sendInvoiceEmail` now supports a `ccOwner` option to CC the site owner on sent emails
- Added `cc` field to `MailOptionsBase` and wired it through `ZMailService.send()`

---

## [0.0.125] - 2026-03-11

### Fixed
- Corrected horizontal offset in invoice PDF layout

---

## [0.0.124] - 2026-03-11

### Fixed
- Increased `invoice_number` column to support up to 44 characters (resolves `ER_DATA_TOO_LONG`)

---

## [0.0.123] - 2026-03-11

### Fixed
- Adjusted font size in subsidy section of invoice PDF

---

## [0.0.122] - 2026-03-11

### Fixed
- Updated subsidy total formatting and changed rule style in invoice PDF

---

## [0.0.121] - 2026-03-11

### Fixed
- General invoice PDF layout fix

---

## [0.0.120 – 0.0.118] - 2026-03-11

### Fixed
- Changed subsidy total label to bold for better visibility in invoice PDF
- Updated invoice PDF labels for clarity and adjusted total display logic
- Added spacing in invoice PDF rendering for better readability

---

## [0.0.117] - 2026-03-11

### Fixed
- Swapped description and payment terms order in invoice PDF footer

---

## [0.0.115] - 2026-03-11

### Added
- Dynamic invoice numbering mode (`sequence` | `id`) — invoices can now use the database auto-increment ID as their invoice number
- `invoiceNumberFormat` callback option on `InvoiceService` constructor

---

## [0.0.114] - 2026-03-11

### Added
- Launch configuration for `npm run update` command
- Enhanced text rendering in invoice PDF (fixed `heightOfString` width issue causing text overlap)

---

## [0.0.113] - 2026-03-11

### Added
- Certificate image rendering at the bottom of generated invoice PDFs

---

## [Unreleased pre-0.0.113] - 2026-03-11

### Added
- Two-column footer layout in invoice PDF (description/terms on left, bank details on right)

---

## [0.0.112] - 2026-03-09

### Fixed
- Adjusted invoice logo size and updated text label for clarity

---

## [0.0.109] - 2026-03-07

### Changed
- Refactored `CompanyInfo` structure and adjusted `baseUrl` usage in `InvoiceService`

---

## [0.0.108] - 2026-03-07

### Added
- `resetDatabase` method for comprehensive database management

---

## [0.0.107 – 0.0.106] - 2026-03-07

### Changed
- Improved type definitions and consistency across subscription and invoice inputs
- Updated Mollie services to use public types with improved type exports
- Reorganized types (part 1)

### Added
- Enhanced Mollie integration with subscription management and payment recovery features
- Transaction support added to `ZSQLService` with transaction helpers

---

## [Unreleased] - 2026-03-05

### Added
- Refactored type exports and updated imports across the codebase
- Implemented `ZUserService` for user management and authentication
- Consolidated type exports into `all-types.ts`

---

## [Unreleased] - 2026-03-04

### Added
- `MollieService` for payment and subscription management
