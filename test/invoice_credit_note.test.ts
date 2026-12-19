import { InvoiceService } from '../src/mollie/services/invoice_service'
import { ZCustomer, ZInvoice, ZInvoiceItem } from '../src/mollie/types/mollie_types'

const siteConfig: any = { company: { company: 'Test BV', companyShort: 'Test' }, contact: { contact: 'info@example.nl' }, baseUrl: 'https://example.nl' }

const item = (over: Partial<ZInvoiceItem>): ZInvoiceItem => ({
  invoice_id: 1, item_type: 'service', description: 'Schilderwerk', quantity: 1, unit_price: 100, vat_rate: 21, total_ex_vat: 100, total_inc_vat: 121, sort_order: 0, ...over,
})

function setup(opt: { original?: Partial<ZInvoice>, items?: ZInvoiceItem[], credited?: number } = {}) {
  const original = {
    id: 1, invoice_number: 'INV-2025-000009', customer_id: 7, status: 'pending', document_type: 'invoice', amount_due: 242, amount_paid: 0,
    currency: 'EUR', times_sent: 1, hide_product_price: false, customer_snapshot: JSON.stringify({ name: 'Jan Jansen', address_line1: 'Oude straat 1' }), ...opt.original,
  } as ZInvoice
  const originalItems = opt.items ?? [
    item({ id: 1, description: 'Buitenwerk', unit_price: 100, total_ex_vat: 100, total_inc_vat: 121 }),
    item({ id: 2, description: 'Binnenwerk', unit_price: 100, total_ex_vat: 100, total_inc_vat: 121 }),
    item({ id: 3, item_type: 'subsidy', description: 'Subsidie', unit_price: -50, total_ex_vat: -50, total_inc_vat: -50, vat_rate: 0 }),
  ]
  const customer = { id: 7, email: 'klant@example.nl', name: 'Jan Jansen', mollie_customer_id: 'cst_1' } as ZCustomer

  const service = new InvoiceService({
    sqlService: {} as any, mollieService: {} as any, customerService: { findById: async () => customer } as any,
    mailService: { sendAdvanced: jest.fn(async () => undefined) } as any, siteConfig, payTokenSecret: 'synthetic-test-secret',
  }) as any

  const rows = new Map<number, ZInvoice>([[1, original]])
  let nextId = 2
  const invoicesOrm = service.invoicesOrm
  jest.spyOn(invoicesOrm, 'findById').mockImplementation(async (id: any) => rows.get(id) ? { ...rows.get(id)! } : undefined)
  jest.spyOn(invoicesOrm, 'sumCreditedAmount').mockResolvedValue(opt.credited ?? 0)
  jest.spyOn(invoicesOrm, 'findLastByYear').mockResolvedValue(undefined)
  jest.spyOn(invoicesOrm, 'create').mockImplementation(async (inv: any) => {
    rows.set(nextId, { ...inv, id: nextId, created_at: '2026-12-19 10:00:00' })
    nextId++
    return {}
  })
  jest.spyOn(invoicesOrm, 'findByInvoiceNumber').mockImplementation(async (n: any) => [...rows.values()].find(r => r.invoice_number === n))
  const setSnapshot = jest.spyOn(invoicesOrm, 'setCustomerSnapshotIfEmpty').mockResolvedValue(true)
  const updateStatus = jest.spyOn(invoicesOrm, 'updateStatus').mockResolvedValue(undefined)
  const incrementTimesSent = jest.spyOn(invoicesOrm, 'incrementTimesSent').mockResolvedValue(undefined)
  const updateStatusConditional = jest.spyOn(invoicesOrm, 'updateStatusConditional').mockResolvedValue(true)
  jest.spyOn(service.invoiceStatusLogOrm, 'insert').mockResolvedValue(undefined)
  jest.spyOn(service.itemsOrm, 'findByInvoice').mockImplementation(async (id: any) => id === 1 ? originalItems : [])
  const bulkInsert = jest.spyOn(service.itemsOrm, 'bulkInsert').mockResolvedValue(undefined)
  const insertManual = jest.spyOn(service.paymentsOrm, 'insertManual').mockResolvedValue({ id: 5 } as any)

  return { service, rows, bulkInsert, setSnapshot, updateStatus, insertManual, incrementTimesSent, updateStatusConditional }
}

