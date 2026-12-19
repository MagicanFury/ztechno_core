import crypto from "crypto"
import { InvoiceItemsOrm } from "../orm/invoice_items_orm"
import { InvoiceItemTemplatesOrm } from "../orm/invoice_item_templates_orm"
import { InvoicePaymentsOrm } from "../orm/invoice_payments_orm"
import { InvoicesOrm } from "../orm/invoices_orm"
import { SubscriptionItemsOrm } from "../orm/subscription_items_orm"
import { SubscriptionsOrm } from "../orm/subscriptions_orm"
import { InvoiceStatusLogOrm } from "../orm/invoice_status_log_orm"
import { PaymentStatusLogOrm } from "../orm/payment_status_log_orm"
import { CustomerService } from "./customer_service"
import { InvoiceAuditService } from "./invoice_audit_service"
import { InvoicePdfRenderer, InvoicePdfRendererLike } from "./invoice_pdf_renderer"
import { RenderData } from "../../core/types/site_config"
import { ZMailService } from "../../core/mail_service"
import { MollieService } from "./mollie_service"
import { ZSQLService } from "../../core/sql_service"
import { parseSubscriptionInterval, addSubscriptionInterval, formatDateOnly } from "../util/subscription_utils"
import { ZInvoice, CreateInvoiceInput, ZInvoiceItem, ZInvoicePayment, CreateInvoiceOverrides, ZInvoiceStatus, ZIssuedPayToken, ZPayResolveResult, ZSubscription, ZInvoiceItemTemplate, MarkInvoicePaidInput, UnmarkInvoicePaidInput, ZCustomer, ZInvoiceCustomerSnapshot, CreateCreditNoteInput, SettleCreditNoteInput } from "../types/mollie_types"
import { formatDatetime, toDatetime, toDatetimeFromDateOnly } from "../../core/orm/orm"

export class InvoiceService {
  private invoicesOrm: InvoicesOrm
  private itemsOrm: InvoiceItemsOrm
  private paymentsOrm: InvoicePaymentsOrm
  private templateOrm: InvoiceItemTemplatesOrm
  private subscriptionsOrm: SubscriptionsOrm
  private subscriptionItemsOrm: SubscriptionItemsOrm
  private invoiceStatusLogOrm: InvoiceStatusLogOrm
  private paymentStatusLogOrm: PaymentStatusLogOrm
  private auditService: InvoiceAuditService
  private payTokenSecret = this.opt.payTokenSecret || ''
  private payTokenLifetimeMs = 60 * 24 * 60 * 60 * 1000 
  private mailService: ZMailService
  private invoiceNumberMode: 'sequence' | 'id'
  private invoiceNumberFormat: (id: number) => string

  private get config() { return this.opt.siteConfig }
  private get baseUrl() { return this.opt.siteConfig.baseUrl }

  constructor(private opt: { sqlService: ZSQLService, mollieService: MollieService, customerService: CustomerService, mailService: ZMailService, siteConfig: Omit<RenderData, "context">, payTokenSecret: string, invoiceNumberMode?: 'sequence' | 'id', invoiceNumberFormat?: (id: number) => string, paymentDetailsInHeader?: boolean, pdfRenderer?: InvoicePdfRendererLike }) {
    this.invoiceStatusLogOrm = new InvoiceStatusLogOrm({ sqlService: opt.sqlService })
    this.paymentStatusLogOrm = new PaymentStatusLogOrm({ sqlService: opt.sqlService })
    this.invoicesOrm = new InvoicesOrm({ sqlService: opt.sqlService, statusLogOrm: this.invoiceStatusLogOrm })
    this.itemsOrm = new InvoiceItemsOrm({ sqlService: opt.sqlService })
    this.paymentsOrm = new InvoicePaymentsOrm({ sqlService: opt.sqlService, paymentLogOrm: this.paymentStatusLogOrm })
    this.templateOrm = new InvoiceItemTemplatesOrm({ sqlService: opt.sqlService })
    this.subscriptionsOrm = new SubscriptionsOrm({ sqlService: opt.sqlService })
    this.subscriptionItemsOrm = new SubscriptionItemsOrm({ sqlService: opt.sqlService })
    this.auditService = new InvoiceAuditService({
      sqlService: opt.sqlService,
      invoiceStatusLogOrm: this.invoiceStatusLogOrm,
      paymentStatusLogOrm: this.paymentStatusLogOrm,
    })
    this.mailService = opt.mailService
    this.invoiceNumberMode = opt.invoiceNumberMode ?? 'sequence'
    this.invoiceNumberFormat = opt.invoiceNumberFormat ?? ((id: number) => `INV-${id.toString().padStart(6, '0')}`)
  }

  /** Returns the audit service for querying audit logs and timeline */
  public getAuditService() { return this.auditService }

  async autoInit() {
    await this.invoicesOrm.ensureTableExists()
    await this.itemsOrm.ensureTableExists()
    await this.paymentsOrm.ensureTableExists()
    await this.templateOrm.ensureTableExists()
    await this.auditService.autoInit()
    await this.ensurePayTokenSchema()
    await this.ensureSubscriptionInvoiceSchema()
    await this.ensureInvoicePaymentSchema()
    await this.ensureManualPaymentSchema()
    await this.ensureSubsidyItemTypeSchema()
    await this.ensureSentCountSchema()
    await this.ensureArchivedAtSchema()
    await this.ensureCustomerSnapshotSchema()
    await this.ensureCreditNoteSchema()
  }

  private async ensureCreditNoteSchema() {
    const table = this.invoicesOrm.alias
    const ensureColumn = async (column: string, sqlType: string) => {
      const rows = await this.opt.sqlService.exec<any>({
        query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME=:columnName LIMIT 1`,
        params: { schema: this.opt.sqlService.database, tableName: table, columnName: column }
      })
      if (!rows?.[0]) {
        await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${sqlType}`)
      }
    }

    await ensureColumn('document_type', "ENUM('invoice','credit_note') NOT NULL DEFAULT 'invoice'")
    await ensureColumn('credited_invoice_id', 'BIGINT UNSIGNED NULL')

    const indexRows = await this.opt.sqlService.exec<any>({
      query: `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND INDEX_NAME='idx_invoices_credited' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!indexRows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD KEY idx_invoices_credited (credited_invoice_id)`)
    }
  }

