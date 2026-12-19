import { InvoiceService } from '../src/mollie/services/invoice_service'
import { ZCustomer, ZInvoice } from '../src/mollie/types/mollie_types'

const siteConfig: any = { company: {}, contact: {} }

function setup(invoice: Partial<ZInvoice>, customer: Partial<ZCustomer> = {}) {
  const state = {
    invoice: { id: 1, invoice_number: 'INV-1', customer_id: 7, status: 'draft', amount_due: 10, amount_paid: 0, currency: 'EUR', times_sent: 0, ...invoice } as ZInvoice,
    customer: { id: 7, email: 'klant@example.nl', name: 'Jan Jansen', company: null, address_line1: 'Oude straat 1', postal_code: '1111 AA', city: 'Oudstad', ...customer } as ZCustomer,
  }
  const service = new InvoiceService({
    sqlService: {} as any, mollieService: {} as any, customerService: { findById: async () => state.customer } as any,
    mailService: {} as any, siteConfig, payTokenSecret: 'synthetic-test-secret',
  })
  const orm = (service as any).invoicesOrm
  jest.spyOn(orm, 'findById').mockImplementation(async () => ({ ...state.invoice }))
  const store = jest.spyOn(orm, 'setCustomerSnapshotIfEmpty').mockImplementation(async (_id: any, snapshot: any) => {
    if (state.invoice.customer_snapshot) return false
    state.invoice.customer_snapshot = JSON.stringify(snapshot)
    return true
  })
  jest.spyOn((service as any).itemsOrm, 'findByInvoice').mockResolvedValue([])
  return { service: service as any, state, store }
}

describe('invoice customer snapshot', () => {
  it('lets a draft follow the live customer without freezing', async () => {
    const { service, state, store } = setup({})
    state.customer.address_line1 = 'Nieuwe straat 2'
    const bundle = await service.getInvoiceBundle(1)
    expect(bundle.customer.address_line1).toBe('Nieuwe straat 2')
    expect(store).not.toHaveBeenCalled()
  })

  it('freezes a draft explicitly and keeps the printed details after the customer changes', async () => {
    const { service, state } = setup({})
    await service.freezeCustomerSnapshot(1)
    state.customer.address_line1 = 'Nieuwe straat 2'
    state.customer.city = 'Nieuwstad'
    state.customer.name = 'Jan Nieuw'
    const bundle = await service.getInvoiceBundle(1)
    expect(bundle.customer).toMatchObject({ name: 'Jan Jansen', address_line1: 'Oude straat 1', city: 'Oudstad' })
    expect(bundle.liveCustomer.address_line1).toBe('Nieuwe straat 2')
  })

  it('keeps contact details and ids live', async () => {
    const { service, state } = setup({})
    await service.freezeCustomerSnapshot(1)
    state.customer.email = 'nieuw@example.nl'
    const bundle = await service.getInvoiceBundle(1)
    expect(bundle.customer.email).toBe('nieuw@example.nl')
    expect(bundle.customer.id).toBe(7)
  })

  it('freezes an invoice that already left draft when it has no snapshot yet', async () => {
    const { service, state, store } = setup({ status: 'paid' })
    expect((await service.getInvoiceBundle(1)).customer.address_line1).toBe('Oude straat 1')
    state.customer.address_line1 = 'Nieuwe straat 2'
    expect((await service.getInvoiceBundle(1)).customer.address_line1).toBe('Oude straat 1')
    expect(store).toHaveBeenCalledTimes(1)
  })

  it('never overwrites an existing snapshot', async () => {
    const { service, state } = setup({ status: 'pending', customer_snapshot: { name: 'Vorige Naam', address_line1: 'Vorige straat 9' } as any })
    await service.freezeCustomerSnapshot(1)
    const bundle = await service.getInvoiceBundle(1)
    expect(bundle.customer).toMatchObject({ name: 'Vorige Naam', address_line1: 'Vorige straat 9' })
    expect(state.invoice.customer_snapshot).toEqual({ name: 'Vorige Naam', address_line1: 'Vorige straat 9' })
  })
})
