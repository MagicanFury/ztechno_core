import { ZUserService } from '../src/core/user_service'

type Row = { user_id: number; email: string; session: string; role: string | null; admin: 0 | 1 }

function createService(row?: Row, tableConfig?: any) {
  const writes: { sql: string; params: any[] }[] = []
  const sqlService: any = {
    database: 'testdb',
    fetch: jest.fn(async () => (row ? [row] : [])),
    query: jest.fn(async (sql: string, params: any[]) => { writes.push({ sql, params }); return { affectedRows: 1, insertId: 0 } }),
  }
  return { service: new ZUserService({ sqlService, tableConfig }), writes, sqlService }
}

const user: Row = { user_id: 7, email: 'a@b.nl', session: 'old-session', role: null, admin: 0 }

describe('ZUserService.update', () => {
  it('updates role and admin without touching the password', async () => {
    const { service, writes } = createService(user)
    const res = await service.update(7, { role: 'installer', admin: 0 })
    expect(res.session).toBeUndefined()
    expect(writes).toHaveLength(1)
    expect(writes[0].sql).toContain('`role`=?, `admin`=?')
    expect(writes[0].sql).not.toContain('pass')
    expect(writes[0].params).toEqual(['installer', 0, 7])
  })

  it('rejects an email change without a new password', async () => {
    const { service, writes } = createService(user)
    await expect(service.update(7, { email: 'new@b.nl' })).rejects.toThrow('new password is required')
    expect(writes).toHaveLength(0)
  })

  it('rehashes the password with the new email and rotates the session', async () => {
    const { service, writes } = createService(user)
    const res = await service.update(7, { email: 'new@b.nl' }, { pass: 'secret123' })
    expect(res.session).toBeTruthy()
    expect(res.session).not.toBe('old-session')
    expect(writes[0].sql).toContain('`email`=?, `pass`=?, `session`=?')
    expect(writes[0].params[0]).toBe('new@b.nl')
    expect(writes[0].params[2]).toBe(res.session)

    const other = createService(user)
    await other.service.setPassword(7, 'secret123')
    const same = createService({ ...user, email: 'new@b.nl' })
    await same.service.setPassword(7, 'secret123')
    // The stored hash depends on the email, so the update hash must match a password set for the new email.
    expect(writes[0].params[1]).toBe(same.writes[0].params[0])
    expect(writes[0].params[1]).not.toBe(other.writes[0].params[0])
  })

  it('rejects fields that cannot be updated', async () => {
    const { service, writes } = createService(user)
    await expect(service.update(7, { session: 'x' } as any)).rejects.toThrow('Cannot update user field(s): session')
    await expect(service.update(7, { pass: 'x' } as any)).rejects.toThrow('Cannot update user field(s): pass')
    expect(writes).toHaveLength(0)
  })

  it('allows configured custom columns', async () => {
    const { service, writes } = createService(user, { customColumns: { nickname: 'varchar(32) NULL' } })
    await service.update(7, { nickname: 'Piet' })
    expect(writes[0].params).toEqual(['Piet', 7])
  })

  it('throws for an unknown user', async () => {
    const { service } = createService()
    await expect(service.update(1, { role: 'x' })).rejects.toThrow('User 1 not found')
  })
})

describe('ZUserService.setPassword / rotateSession / delete', () => {
  it('setPassword stores a hash and a new session', async () => {
    const { service, writes } = createService(user)
    const { session } = await service.setPassword(7, 'secret123')
    expect(session).not.toBe('old-session')
    expect(writes[0].params[0]).not.toBe('secret123')
    expect(writes[0].params[1]).toBe(session)
    expect(writes[0].params[2]).toBe(7)
  })

  it('setPassword rejects an empty password', async () => {
    const { service, writes } = createService(user)
    await expect(service.setPassword(7, '')).rejects.toThrow('Password is required')
    expect(writes).toHaveLength(0)
  })

  it('rotateSession generates a different session each time', async () => {
    const { service, writes } = createService(user)
    const first = await service.rotateSession(7)
    const second = await service.rotateSession(7)
    expect(first.session).not.toBe('old-session')
    expect(first.session).not.toBe(second.session)
    expect(writes[0].params).toEqual([first.session, 7])
  })

  it('delete reports whether a row was removed', async () => {
    const { service, writes, sqlService } = createService(user)
    expect(await service.delete(7)).toBe(true)
    expect(writes[0].params).toEqual([7])
    sqlService.query.mockResolvedValueOnce({ affectedRows: 0, insertId: 0 })
    expect(await service.delete(8)).toBe(false)
  })
})