  private async ensureCustomerSnapshotSchema() {
    const table = this.invoicesOrm.alias
    const rows = await this.opt.sqlService.exec<any>({
      query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME='customer_snapshot' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!rows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN customer_snapshot JSON NULL AFTER archived_at`)
    }
  }

  private async ensurePayTokenSchema() {
    const table = this.invoicesOrm.alias
    const ensureColumn = async (column: string, sqlType: string) => {
      const rows = await this.opt.sqlService.exec<any>({
        query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME=:columnName LIMIT 1`,
        params: { schema: this.opt.sqlService.database, tableName: table, columnName: column }
      })
      if (!rows?.[0]) {
        await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${sqlType}`)
      }
    }

    await ensureColumn('pay_token_hash', 'CHAR(64) NULL')
    await ensureColumn('pay_token_expires_at', 'DATETIME NULL')
    await ensureColumn('pay_token_finalized_at', 'DATETIME NULL')

    const indexRows = await this.opt.sqlService.exec<any>({
      query: `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND INDEX_NAME='uq_invoices_pay_token_hash' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!indexRows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD UNIQUE KEY uq_invoices_pay_token_hash (pay_token_hash)`)
    }
  }

  private async ensureSubscriptionInvoiceSchema() {
    const table = this.invoicesOrm.alias
    const ensureColumn = async (column: string, sqlType: string) => {
      const rows = await this.opt.sqlService.exec<any>({
        query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME=:columnName LIMIT 1`,
        params: { schema: this.opt.sqlService.database, tableName: table, columnName: column }
      })
      if (!rows?.[0]) {
        await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${sqlType}`)
      }
    }

    await ensureColumn('subscription_id', 'BIGINT UNSIGNED NULL')
    await ensureColumn('subscription_period_start', 'DATETIME NULL')
    await ensureColumn('subscription_period_end', 'DATETIME NULL')

    const indexRows = await this.opt.sqlService.exec<any>({
      query: `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND INDEX_NAME='idx_invoices_subscription' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!indexRows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD KEY idx_invoices_subscription (subscription_id)`)
    }
  }

  private async ensureSubsidyItemTypeSchema() {
    const table = this.itemsOrm.alias
    const rows = await this.opt.sqlService.exec<any>({
      query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME='item_type' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!rows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN item_type ENUM('service','subsidy') NOT NULL DEFAULT 'service' AFTER invoice_id`)
    }
  }

  private async ensureSentCountSchema() {
    const table = this.invoicesOrm.alias
    const rows = await this.opt.sqlService.exec<any>({
      query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME='times_sent' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!rows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN times_sent INT NOT NULL DEFAULT 0 AFTER checkout_url`)
    }
  }

  private async ensureArchivedAtSchema() {
    const table = this.invoicesOrm.alias
    const rows = await this.opt.sqlService.exec<any>({
      query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME='archived_at' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!rows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN archived_at DATETIME NULL AFTER times_sent`)
    }
  }

  private async ensureInvoicePaymentSchema() {
    const table = this.paymentsOrm.alias
    const ensureColumn = async (column: string, sqlType: string) => {
      const rows = await this.opt.sqlService.exec<any>({
        query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME=:columnName LIMIT 1`,
        params: { schema: this.opt.sqlService.database, tableName: table, columnName: column }
      })
      if (!rows?.[0]) {
        await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${sqlType}`)
      }
    }

    await ensureColumn('sequence_type', "ENUM('oneoff','first','recurring') NULL")
    await ensureColumn('mollie_subscription_id', 'VARCHAR(64) NULL')

    const indexRows = await this.opt.sqlService.exec<any>({
      query: `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND INDEX_NAME='idx_payments_subscription' LIMIT 1`,
      params: { schema: this.opt.sqlService.database, tableName: table }
    })
    if (!indexRows?.[0]) {
      await this.opt.sqlService.query(`ALTER TABLE \`${table}\` ADD KEY idx_payments_subscription (mollie_subscription_id)`)
    }
  }

  /**
   * Adds the columns required to record manually-marked-paid invoices on the
   * `mollie_invoice_payments` table:
   *   - `source` ENUM('mollie','manual') NOT NULL DEFAULT 'mollie'
   *   - `manual_method` ENUM('cash','bank_transfer','other') NULL
   *   - `manual_reference` VARCHAR(255) NULL
   * Also relaxes `mollie_payment_id` to allow NULL so manual rows can be inserted
   * without a Mollie payment id, and relaxes the same column on the payment
   * status log so audit log entries for manual rows are accepted.
   */
  private async ensureManualPaymentSchema() {
    const payments = this.paymentsOrm.alias
    const payLog = this.paymentStatusLogOrm.alias
    const schema = this.opt.sqlService.database

    const columnExists = async (table: string, column: string) => {
      const rows = await this.opt.sqlService.exec<any>({
        query: `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME=:columnName LIMIT 1`,
        params: { schema, tableName: table, columnName: column }
      })
      return !!rows?.[0]
    }

    const indexExists = async (table: string, indexName: string) => {
      const rows = await this.opt.sqlService.exec<any>({
        query: `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND INDEX_NAME=:indexName LIMIT 1`,
        params: { schema, tableName: table, indexName }
      })
      return !!rows?.[0]
    }

    const isColumnNullable = async (table: string, column: string) => {
      const rows = await this.opt.sqlService.exec<{ IS_NULLABLE: string }>({
        query: `SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=:schema AND TABLE_NAME=:tableName AND COLUMN_NAME=:columnName LIMIT 1`,
        params: { schema, tableName: table, columnName: column }
      })
      return rows?.[0]?.IS_NULLABLE === 'YES'
    }

    // Add new columns to mollie_invoice_payments
    if (!(await columnExists(payments, 'source'))) {
      await this.opt.sqlService.query(`ALTER TABLE \`${payments}\` ADD COLUMN source ENUM('mollie','manual') NOT NULL DEFAULT 'mollie' AFTER mollie_payment_id`)
    }
    if (!(await columnExists(payments, 'manual_method'))) {
      await this.opt.sqlService.query(`ALTER TABLE \`${payments}\` ADD COLUMN manual_method ENUM('cash','bank_transfer','other') NULL AFTER method`)
    }
    if (!(await columnExists(payments, 'manual_reference'))) {
      await this.opt.sqlService.query(`ALTER TABLE \`${payments}\` ADD COLUMN manual_reference VARCHAR(255) NULL AFTER manual_method`)
    }
    if (!(await indexExists(payments, 'idx_payments_source'))) {
      await this.opt.sqlService.query(`ALTER TABLE \`${payments}\` ADD KEY idx_payments_source (source)`)
    }

    // Relax NOT NULL on mollie_payment_id (both tables) so manual rows can be persisted
    if (!(await isColumnNullable(payments, 'mollie_payment_id'))) {
      await this.opt.sqlService.query(`ALTER TABLE \`${payments}\` MODIFY COLUMN mollie_payment_id VARCHAR(64) NULL`)
    }
    if (!(await isColumnNullable(payLog, 'mollie_payment_id'))) {
      await this.opt.sqlService.query(`ALTER TABLE \`${payLog}\` MODIFY COLUMN mollie_payment_id VARCHAR(64) NULL`)
    }
  }

  private async generateInvoiceNumber(): Promise<string> {
    const now = new Date()
    const year = now.getFullYear()
    
    // Get the highest invoice number for this year
    const lastInvoice = await this.invoicesOrm.findLastByYear(year)
    let sequence = 1
    
    if (lastInvoice?.invoice_number) {
      // Extract sequence from format "INV-YYYY-NNNNNN"
      const match = lastInvoice.invoice_number.match(/INV-\d{4}-(\d+)/)
      if (match) {
        sequence = parseInt(match[1], 10) + 1
      }
    }
    
    return `INV-${year}-${sequence.toString().padStart(6, '0')}`
  }

  private getWebhookUrl() {
    return this.opt.mollieService.webhookUrl
  }

  private signPayTokenRaw(raw: string) {
    if (!this.payTokenSecret) {
      throw new Error('PAY_TOKEN_SECRET or Mollie key is required for pay token signing')
    }
    return crypto.createHmac('sha256', this.payTokenSecret).update(raw).digest('hex')
  }

  private buildPayToken(raw: string) {
    const signature = this.signPayTokenRaw(raw)
    return `${raw}.${signature}`
  }

  private parseSignedPayToken(token: string) {
    const separator = token.lastIndexOf('.')
    if (separator <= 0 || separator >= token.length - 1) {
      return null
    }
    const raw = token.substring(0, separator)
    const signature = token.substring(separator + 1)
    return { raw, signature }
  }

  private verifySignedPayToken(token: string) {
    const parsed = this.parseSignedPayToken(token)
    if (!parsed) {
      return null
    }
    const expected = this.signPayTokenRaw(parsed.raw)
    const expectedBuf = Buffer.from(expected)
    const signatureBuf = Buffer.from(parsed.signature)
    if (expectedBuf.length !== signatureBuf.length) {
      return null
    }
    const valid = crypto.timingSafeEqual(new Uint8Array(expectedBuf), new Uint8Array(signatureBuf))
    if (!valid) {
      return null
    }
    return parsed.raw
  }

  private hashPayTokenRaw(raw: string) {
    return crypto.createHash('sha256').update(raw).digest('hex')
  }

  /** Parses `inv_<id>_<nonce>` (legacy) and `inv_<id>_<nonce>_<bind>` (bound to the invoice, see computePayTokenBind). */
  private parsePayTokenRaw(raw: string): { invoiceId: number, bind: string | null } | null {
    const match = raw.match(/^inv_(\d+)_[0-9a-f]+(?:_([0-9a-f]{16}))?$/)
    if (!match) {
      return null
    }
    const invoiceId = Number(match[1])
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
      return null
    }
    return { invoiceId, bind: match[2] ?? null }
  }

  /**
   * The stored creation time as a `YYYY-MM-DD HH:MM:SS` wall-clock string. A Date is read in UTC (the service
   * parses SQL datetimes with dateStringTimezone '+00:00'), so the result does not depend on the process timezone
   * and is identical whether created_at arrives as a string or as a Date.
   */
  private payTokenCreatedAtKey(createdAt: string | Date | undefined): string | null {
    if (createdAt instanceof Date) {
      return Number.isNaN(createdAt.getTime()) ? null : createdAt.toISOString().substring(0, 19).replace('T', ' ')
    }
    if (typeof createdAt === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(createdAt)) {
      return createdAt.substring(0, 19).replace('T', ' ')
    }
    return null
  }

  /**
   * Ties a token to one specific invoice record (id + creation time), so the same id in another
   * database (same pay token secret) can never validate the token. Returns null when the invoice has no usable created_at.
   */
  private computePayTokenBind(invoice: ZInvoice): string | null {
    const createdAtKey = this.payTokenCreatedAtKey(invoice.created_at)
    if (!invoice.id || !createdAtKey) {
      return null
    }
    return crypto.createHmac('sha256', this.payTokenSecret).update(`bind:${invoice.id}:${createdAtKey}`).digest('hex').substring(0, 16)
  }

  /** Whether a token that is not the invoice's current token may still open this invoice (superseded by a resend). */
  private isSupersededTokenAllowed(invoice: ZInvoice, parsed: { bind: string | null }): boolean {
    if (parsed.bind) {
      const expected = this.computePayTokenBind(invoice)
      if (!expected) {
        return false
      }
      return crypto.timingSafeEqual(new Uint8Array(Buffer.from(expected)), new Uint8Array(Buffer.from(parsed.bind)))
    }
    // Legacy tokens carry no binding: never expose an already paid/finalized invoice through them.
    return !this.isInvoiceFinalizedForPay(invoice)
  }

  private async getInvoiceBundle(invoiceId: number) {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found`)
    }
    const items = await this.itemsOrm.findByInvoice(invoiceId)
    const liveCustomer = await this.opt.customerService.findById(invoice.customer_id)
    if (!liveCustomer) {
      throw new Error(`Customer ${invoice.customer_id} not found`)
    }
    // Drafts follow the live customer. Once an invoice has left draft (sent, paid, ...), its customer details are frozen.
    let snapshot = InvoiceService.parseCustomerSnapshot(invoice.customer_snapshot)
    if (!snapshot && ((invoice.times_sent ?? 0) > 0 || invoice.status !== 'draft')) {
      snapshot = await this.freezeCustomerSnapshot(invoiceId, liveCustomer)
    }
    // Only the printed billing details come from the snapshot; contact details (e-mail, phone) and ids stay live.
    const customer: ZCustomer = snapshot ? { ...liveCustomer, ...snapshot } : liveCustomer
    const creditedInvoice = invoice.credited_invoice_id ? await this.invoicesOrm.findById(invoice.credited_invoice_id) : undefined
    return { invoice, items, customer, liveCustomer, creditedInvoice }
  }

  private static parseCustomerSnapshot(raw: ZInvoice['customer_snapshot']): ZInvoiceCustomerSnapshot | undefined {
    if (!raw) return undefined
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
      return parsed && typeof parsed === 'object' ? parsed as ZInvoiceCustomerSnapshot : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Freezes the customer details printed on the invoice (name, company, VAT number, address) at their current values.
   * Does nothing when a snapshot already exists. Returns the snapshot that is in effect afterwards.
   */
  public async freezeCustomerSnapshot(invoiceId: number, customer?: ZCustomer): Promise<ZInvoiceCustomerSnapshot | undefined> {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) throw new Error(`Invoice ${invoiceId} not found`)
    const existing = InvoiceService.parseCustomerSnapshot(invoice.customer_snapshot)
    if (existing) return existing
    const live = customer ?? await this.opt.customerService.findById(invoice.customer_id)
    if (!live) throw new Error(`Customer ${invoice.customer_id} not found`)
    const snapshot: ZInvoiceCustomerSnapshot = {
      name: live.name,
      company: live.company ?? null,
      btw_nummer: live.btw_nummer ?? null,
      address_line1: live.address_line1 ?? null,
      address_line2: live.address_line2 ?? null,
      postal_code: live.postal_code ?? null,
      city: live.city ?? null,
      country: live.country ?? null,
    }
    if (await this.invoicesOrm.setCustomerSnapshotIfEmpty(invoiceId, snapshot)) return snapshot
    // Lost a race with a concurrent freeze: use the stored one.
    const stored = await this.invoicesOrm.findById(invoiceId)
    return InvoiceService.parseCustomerSnapshot(stored?.customer_snapshot) ?? snapshot
  }

  private calcTotals(items: CreateInvoiceInput['items']) {
    let amount_due = 0
    const mapped = items.map((item, idx) => {
      const itemType = item.item_type ?? 'service'
      const total_ex_vat = Number(item.quantity) * Number(item.unit_price)
      // Subsidy items are VAT-exempt gross deductions (vat_rate forced to 0)
      const effectiveVatRate = itemType === 'subsidy' ? 0 : Number(item.vat_rate || 0)
      const total_inc_vat = total_ex_vat * (1 + effectiveVatRate / 100)
      if (item.item_type !== 'subsidy') {
        amount_due += total_inc_vat
      }
      return {
        invoice_id: 0,
        item_type: itemType,
        description: item.description,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
        vat_rate: effectiveVatRate,
        total_ex_vat,
        total_inc_vat,
        sort_order: item.sort_order ?? idx,
      } as ZInvoiceItem
    })
    return { amount_due: Number(amount_due.toFixed(2)), items: mapped }
  }

  private createPayTokenRaw(invoice: ZInvoice) {
    const nonce = crypto.randomBytes(16).toString('hex')
    const bind = this.computePayTokenBind(invoice)
    return bind ? `inv_${invoice.id}_${nonce}_${bind}` : `inv_${invoice.id}_${nonce}`
  }

  private isInvoicePaid(invoice?: ZInvoice) {
    return invoice?.status === 'paid'
  }

  private isInvoiceFinalizedForPay(invoice?: ZInvoice) {
    return this.isInvoicePaid(invoice) || !!invoice?.pay_token_finalized_at
  }

  private isTokenExpired(invoice: ZInvoice) {
    if (!invoice.pay_token_expires_at) {
      return true
    }
    return new Date(invoice.pay_token_expires_at).getTime() <= Date.now()
  }
  
  public async createMolliePaymentForInvoice(
    invoice: ZInvoice,
    opt?: { sequenceType?: 'oneoff'|'first'|'recurring', mandateId?: string|null, metadata?: Record<string, any> }
  ) {
    if (invoice.document_type === 'credit_note') {
      throw new Error(`Credit note ${invoice.invoice_number} cannot be paid`)
    }
    const customer = await this.opt.customerService.findById(invoice.customer_id)
    if (!customer) {
      throw new Error(`Customer ${invoice.customer_id} not found`)
    }
    if (!customer.mollie_customer_id) {
      throw new Error(`Customer ${customer.id} missing mollie_customer_id`)
    }

    const metadata: Record<string, any> = {
      ...(invoice.metadata ?? {}),
      ...(opt?.metadata ?? {}),
    }
    metadata.invoice_number = invoice.invoice_number
    metadata.customer_id = customer.id
    metadata.invoice_id = invoice.id
    if (invoice.subscription_id) {
      metadata.subscription_id = invoice.subscription_id
    }
    if (invoice.payment_terms) {
      metadata.payment_terms = invoice.payment_terms
    }
    if (invoice.due_date) {
      metadata.due_date = invoice.due_date
    }
    // Store line items for recovery (omitted if metadata would exceed Mollie's 1024-byte limit)
    const invoiceItems = await this.itemsOrm.findByInvoice(invoice.id!)
    if (invoiceItems.length > 0) {
      const candidateItems = invoiceItems.map(it => ({
        d: it.description,
        q: it.quantity,
        u: it.unit_price,
        v: it.vat_rate,
        t: it.item_type ?? 'service',
      }))
      const withItems = { ...metadata, items: candidateItems }
      if (Buffer.byteLength(JSON.stringify(withItems), 'utf8') <= 1024) {
        metadata.items = candidateItems
      }
    }

    const payment = await this.opt.mollieService.createPayment({
      amount: { currency: invoice.currency || 'EUR', value: Number(invoice.amount_due).toFixed(2) },
      description: invoice.description || `Invoice ${invoice.invoice_number}`,
      redirectUrl: `${this.baseUrl}/pay/success?invoice=${encodeURIComponent(invoice.invoice_number)}`,
      webhookUrl: this.getWebhookUrl(),
      customerId: customer.mollie_customer_id,
      metadata,
      sequenceType: (opt?.sequenceType ?? 'oneoff') as any,
      mandateId: opt?.mandateId ?? undefined,
    })

    await this.paymentsOrm.upsert({
      invoice_id: invoice.id!,
      mollie_payment_id: payment.id,
      status: payment.status as any,
      sequence_type: (payment.sequenceType as any) ?? (opt?.sequenceType ?? 'oneoff'),
      mollie_subscription_id: (payment.subscriptionId as any) ?? null,
      method: payment.method ?? null,
      amount: Number(payment.amount.value),
      currency: payment.amount.currency,
      checkout_url: payment?._links?.checkout?.href ?? null,
      paid_at: toDatetime(payment.paidAt ?? null),
      expires_at: toDatetime(payment.expiresAt as any),
      mandate_id: (payment.mandateId as any) ?? (opt?.mandateId ?? null),
    }, { actorType: 'system', note: 'Payment created via Mollie API' })

    await this.invoicesOrm.updatePaymentRef(invoice.id!, {
      mollie_payment_id: payment.id,
      checkout_url: payment?.getCheckoutUrl() ?? payment?._links?.checkout?.href ?? null,
    })

    return payment
  }

  private async issueOrRotatePayToken(invoice: ZInvoice): Promise<ZIssuedPayToken> {
    if (invoice.document_type === 'credit_note') {
      throw new Error(`Credit note ${invoice.invoice_number} has no pay link`)
    }
    if (this.isInvoiceFinalizedForPay(invoice)) {
      throw new Error(`Invoice ${invoice.invoice_number} is already finalized`)
    }
    const raw = this.createPayTokenRaw(invoice)
    const token = this.buildPayToken(raw)
    const expiresAtDate = new Date(Date.now() + this.payTokenLifetimeMs)
    const expiresAt = formatDatetime(expiresAtDate)
    const tokenHash = this.hashPayTokenRaw(raw)

    await this.invoicesOrm.setPayToken(invoice.id!, {
      pay_token_hash: tokenHash,
      pay_token_expires_at: expiresAt,
    })

    return {
      token,
      expiresAt,
      payUrl: `${this.baseUrl}/pay?token=${encodeURIComponent(token)}`,
    }
  }

  public async ensurePayLink(invoiceId: number): Promise<ZIssuedPayToken> {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found`)
    }
    if (invoice.document_type === 'credit_note') {
      throw new Error(`Credit note ${invoice.invoice_number} has no pay link`)
    }
    if (this.isInvoiceFinalizedForPay(invoice)) {
      return {
        token: '',
        expiresAt: invoice.pay_token_expires_at ?? formatDatetime(new Date()),
        payUrl: `${this.baseUrl}/pay/success?invoice=${encodeURIComponent(invoice.invoice_number)}`,
      }
    }
    return await this.issueOrRotatePayToken(invoice)
  }

  public async resolvePayToken(token: string): Promise<ZPayResolveResult> {
    const raw = this.verifySignedPayToken(token)
    if (!raw) {
      throw new Error('Invalid pay token')
    }

    const tokenHash = this.hashPayTokenRaw(raw)
    let invoice = await this.invoicesOrm.findByPayTokenHash(tokenHash)
    if (!invoice) {
      // Fallback: token may be valid but superseded by a newer resend. The invoice id in the token alone is not
      // proof of ownership (databases sharing the pay token secret can reuse ids), so the token must be bound to it.
      const parsed = this.parsePayTokenRaw(raw)
      if (parsed) {
        const candidate = await this.invoicesOrm.findById(parsed.invoiceId)
        if (candidate && this.isSupersededTokenAllowed(candidate, parsed)) {
          invoice = candidate
        }
      }
    }
    if (!invoice) {
      throw new Error('Pay token not found')
    }

    if (this.isInvoicePaid(invoice)) {
      await this.invoicesOrm.finalizePayToken(invoice.id!)
      return { action: 'paid', invoice }
    }

    if (this.isTokenExpired(invoice)) {
      throw new Error('Pay token expired')
    }

    if (invoice.mollie_payment_id) {
      const existingPayment = await this.opt.mollieService.getPayment(invoice.mollie_payment_id)
      const mapped = this.opt.mollieService.mapPaymentStatus(existingPayment.status as any)
      if (mapped === 'paid') {
        await this.syncPayment(existingPayment.id)
        const paidInvoice = await this.invoicesOrm.findById(invoice.id!)
        if (paidInvoice) {
          await this.invoicesOrm.finalizePayToken(paidInvoice.id!)
          return { action: 'paid', invoice: paidInvoice }
        }
      }
      const checkoutUrl = existingPayment?.getCheckoutUrl() || existingPayment?._links?.checkout?.href
      const checkoutExpiresAtMs = existingPayment.expiresAt ? new Date(existingPayment.expiresAt as any).getTime() : null
      const isCheckoutExpired = checkoutExpiresAtMs != null && checkoutExpiresAtMs <= Date.now()
      if (existingPayment.status === 'open' && checkoutUrl && !isCheckoutExpired) {
        return { action: 'redirect', checkoutUrl, invoice }
      }
    }

    const payment = await this.createMolliePaymentForInvoice(invoice, {
      sequenceType: invoice.subscription_id ? 'first' : 'oneoff',
    })
    const checkoutUrl = payment?.getCheckoutUrl() || payment?._links?.checkout?.href
    if (!checkoutUrl) {
      throw new Error('Failed to create checkout URL')
    }
    const updatedInvoice = await this.invoicesOrm.findById(invoice.id!)
    return { action: 'redirect', checkoutUrl, invoice: updatedInvoice || invoice }
  }

  public async listInvoices(): Promise<ZInvoice[]> {
    return await this.invoicesOrm.findAll()
  }

  public async getInvoiceById(invoiceId: number): Promise<ZInvoice|undefined> {
    return await this.invoicesOrm.findById(invoiceId)
  }

  public async listPayments(invoice_id: number): Promise<ZInvoicePayment[]> {
    return await this.paymentsOrm.findByInvoice(invoice_id)
  }

  public async getInvoiceItems(invoiceId: number): Promise<ZInvoiceItem[]> {
    return await this.itemsOrm.findByInvoice(invoiceId)
  }

  public async updateInvoice(
    invoiceId: number,
    input: Partial<Pick<CreateInvoiceInput, 'customer_id' | 'description' | 'payment_terms' | 'due_date' | 'hide_product_price' | 'issued_at'>> & { items?: CreateInvoiceInput['items'] }
  ): Promise<ZInvoice> {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) throw new Error(`Invoice ${invoiceId} not found`)
    if (invoice.document_type === 'credit_note') throw new Error(`Credit note ${invoice.invoice_number} cannot be edited; archive it and create a new one`)
    if (invoice.status !== 'draft') throw new Error(`Invoice ${invoice.invoice_number} cannot be edited (status: ${invoice.status})`)
    if (this.invoicesOrm.isArchived(invoice)) throw new Error(`Invoice ${invoice.invoice_number} cannot be edited (archived)`)
    if ((invoice.times_sent ?? 0) > 0) throw new Error(`Invoice ${invoice.invoice_number} cannot be edited (already sent ${invoice.times_sent} time(s))`)

    const updateFields: Parameters<InvoicesOrm['updateMutableFields']>[1] = {}

    if (input.customer_id !== undefined) {
      const customer = await this.opt.customerService.findById(input.customer_id)
      if (!customer) throw new Error(`Customer ${input.customer_id} not found`)
      updateFields.customer_id = input.customer_id
      updateFields.mollie_customer_id = customer.mollie_customer_id ?? null
    }
    if ('description' in input)    updateFields.description    = input.description    ?? null
    if ('payment_terms' in input)  updateFields.payment_terms  = input.payment_terms  ?? null
    if ('due_date' in input)       updateFields.due_date       = input.due_date       ?? null
    if ('hide_product_price' in input) updateFields.hide_product_price = input.hide_product_price ?? true
    if ('issued_at' in input)      updateFields.issued_at      = input.issued_at      ?? null
    if (input.items) {
      const { items: calcedItems, amount_due } = this.calcTotals(input.items)
      updateFields.amount_due = amount_due
      await this.invoicesOrm.updateMutableFields(invoiceId, updateFields)
      await this.itemsOrm.deleteByInvoice(invoiceId)
      await this.itemsOrm.bulkInsert(calcedItems.map(it => ({ ...it, invoice_id: invoiceId })))
    } else {
      await this.invoicesOrm.updateMutableFields(invoiceId, updateFields)
    }

    const updated = await this.invoicesOrm.findById(invoiceId)
    if (!updated) throw new Error(`Invoice ${invoiceId} not found after update`)
    return updated
  }

  // ==================== Archive ====================

  public async archiveInvoice(invoiceId: number) {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found`)
    }
    if (this.invoicesOrm.isArchived(invoice)) {
      return invoice
    }
    await this.invoicesOrm.setArchivedAt(invoiceId)

    // Audit log: record archive event
    await this.invoiceStatusLogOrm.insert({
      invoice_id: invoiceId,
      from_status: invoice.status,
      to_status: invoice.status,
      actor_type: 'admin',
      note: 'Invoice archived (archived_at set)',
    })

    return await this.invoicesOrm.findById(invoiceId)
  }

  public async unarchiveInvoice(invoiceId: number) {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found`)
    }
    if (!this.invoicesOrm.isArchived(invoice)) {
      return invoice
    }
    await this.invoicesOrm.clearArchivedAt(invoiceId)

    // Audit log: record unarchive event
    await this.invoiceStatusLogOrm.insert({
      invoice_id: invoiceId,
      from_status: invoice.status,
      to_status: invoice.status,
      actor_type: 'admin',
      note: 'Invoice unarchived (archived_at cleared)',
    })

    return await this.invoicesOrm.findById(invoiceId)
  }

  // ==================== Manual Payment ====================

  /**
   * Marks an invoice as paid manually (e.g. cash, bank transfer received outside Mollie).
   * Creates a manual payment row, transitions the invoice to `paid`, finalizes any
   * outstanding pay token, and (by default) sends a receipt email.
   *
   * Guard rails:
   * - Invoice must exist, not be archived, not already be `paid` or `refunded`.
   * - For subscription invoices: the subscription must already have a `mollie_subscription_id`.
   *   Manually marking the FIRST payment of a Mollie subscription is rejected because it
   *   would prevent Mollie subscription activation (which only happens via webhook).
   * - Concurrent Mollie webhook race: a later webhook may still write its own payment row
   *   and refresh `paid_at`. Both audit trails are preserved.
   */
  public async markInvoicePaidManually(
    invoiceId: number,
    input: MarkInvoicePaidInput
  ): Promise<{ invoice: ZInvoice, payment: ZInvoicePayment }> {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found`)
    }
    if (invoice.document_type === 'credit_note') {
      throw new Error(`Credit note ${invoice.invoice_number} cannot be marked as paid; settle it instead`)
    }
    if (this.invoicesOrm.isArchived(invoice)) {
      throw new Error(`Invoice ${invoiceId} is archived and cannot be marked as paid`)
    }
    if (invoice.status === 'paid') {
      throw new Error(`Invoice ${invoiceId} is already paid`)
    }
    if (invoice.status === 'refunded') {
      throw new Error(`Invoice ${invoiceId} is refunded and cannot be marked as paid`)
    }
    if (Number(invoice.amount_due) <= 0) {
      throw new Error(`Invoice ${invoiceId} has no amount due`)
    }
    if (!input?.method) {
      throw new Error(`Manual payment method is required (cash | bank_transfer | other)`)
    }

    if (invoice.subscription_id) {
      const subscription = await this.subscriptionsOrm.findById(invoice.subscription_id)
      if (subscription && !subscription.mollie_subscription_id) {
        throw new Error(
          `Cannot manually mark invoice ${invoiceId} paid: it is the first payment of subscription ${subscription.id} and would prevent Mollie subscription activation. Use a Mollie payment for the first invoice.`
        )
      }
    }

    const paidAt = input.paid_at ?? formatDatetime(new Date())
    const reference = input.reference ?? null
    const auditNote = input.note
      ?? `Manually marked as paid (${input.method}${reference ? `: ${reference}` : ''})`

    const payment = await this.paymentsOrm.insertManual({
      invoice_id: invoice.id!,
      mollie_payment_id: null,
      status: 'paid',
      method: null,
      manual_method: input.method,
      manual_reference: reference,
      amount: Number(invoice.amount_due),
      currency: invoice.currency || 'EUR',
      paid_at: paidAt,
    }, { actorType: 'admin', note: auditNote })

    const previousStatus = invoice.status
    await this.invoicesOrm.updateStatus(
      invoice.id!,
      'paid',
      Number(invoice.amount_due),
      paidAt,
      {
        fromStatus: previousStatus,
        actorType: 'admin',
        note: auditNote,
      }
    )
    await this.invoicesOrm.finalizePayToken(invoice.id!)

    const sendReceipt = input.sendReceipt !== false
    if (sendReceipt) {
      try {
        await this.sendInvoiceEmail(invoice.id!, undefined, { mode: 'receipt', ccOwner: true })
      } catch (err: any) {
        // Receipt email is best-effort; do not fail the mark-as-paid operation.
        console.warn(`[InvoiceService] Failed to send receipt email for invoice ${invoiceId}: ${err?.message ?? err}`)
      }
    }

    const updated = await this.invoicesOrm.findById(invoice.id!)
    if (!updated) {
      throw new Error(`Invoice ${invoiceId} not found after manual payment`)
    }
    return { invoice: updated, payment }
  }

  /**
   * Reverses a manual mark-as-paid. Only allowed when the most recent payment row
   * for the invoice was created via `markInvoicePaidManually` (i.e. `source='manual'`)
   * to prevent reverting genuine Mollie-confirmed payments.
   *
   * Effects:
   * - Cancels the manual payment row (status='canceled').
   * - Resets the invoice: status -> 'pending', amount_paid=0, paid_at=NULL.
   * - Clears `pay_token_finalized_at` and re-issues a fresh pay link.
   */
  public async unmarkInvoicePaid(
    invoiceId: number,
    input?: UnmarkInvoicePaidInput
  ): Promise<{ invoice: ZInvoice, pay: ZIssuedPayToken }> {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found`)
    }
    if (invoice.document_type === 'credit_note') {
      throw new Error(`Credit note ${invoice.invoice_number} cannot be unmarked`)
    }
    if (this.invoicesOrm.isArchived(invoice)) {
      throw new Error(`Invoice ${invoiceId} is archived`)
    }
    if (invoice.status !== 'paid') {
      throw new Error(`Invoice ${invoiceId} is not paid (status=${invoice.status})`)
    }

    const latest = await this.paymentsOrm.findLatestByInvoice(invoice.id!)
    if (!latest) {
      throw new Error(`Invoice ${invoiceId} has no payment rows to reverse`)
    }
    if (latest.source !== 'manual') {
      throw new Error(`Cannot unmark: latest payment for invoice ${invoiceId} is from Mollie, not a manual entry`)
    }
    if (latest.status !== 'paid') {
      throw new Error(`Latest manual payment for invoice ${invoiceId} is not in 'paid' state (status=${latest.status})`)
    }

    const auditNote = input?.note ?? 'Manual payment reversed'

    await this.paymentsOrm.updateStatusById(latest.id!, 'canceled', {
      actorType: 'admin',
      note: auditNote,
    })

    await this.invoicesOrm.clearPaymentFields(invoice.id!)
    await this.invoicesOrm.updateStatus(
      invoice.id!,
      'pending',
      undefined,
      undefined,
      {
        fromStatus: 'paid',
        actorType: 'admin',
        note: auditNote,
      }
    )

    const updated = await this.invoicesOrm.findById(invoice.id!)
    if (!updated) {
      throw new Error(`Invoice ${invoiceId} not found after unmark`)
    }
    const pay = await this.ensurePayLink(invoice.id!)
    return { invoice: updated, pay }
  }

  // ==================== Duplicate ====================

  public async duplicateInvoice(sourceInvoiceId: number, customerId: number) {
    const source = await this.invoicesOrm.findById(sourceInvoiceId)
    if (source?.document_type === 'credit_note') {
      throw new Error(`Credit note ${source.invoice_number} cannot be duplicated`)
    }
    const items = await this.itemsOrm.findByInvoice(sourceInvoiceId)
    if (items.length === 0) {
      throw new Error(`Source invoice ${sourceInvoiceId} has no items to duplicate`)
    }
    const mappedItems: CreateInvoiceInput['items'] = items.map(it => ({
      description: it.description,
      quantity: it.quantity,
      unit_price: it.unit_price,
      vat_rate: it.vat_rate,
      item_type: it.item_type,
      sort_order: it.sort_order,
    }))
    return await this.createInvoiceDraft({ customer_id: customerId, items: mappedItems })
  }

  // ==================== Credit Notes ====================

  /** How much of an invoice can still be credited: its total minus all non-archived credit notes against it. */
  public async getCreditableAmount(invoiceId: number): Promise<{ total: number, credited: number, remaining: number }> {
    const invoice = await this.invoicesOrm.findById(invoiceId)
    if (!invoice) throw new Error(`Invoice ${invoiceId} not found`)
    const total = Number(invoice.amount_due)
    const credited = await this.invoicesOrm.sumCreditedAmount(invoiceId)
    const remaining = Math.max(0, Math.round(total * 100) - Math.round(credited * 100)) / 100
    return { total, credited, remaining }
  }

  public async listCreditNotes(invoiceId: number): Promise<ZInvoice[]> {
    return await this.invoicesOrm.findCreditNotesFor(invoiceId)
  }

  /**
   * Creates a credit note (as draft) against an issued invoice. Quantities are stored negative so the credit note
   * has a negative total. Without `items`, all service lines of the original are credited. Only service lines can
   * be credited (subsidy lines never count towards the amount due), and the total can never exceed what is
   * still creditable on the original. The original invoice keeps its status.
   */
  public async createCreditNote(originalInvoiceId: number, input: CreateCreditNoteInput = {}) {
    const original = await this.invoicesOrm.findById(originalInvoiceId)
    if (!original) throw new Error(`Invoice ${originalInvoiceId} not found`)
    if (original.document_type === 'credit_note') throw new Error(`Credit note ${original.invoice_number} cannot be credited`)
    if (this.invoicesOrm.isArchived(original)) throw new Error(`Invoice ${original.invoice_number} is archived and cannot be credited`)
    if (original.status === 'draft') throw new Error(`Invoice ${original.invoice_number} is a draft; only issued invoices can be credited`)

    const originalItems = (await this.itemsOrm.findByInvoice(originalInvoiceId)).filter(it => (it.item_type ?? 'service') === 'service')
    const source: NonNullable<CreateCreditNoteInput['items']> = input.items ?? originalItems.map(it => ({
      description: it.description,
      quantity: Number(it.quantity),
      unit_price: Number(it.unit_price),
      vat_rate: Number(it.vat_rate),
    }))
    if (source.length === 0) throw new Error('A credit note needs at least one line')

    const originalVatRates = new Set(originalItems.map(it => Number(it.vat_rate)))
    for (const it of source) {
      if (!String(it.description ?? '').trim()) throw new Error('Every credit note line needs a description')
      if (!(Number(it.quantity) > 0)) throw new Error('Credit note quantities must be greater than zero')
      if (!(Number(it.unit_price) >= 0)) throw new Error('Credit note unit prices cannot be negative')
      if (input.items && !originalVatRates.has(Number(it.vat_rate))) {
        throw new Error(`VAT rate ${it.vat_rate}% does not occur on invoice ${original.invoice_number}`)
      }
    }

    const negated: CreateInvoiceInput['items'] = source.map((it, idx) => ({
      description: String(it.description).trim(),
      quantity: -Number(it.quantity),
      unit_price: Number(it.unit_price),
      vat_rate: Number(it.vat_rate),
      item_type: 'service',
      sort_order: it.sort_order ?? idx,
    }))
    const creditCents = -Math.round(this.calcTotals(negated).amount_due * 100)
    if (creditCents <= 0) throw new Error('The credit note total must be greater than zero')
    const { remaining } = await this.getCreditableAmount(originalInvoiceId)
    if (creditCents > Math.round(remaining * 100)) {
      throw new Error(`Credit exceeds what can still be credited on invoice ${original.invoice_number} (remaining: ${remaining.toFixed(2)})`)
    }

    const note = input.note?.trim() || null
    const { invoice } = await this.createInvoiceFromItems({
      customer_id: original.customer_id,
      description: input.description?.trim() || `Creditnota bij factuur ${original.invoice_number}`,
      currency: original.currency || 'EUR',
      payment_terms: '',
      hide_product_price: original.hide_product_price ?? true,
      items: negated,
      metadata: note ? { credit_note_reason: note } : null,
    }, { issuePayToken: false, document_type: 'credit_note', credited_invoice_id: original.id! })

    // The credit note prints the same customer details as the invoice it credits.
    const snapshot = await this.freezeCustomerSnapshot(original.id!)
    if (snapshot) await this.invoicesOrm.setCustomerSnapshotIfEmpty(invoice.id!, snapshot)

    await this.invoiceStatusLogOrm.insert({
      invoice_id: original.id!,
      from_status: original.status,
      to_status: original.status,
      actor_type: 'admin',
      note: `Credit note ${invoice.invoice_number} created`,
    })

    return { invoice, original, remaining: Math.round(remaining * 100 - creditCents) / 100 }
  }

  /**
   * Records that the credit note amount has been refunded to the customer outside Mollie (bank transfer, cash, ...).
   * Stores a manual payment with the (negative) credit amount and sets the credit note to `paid`.
   */
  public async settleCreditNote(creditNoteId: number, input: SettleCreditNoteInput): Promise<{ invoice: ZInvoice, payment: ZInvoicePayment }> {
    const invoice = await this.invoicesOrm.findById(creditNoteId)
    if (!invoice) throw new Error(`Invoice ${creditNoteId} not found`)
    if (invoice.document_type !== 'credit_note') throw new Error(`Invoice ${invoice.invoice_number} is not a credit note`)
    if (this.invoicesOrm.isArchived(invoice)) throw new Error(`Credit note ${invoice.invoice_number} is archived`)
    if (invoice.status === 'paid') throw new Error(`Credit note ${invoice.invoice_number} is already settled`)
    if (!input?.method) throw new Error('Refund method is required (cash | bank_transfer | other)')

    const paidAt = input.paid_at ?? formatDatetime(new Date())
    const reference = input.reference ?? null
    const auditNote = input.note ?? `Credit note refunded (${input.method}${reference ? `: ${reference}` : ''})`

    const payment = await this.paymentsOrm.insertManual({
      invoice_id: invoice.id!,
      mollie_payment_id: null,
      status: 'paid',
      method: null,
      manual_method: input.method,
      manual_reference: reference,
      amount: Number(invoice.amount_due),
      currency: invoice.currency || 'EUR',
      paid_at: paidAt,
    }, { actorType: 'admin', note: auditNote })

    await this.invoicesOrm.updateStatus(invoice.id!, 'paid', Number(invoice.amount_due), paidAt, {
      fromStatus: invoice.status,
      actorType: 'admin',
      note: auditNote,
    })

    const updated = await this.invoicesOrm.findById(invoice.id!)
    if (!updated) throw new Error(`Credit note ${creditNoteId} not found after settlement`)
    return { invoice: updated, payment }
  }

  // ==================== Item Templates ====================

  public async createItemTemplate(template: Omit<ZInvoiceItemTemplate, 'id'|'created_at'|'updated_at'>) {
    return await this.templateOrm.create(template)
  }

  public async listItemTemplates() {
    return await this.templateOrm.findAll()
  }

  public async getItemTemplate(id: number) {
    return await this.templateOrm.findById(id)
  }

  public async updateItemTemplate(id: number, template: Partial<Omit<ZInvoiceItemTemplate, 'id'|'created_at'|'updated_at'>>) {
    await this.templateOrm.update(id, template)
    return await this.templateOrm.findById(id)
  }

  public async deleteItemTemplate(id: number) {
    await this.templateOrm.delete(id)
  }

  /** @internal */
  public async createInvoiceWithPayment(input: CreateInvoiceInput) {
    const draft = await this.createInvoiceDraft(input)
    const payment = await this.createMolliePaymentForInvoice(draft.invoice)
    const updated = await this.invoicesOrm.findById(draft.invoice.id!)
    return {
      invoice: updated || draft.invoice,
      checkoutUrl: payment?.getCheckoutUrl() || payment?._links?.checkout?.href || null,
      payment,
      payUrl: draft.pay.payUrl,
    }
  }

  public async createInvoiceFromItems(input: CreateInvoiceInput, overrides?: CreateInvoiceOverrides) {
    const customer = await this.opt.customerService.findById(input.customer_id)
    if (!customer) {
      throw new Error(`Customer ${input.customer_id} not found`)
    }
    if (!customer.mollie_customer_id) {
      throw new Error(`Customer ${customer.id} missing mollie_customer_id`)
    }

    const { items, amount_due } = this.calcTotals(input.items)
    const useIdMode = this.invoiceNumberMode === 'id'
    const invoice_number = useIdMode
      ? `PENDING-${crypto.randomUUID()}`
      : await this.generateInvoiceNumber()
    const status = overrides?.status ?? 'draft'
    const issuedAt = formatDatetime(new Date())
    const paidAt = overrides?.paid_at ?? (status === 'paid' ? issuedAt : null)
    const amount_paid = overrides?.amount_paid ?? (status === 'paid' ? amount_due : 0)

    const invoicePayload: Omit<ZInvoice,'id'|'created_at'|'updated_at'> = {
      invoice_number,
      customer_id: customer.id!,
      subscription_id: overrides?.subscription_id ?? null,
      subscription_period_start: overrides?.subscription_period_start ?? null,
      subscription_period_end: overrides?.subscription_period_end ?? null,
      mollie_customer_id: customer.mollie_customer_id,
      mollie_payment_id: overrides?.mollie_payment_id ?? null,
      pay_token_hash: null,
      pay_token_expires_at: null,
      pay_token_finalized_at: null,
      status,
      amount_due,
      amount_paid,
      currency: input.currency || 'EUR',
      description: input.description,
      payment_terms: input.payment_terms ?? 'Betaling binnen 14 dagen na factuurdatum',
      due_date: input.due_date ?? null,
      hide_product_price: input.hide_product_price ?? true,
      issued_at: issuedAt,
      paid_at: paidAt,
      checkout_url: overrides?.checkout_url ?? null,
      document_type: overrides?.document_type ?? 'invoice',
      credited_invoice_id: overrides?.credited_invoice_id ?? null,
      metadata: input.metadata ?? null,
    }

    const createResult = await this.invoicesOrm.create(invoicePayload)
    let savedInvoice: ZInvoice | undefined

    if (useIdMode) {
      const insertId = (createResult as any).insertId
      if (!insertId) throw new Error('Failed to get insertId for id-based invoice numbering')
      const finalNumber = this.invoiceNumberFormat(insertId)
      await this.invoicesOrm.updateInvoiceNumber(insertId, finalNumber)
      savedInvoice = await this.invoicesOrm.findById(insertId)
    } else {
      savedInvoice = await this.invoicesOrm.findByInvoiceNumber(invoice_number)
    }

    if (!savedInvoice) {
      throw new Error('Failed to persist invoice')
    }

    // Audit log: record initial invoice creation status
    await this.invoiceStatusLogOrm.insert({
      invoice_id: savedInvoice.id!,
      from_status: null,
      to_status: status,
      actor_type: 'system',
      mollie_payment_id: overrides?.mollie_payment_id ?? null,
      note: 'Invoice created',
    })

    const itemsWithInvoice = items.map(it => ({ ...it, invoice_id: savedInvoice.id! }))
    await this.itemsOrm.bulkInsert(itemsWithInvoice)

    const pay = overrides?.issuePayToken === false ? null : await this.ensurePayLink(savedInvoice.id!)
    return { invoice: savedInvoice, pay }
  }

  public async createInvoiceDraft(input: CreateInvoiceInput) {
    const result = await this.createInvoiceFromItems(input, { issuePayToken: true })
    if (!result.pay) {
      throw new Error('Failed to issue pay token')
    }
    return { invoice: result.invoice, pay: result.pay }
  }

  public async syncPayment(paymentId: string) {
    const payment = await this.opt.mollieService.getPayment(paymentId)
    const metadata = (payment.metadata as any) ?? {}
    const localPayment = await this.paymentsOrm.findByPaymentId(paymentId)
    let invoice = localPayment ? await this.invoicesOrm.findById(localPayment.invoice_id) : undefined
    const metadataInvoiceId = metadata?.invoice_id ? Number(metadata.invoice_id) : undefined
    if (!invoice && metadataInvoiceId) {
      invoice = await this.invoicesOrm.findById(metadataInvoiceId)
    }
    if (!invoice && metadata?.invoice_number) {
      invoice = await this.invoicesOrm.findByInvoiceNumber(metadata.invoice_number)
    }

    const subscriptionIdFromPayment = (payment.subscriptionId as any) ?? null
    const metadataSubscriptionId = metadata?.subscription_id ? Number(metadata.subscription_id) : undefined
    let subscription: ZSubscription | undefined
    if (subscriptionIdFromPayment) {
      subscription = await this.subscriptionsOrm.findByMollieSubscriptionId(subscriptionIdFromPayment)
    }
    if (!subscription && metadataSubscriptionId) {
      subscription = await this.subscriptionsOrm.findById(metadataSubscriptionId)
    }
    if (!subscription && invoice?.subscription_id) {
      subscription = await this.subscriptionsOrm.findById(invoice.subscription_id)
    }

    const hadInvoice = !!invoice
    const mappedStatus = this.opt.mollieService.mapPaymentStatus(payment.status as any)
    const paidAmount = mappedStatus === 'paid' ? Number(payment.amount.value) : undefined
    const paidAt = (mappedStatus === 'paid' && payment.paidAt) ? toDatetime(payment.paidAt) : null

    if (!invoice && subscription) {
      const subscriptionItems = await this.subscriptionItemsOrm.findBySubscription(subscription.id!)
      if (subscriptionItems.length === 0) {
        throw new Error(`Subscription ${subscription.id} has no items`)
      }
      const periodBase = payment.paidAt
        ? new Date(payment.paidAt)
        : (payment.createdAt ? new Date(payment.createdAt) : new Date())
      const interval = parseSubscriptionInterval(subscription.interval)
      const periodEnd = addSubscriptionInterval(periodBase, interval)

      const created = await this.createInvoiceFromItems({
        customer_id: subscription.customer_id,
        description: subscription.description ?? `Subscription ${subscription.id}`,
        currency: subscription.currency || 'EUR',
        items: subscriptionItems.map(it => ({
          description: it.description,
          quantity: it.quantity,
          unit_price: it.unit_price,
          vat_rate: it.vat_rate,
          sort_order: it.sort_order,
        })),
        metadata: subscription.metadata ?? null,
      }, {
        status: mappedStatus as ZInvoiceStatus,
        paid_at: paidAt,
        amount_paid: mappedStatus === 'paid' ? Number(payment.amount.value) : 0,
        subscription_id: subscription.id!,
        subscription_period_start: formatDatetime(periodBase),
        subscription_period_end: formatDatetime(periodEnd),
        issuePayToken: false,
        mollie_payment_id: payment.id,
        checkout_url: payment?._links?.checkout?.href ?? null,
      })
      invoice = created.invoice
    }

    if (!invoice) {
      throw new Error(`Invoice for payment ${paymentId} not found`)
    }

    await this.paymentsOrm.upsert({
      invoice_id: invoice.id!,
      mollie_payment_id: payment.id,
      status: payment.status as any,
      sequence_type: (payment.sequenceType as any) ?? null,
      mollie_subscription_id: (payment.subscriptionId as any) ?? null,
      method: payment.method ?? null,
      amount: Number(payment.amount.value),
      currency: payment.amount.currency,
      checkout_url: payment?._links?.checkout?.href ?? null,
      paid_at: toDatetime(payment.paidAt ?? null),
      expires_at: toDatetime(payment.expiresAt as any),
      mandate_id: (payment.mandateId as any) ?? null,
    }, { actorType: 'webhook', note: 'Synced from Mollie webhook' })

    await this.invoicesOrm.updatePaymentRef(invoice.id!, {
      mollie_payment_id: payment.id,
      checkout_url: payment?._links?.checkout?.href ?? null,
    })

    const previousStatus = invoice.status
    await this.invoicesOrm.updateStatus(invoice.id!, mappedStatus as ZInvoiceStatus, paidAmount, paidAt, {
      fromStatus: previousStatus,
      actorType: 'webhook',
      molliePaymentId: payment.id,
      note: `Synced from Mollie webhook (mollie status: ${payment.status})`,
    })
    if (mappedStatus === 'paid') {
      await this.invoicesOrm.finalizePayToken(invoice.id!)
    }

    if (subscription && !invoice.subscription_period_start) {
      const periodBase = payment.paidAt
        ? new Date(payment.paidAt)
        : (payment.createdAt ? new Date(payment.createdAt) : new Date())
      const interval = parseSubscriptionInterval(subscription.interval)
      const periodEnd = addSubscriptionInterval(periodBase, interval)
      await this.invoicesOrm.updateSubscriptionPeriod(invoice.id!, {
        subscription_period_start: formatDatetime(periodBase),
        subscription_period_end: formatDatetime(periodEnd),
      })
    }

    if (mappedStatus === 'paid' && (!hadInvoice || previousStatus !== 'paid')) {
      await this.sendInvoiceEmail(invoice.id!, undefined, { mode: 'receipt', ccOwner: true })
    }

    if (subscription && mappedStatus === 'paid' && payment.sequenceType === 'first' && !subscription.mollie_subscription_id) {
      if (!subscription.mollie_customer_id) {
        throw new Error(`Subscription ${subscription.id} missing mollie_customer_id`)
      }
      const paidDate = payment.paidAt ? new Date(payment.paidAt) : new Date()
      const interval = parseSubscriptionInterval(subscription.interval)
      const startDate = formatDateOnly(addSubscriptionInterval(paidDate, interval))

      const subscriptionItems = await this.subscriptionItemsOrm.findBySubscription(subscription.id!)

      const remote = await this.opt.mollieService.createSubscription({
        customerId: subscription.mollie_customer_id!,
        amount: {
          currency: subscription.currency || 'EUR',
          value: Number(subscription.amount).toFixed(2),
        },
        interval: subscription.interval,
        description: subscription.description ?? `Subscription ${subscription.id}`,
        startDate,
        webhookUrl: this.getWebhookUrl(),
        metadata: {
          subscription_id: subscription.id,
          items: subscriptionItems.map(it => ({
            d: it.description,
            q: it.quantity,
            u: it.unit_price,
            v: it.vat_rate,
          })),
        },
        mandateId: (payment.mandateId as any) ?? undefined,
      })

      await this.subscriptionsOrm.update(subscription.id!, {
        mollie_subscription_id: remote.id,
        status: remote.status as any,
        mandate_id: (remote.mandateId as any) ?? (payment.mandateId as any) ?? null,
        next_payment_date: remote.nextPaymentDate ? toDatetimeFromDateOnly(remote.nextPaymentDate) : null,
        canceled_at: remote.canceledAt ? toDatetime(remote.canceledAt) : null,
      })
    }

    if (subscription && payment.sequenceType === 'recurring' && subscription.mollie_subscription_id && subscription.mollie_customer_id) {
      const remote = await this.opt.mollieService.getSubscription(subscription.mollie_customer_id, subscription.mollie_subscription_id)
      await this.subscriptionsOrm.update(subscription.id!, {
        status: remote.status as any,
        mandate_id: (remote.mandateId as any) ?? subscription.mandate_id ?? null,
        next_payment_date: remote.nextPaymentDate ? toDatetimeFromDateOnly(remote.nextPaymentDate) : null,
        canceled_at: remote.canceledAt ? toDatetime(remote.canceledAt) : null,
      })
    }

    return { invoiceId: invoice.id!, status: mappedStatus }
  }

  public async generateInvoicePdfBuffer(invoiceId: number): Promise<Buffer> {
    const { invoice, items, customer, creditedInvoice } = await this.getInvoiceBundle(invoiceId)
    const renderer = this.opt.pdfRenderer ?? new InvoicePdfRenderer({
      siteConfig: this.opt.siteConfig,
      paymentDetailsInHeader: this.opt.paymentDetailsInHeader,
    })
    return await renderer.render({ invoice, items, customer, creditedInvoice })
  }

  public async sendInvoiceEmail(invoiceId: number, recipient?: string, opt?: { mode?: 'invoice'|'receipt', ccOwner?: boolean }) {
    // Sending makes the invoice final: freeze the customer details before the PDF is rendered.
    await this.freezeCustomerSnapshot(invoiceId)
    const { invoice, liveCustomer, creditedInvoice } = await this.getInvoiceBundle(invoiceId)
    const customer = liveCustomer
    const isCreditNote = invoice.document_type === 'credit_note'
    const mode = opt?.mode ?? 'invoice'
    if (isCreditNote && mode === 'receipt') {
      throw new Error(`Credit note ${invoice.invoice_number} has no payment receipt`)
    }
    const isReceipt = mode === 'receipt'
    const pay = (isReceipt || isCreditNote) ? null : await this.ensurePayLink(invoiceId)
    const pdfBuffer = await this.generateInvoicePdfBuffer(invoiceId)
    const to = recipient ?? customer.email

    const cfg = this.opt.siteConfig

    const documentLabel = isCreditNote ? 'Creditnota' : 'Factuur'
    const subject = isReceipt
      ? `Betalingsbevestiging ${invoice.invoice_number}`
      : `${documentLabel} ${invoice.invoice_number}`
    const title = isReceipt
      ? `Betaling ontvangen ${invoice.invoice_number}`
      : `${documentLabel} ${invoice.invoice_number}`
    const creditAmount = new Intl.NumberFormat('nl-NL', { style: 'currency', currency: invoice.currency || 'EUR' }).format(Math.abs(Number(invoice.amount_due)))
    const creditedRef = creditedInvoice ? ` bij factuur ${creditedInvoice.invoice_number}` : ''
    const content = isCreditNote
      ? `<br>Beste ${customer.name},<br><br>In de bijlage vindt u creditnota ${invoice.invoice_number}${creditedRef}. Het bedrag van ${creditAmount} wordt aan u terugbetaald.<br><br>Dank u wel, ${cfg.company.companyShort}<br>`
      : isReceipt
      ? `<br>Beste ${customer.name},<br><br>We hebben uw betaling ontvangen. De factuur vindt u in de bijlage.<br><br>Dank u wel, ${cfg.company.companyShort}<br>`
      : `<br>Beste ${customer.name},<br><br>U vindt uw factuur in de bijlage.<br><br><a href="${pay?.payUrl}" style="display:inline-block;padding:10px 16px;background:#0d6efd;color:#fff;text-decoration:none;border-radius:6px;">Betaal nu</a><br><br>Dank u wel, ${cfg.company.companyShort}<br>`

    const cc = (isReceipt) ? undefined : (opt?.ccOwner ? cfg.contact.contactQuote : undefined)

    await this.mailService.sendAdvanced({
      from: `${cfg.company.company} <${cfg.contact.contact}>`,
      recipient: to,
      replyTo: cfg.contact.contactQuote ?? cfg.contact.contact,
      cc,
      subject,
      template: 'template.html',
      meta: { category: isCreditNote ? 'credit_note' : isReceipt ? 'receipt' : 'invoice', contextType: 'invoice', contextId: invoiceId },
      inject: {
        title,
        content,
        logoSrc: `${cfg.baseUrl}/img/logo-small.png`,
        baseUrl: cfg.baseUrl,
      },
      attachments: [
        {
          filename: `${isCreditNote ? 'creditnota' : 'factuur'}-${invoice.invoice_number}.pdf`,
          content: pdfBuffer,
          contentType: 'application/pdf'
        }
      ]
    })

    await this.invoicesOrm.incrementTimesSent(invoiceId)

    if (!isReceipt) {
      await this.invoicesOrm.updateStatusConditional(invoiceId, 'pending', 'draft', {
        actorType: 'system',
        note: isCreditNote ? 'Status set to pending after credit note email sent' : 'Status set to pending after invoice email sent',
      })
    }

    return {
      invoice_number: invoice.invoice_number,
      recipient: to,
      payUrl: pay?.payUrl ?? null,
      payTokenExpiresAt: pay?.expiresAt ?? null,
    }
  }
}