describe('credit notes', () => {
  it('credits all service lines by default as a negative draft linked to the original', async () => {
    const { service, rows, bulkInsert, setSnapshot } = setup({ items: [
      item({ id: 1, description: 'Buitenwerk' }),
      item({ id: 2, description: 'Binnenwerk' }),
      item({ id: 3, item_type: 'subsidy', description: 'Subsidie', unit_price: -50, total_ex_vat: -50, total_inc_vat: -50, vat_rate: 0 }),
    ] })
    const res = await service.createCreditNote(1)
    const created = rows.get(2)!
    expect(created).toMatchObject({ document_type: 'credit_note', credited_invoice_id: 1, status: 'draft', amount_due: -242, payment_terms: '', customer_id: 7 })
    expect(created.invoice_number).toMatch(/^INV-\d{4}-000001$/)
    expect(res.remaining).toBe(0)
    const stored = bulkInsert.mock.calls[0][0] as ZInvoiceItem[]
    expect(stored).toHaveLength(2)
    expect(stored.every(it => it.quantity === -1 && it.item_type === 'service' && it.total_inc_vat === -121)).toBe(true)
    expect(setSnapshot).toHaveBeenCalledWith(2, { name: 'Jan Jansen', address_line1: 'Oude straat 1' })
  })

  it('supports a partial credit and reports what remains', async () => {
    const { service, rows } = setup()
    const res = await service.createCreditNote(1, { items: [{ description: 'Buitenwerk (deels)', quantity: 1, unit_price: 50, vat_rate: 21 }], note: 'Korting afgesproken' })
    expect(rows.get(2)!.amount_due).toBe(-60.5)
    expect(rows.get(2)!.metadata).toEqual({ credit_note_reason: 'Korting afgesproken' })
    expect(res.remaining).toBe(181.5)
  })

  it('refuses to credit more than what is left', async () => {
    const { service } = setup({ credited: 200 })
    await expect(service.createCreditNote(1, { items: [{ description: 'Te veel', quantity: 1, unit_price: 50, vat_rate: 21 }] })).rejects.toThrow(/exceeds/)
  })

  it('refuses a full credit when part was already credited', async () => {
    const { service } = setup({ credited: 121 })
    await expect(service.createCreditNote(1)).rejects.toThrow(/exceeds/)
  })

  it('refuses drafts, archived invoices and credit notes', async () => {
    await expect(setup({ original: { status: 'draft' } }).service.createCreditNote(1)).rejects.toThrow(/draft/)
    await expect(setup({ original: { archived_at: '2026-12-01 10:00:00' } }).service.createCreditNote(1)).rejects.toThrow(/archived/)
    await expect(setup({ original: { document_type: 'credit_note' } }).service.createCreditNote(1)).rejects.toThrow(/cannot be credited/)
  })

  it('rejects invalid lines and unknown VAT rates', async () => {
    const { service } = setup()
    await expect(service.createCreditNote(1, { items: [{ description: 'X', quantity: 0, unit_price: 10, vat_rate: 21 }] })).rejects.toThrow(/greater than zero/)
    await expect(service.createCreditNote(1, { items: [{ description: 'X', quantity: 1, unit_price: -10, vat_rate: 21 }] })).rejects.toThrow(/negative/)
    await expect(service.createCreditNote(1, { items: [{ description: 'X', quantity: 1, unit_price: 10, vat_rate: 9 }] })).rejects.toThrow(/VAT rate/)
    await expect(service.createCreditNote(1, { items: [{ description: ' ', quantity: 1, unit_price: 10, vat_rate: 21 }] })).rejects.toThrow(/description/)
  })

  it('never issues a pay link, payment or manual paid status for a credit note', async () => {
    const { service } = setup({ original: { document_type: 'credit_note', status: 'pending', amount_due: -121 } })
    await expect(service.ensurePayLink(1)).rejects.toThrow(/no pay link/)
    await expect(service.createMolliePaymentForInvoice({ id: 1, document_type: 'credit_note', invoice_number: 'X' })).rejects.toThrow(/cannot be paid/)
    await expect(service.markInvoicePaidManually(1, { method: 'cash' })).rejects.toThrow(/settle/)
    await expect(service.unmarkInvoicePaid(1)).rejects.toThrow(/cannot be unmarked/)
    await expect(service.updateInvoice(1, { description: 'x' })).rejects.toThrow(/cannot be edited/)
    await expect(service.duplicateInvoice(1, 7)).rejects.toThrow(/cannot be duplicated/)
  })

  it('settles a credit note with a negative manual payment', async () => {
    const { service, insertManual, updateStatus } = setup({ original: { document_type: 'credit_note', status: 'pending', amount_due: -121 } })
    await service.settleCreditNote(1, { method: 'bank_transfer', reference: 'Terugstorting' })
    expect(insertManual.mock.calls[0][0]).toMatchObject({ invoice_id: 1, status: 'paid', manual_method: 'bank_transfer', amount: -121 })
    expect(updateStatus).toHaveBeenCalledWith(1, 'paid', -121, expect.any(String), expect.objectContaining({ fromStatus: 'pending' }))
  })

  it('refuses to settle invoices, archived or already settled credit notes', async () => {
    await expect(setup().service.settleCreditNote(1, { method: 'cash' })).rejects.toThrow(/not a credit note/)
    await expect(setup({ original: { document_type: 'credit_note', status: 'paid', amount_due: -1 } }).service.settleCreditNote(1, { method: 'cash' })).rejects.toThrow(/already settled/)
    await expect(setup({ original: { document_type: 'credit_note', archived_at: '2026-12-01 10:00:00', amount_due: -1 } }).service.settleCreditNote(1, { method: 'cash' })).rejects.toThrow(/archived/)
  })

  it('emails a credit note without a pay button and moves it to pending', async () => {
    const { service, rows, incrementTimesSent, updateStatusConditional } = setup()
    await service.createCreditNote(1)
    jest.spyOn(service, 'generateInvoicePdfBuffer').mockResolvedValue(Buffer.from('pdf'))
    const res = await service.sendInvoiceEmail(2)
    const sent = (service.mailService.sendAdvanced as jest.Mock).mock.calls[0][0]
    expect(rows.get(2)!.document_type).toBe('credit_note')
    expect(sent.subject).toBe('Creditnota ' + rows.get(2)!.invoice_number)
    expect(sent.inject.content).not.toContain('Betaal nu')
    expect(sent.inject.content).toContain('INV-2025-000009')
    expect(sent.meta.category).toBe('credit_note')
    expect(sent.attachments[0].filename).toBe(`creditnota-${rows.get(2)!.invoice_number}.pdf`)
    expect(res.payUrl).toBeNull()
    expect(incrementTimesSent).toHaveBeenCalledWith(2)
    expect(updateStatusConditional).toHaveBeenCalledWith(2, 'pending', 'draft', expect.anything())
  })
})
