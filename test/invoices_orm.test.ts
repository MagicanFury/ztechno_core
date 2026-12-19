import { InvoicesOrm } from '../src/mollie/orm/invoices_orm'

describe('InvoicesOrm.create', () => {
  const base: any = { invoice_number: 'INV-1', customer_id: 1, status: 'draft', amount_due: 10, amount_paid: 0, description: 'x' }

  async function paramsFor(metadata: any) {
    const query = jest.fn(async () => ({}))
    const orm = new InvoicesOrm({ sqlService: { query } as any })
    await orm.create({ ...base, metadata })
    return (query.mock.calls[0] as any[])[1]
  }

  it('stores object metadata as a JSON string', async () => {
    const params = await paramsFor({ credit_note_reason: 'Foutje gemaakt' })
    expect(params.metadata).toBe('{"credit_note_reason":"Foutje gemaakt"}')
  })

  it('keeps missing metadata null and strings untouched', async () => {
    expect((await paramsFor(undefined)).metadata).toBeNull()
    expect((await paramsFor('{"a":1}')).metadata).toBe('{"a":1}')
  })
})
