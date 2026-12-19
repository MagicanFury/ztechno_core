import { ZMailBlacklistOrm } from '../src/core/orm/mail_blacklist_orm'

function createOrm(row?: { email: string; hash: string; is_blacklisted: number }) {
  const writes: any[] = []
  const sqlService: any = {
    exec: jest.fn(async () => (row ? [row] : [])),
    query: jest.fn(async (_q: string, params: any) => { writes.push(params); return { affectedRows: 1 } }),
  }
  return { orm: new ZMailBlacklistOrm({ sqlService }), writes }
}

describe('ZMailBlacklistOrm.genEmailUnsubscribeHash', () => {
  it('creates a hash for an unknown address', async () => {
    const { orm, writes } = createOrm()
    const hash = await orm.genEmailUnsubscribeHash({ email: 'a@b.nl' })
    expect(ZMailBlacklistOrm.isValidHash(hash)).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ email: 'a@b.nl', hash, is_blacklisted: 0 })
  })

  it('keeps a valid stored hash', async () => {
    const first = createOrm()
    const stored = await first.orm.genEmailUnsubscribeHash({ email: 'a@b.nl' })
    const { orm, writes } = createOrm({ email: 'a@b.nl', hash: stored, is_blacklisted: 0 })
    expect(await orm.genEmailUnsubscribeHash({ email: 'a@b.nl' })).toBe(stored)
    expect(writes).toHaveLength(0)
  })

  it('regenerates an invalid stored hash and keeps the blacklist state', async () => {
    const { orm, writes } = createOrm({ email: 'a@b.nl', hash: '$1', is_blacklisted: 1 })
    const hash = await orm.genEmailUnsubscribeHash({ email: 'a@b.nl' })
    expect(ZMailBlacklistOrm.isValidHash(hash)).toBe(true)
    expect(writes[0]).toMatchObject({ email: 'a@b.nl', hash, is_blacklisted: 1 })
  })
})
