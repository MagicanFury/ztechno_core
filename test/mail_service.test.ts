import nodemailer from 'nodemailer'
import { ZMailService } from '../src'

jest.mock('nodemailer')

const sendMail = jest.fn()
const exec = jest.fn()
const query = jest.fn()

function createMailer() {
  return new ZMailService({
    mailSender: 'info@example.test',
    auth: { user: 'sender@example.test', pass: 'synthetic-password' },
    sqlService: { exec, query } as any,
  })
}

beforeEach(() => {
  jest.resetAllMocks()
  exec.mockResolvedValue([])
  query.mockResolvedValue({ insertId: 1, affectedRows: 1 })
  sendMail.mockImplementation((_details: any, cb: (err: any, data: any) => void) => cb(null, { accepted: ['recipient@example.test'] }))
  ;(nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail })
})

test('sends a plain text mail with the configured sender', async () => {
  const res = await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect(res).toEqual({ accepted: ['recipient@example.test'] })
  expect(sendMail).toHaveBeenCalledTimes(1)
  expect(sendMail.mock.calls[0][0]).toMatchObject({
    from: 'info@example.test', to: 'recipient@example.test', subject: 'Unit Test', text: 'Hello!',
  })
})

test('passes replyTo through to the transport', async () => {
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', replyTo: 'reply@example.test' })
  expect(sendMail.mock.calls[0][0].replyTo).toBe('reply@example.test')
})

function createMailerWithEnvelope(resolveEnvelope: (mail: any) => any) {
  return new ZMailService({
    mailSender: 'info@example.test',
    auth: { user: 'sender@example.test', pass: 'synthetic-password' },
    sqlService: { exec, query } as any,
    resolveEnvelope,
  })
}

test('resolveEnvelope overrides from, removes replyTo and replaces cc', async () => {
  const mailer = createMailerWithEnvelope(() => ({ from: 'Co <factuur@example.test>', replyTo: null, cc: 'factuur@example.test' }))
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', from: 'old@example.test', replyTo: 'reply@example.test', cc: 'offerte@example.test' })
  expect(sendMail.mock.calls[0][0]).toMatchObject({ from: 'Co <factuur@example.test>', cc: 'factuur@example.test' })
  expect(sendMail.mock.calls[0][0].replyTo).toBeUndefined()
})

test('resolveEnvelope keeps the values of the caller for missing keys', async () => {
  const mailer = createMailerWithEnvelope(() => ({ from: 'new@example.test' }))
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', replyTo: 'reply@example.test', cc: 'cc@example.test' })
  expect(sendMail.mock.calls[0][0]).toMatchObject({ from: 'new@example.test', replyTo: 'reply@example.test', cc: 'cc@example.test' })
})

test('resolveEnvelope can adapt a mail by its category and logs the resolved sender', async () => {
  const mailer = createMailerWithEnvelope((mail) => (mail.meta?.category === 'invoice' ? { from: 'factuur@example.test' } : undefined))
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', meta: { category: 'invoice' } })
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect(sendMail.mock.calls[0][0].from).toBe('factuur@example.test')
  expect(sendMail.mock.calls[1][0].from).toBe('info@example.test')
  expect(JSON.stringify(query.mock.calls)).toContain('factuur@example.test')
})

test('does not send to a blacklisted recipient', async () => {
  exec.mockResolvedValue([{ email: 'recipient@example.test', is_blacklisted: 1 }])
  const res = await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect(res).toBeUndefined()
  expect(sendMail).not.toHaveBeenCalled()
})

test('rejects when the transport fails', async () => {
  sendMail.mockImplementation((_details: any, cb: (err: any) => void) => cb(new Error('smtp down')))
  await expect(createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })).rejects.toThrow('smtp down')
})

const logInserts = () => query.mock.calls.filter(call => String(call[0]).includes('INSERT INTO `email_log`'))

test('logs a sent mail with its context metadata', async () => {
  sendMail.mockImplementation((_details: any, cb: (err: any, data: any) => void) => cb(null, { accepted: ['recipient@example.test'], rejected: [], messageId: '<id@example.test>', response: '250 OK' }))
  await createMailer().send({
    recipient: 'recipient@example.test', subject: 'Factuur 1', body: 'Hello!',
    attachments: [{ filename: 'a.pdf', content: 'x' }],
    meta: { category: 'invoice', contextType: 'invoice', contextId: 7 },
  })
  expect(logInserts()).toHaveLength(1)
  expect(logInserts()[0][1]).toMatchObject({
    status: 'sent', recipient: 'recipient@example.test', subject: 'Factuur 1', category: 'invoice',
    context_type: 'invoice', context_id: '7', message_id: '<id@example.test>', smtp_response: '250 OK', attachment_count: 1,
  })
})

test('logs a failed mail and still rejects with the original error', async () => {
  sendMail.mockImplementation((_details: any, cb: (err: any) => void) => cb(Object.assign(new Error('smtp down'), { code: 'ECONNECTION' })))
  await expect(createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })).rejects.toThrow('smtp down')
  expect(logInserts()[0][1]).toMatchObject({ status: 'failed', error_message: 'smtp down', smtp_response: 'ECONNECTION' })
})

test('logs a mail as failed when every recipient is rejected', async () => {
  sendMail.mockImplementation((_details: any, cb: (err: any, data: any) => void) => cb(null, { accepted: [], rejected: ['recipient@example.test'] }))
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect(logInserts()[0][1]).toMatchObject({ status: 'failed', rejected: 'recipient@example.test' })
})

test('logs a blacklisted recipient as skipped', async () => {
  exec.mockResolvedValue([{ email: 'recipient@example.test', is_blacklisted: 1 }])
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect(logInserts()[0][1]).toMatchObject({ status: 'skipped_blacklisted' })
})

test('a failing log write does not break sending', async () => {
  query.mockRejectedValue(new Error('db down'))
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  await expect(createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })).resolves.toEqual({ accepted: ['recipient@example.test'] })
})

test('does not pass meta to the transport', async () => {
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', meta: { category: 'x' } })
  expect(sendMail.mock.calls[0][0]).not.toHaveProperty('meta')
})

test('relays through Gmail when no smtp option is given', async () => {
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect((nodemailer.createTransport as jest.Mock).mock.calls[0][0]).toEqual({ service: 'gmail', auth: { user: 'sender@example.test', pass: 'synthetic-password' } })
})

test('uses the own SMTP server with STARTTLS defaults and the service auth', async () => {
  const mailer = new ZMailService({ mailSender: 'info@example.test', auth: { user: 'sender@example.test', pass: 'synthetic-password' }, smtp: { host: 'smtp.example.test' }, sqlService: { exec, query } as any })
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect((nodemailer.createTransport as jest.Mock).mock.calls[0][0]).toEqual({ host: 'smtp.example.test', port: 587, secure: false, auth: { user: 'sender@example.test', pass: 'synthetic-password' } })
})

test('uses implicit TLS on 465 and smtp.auth when secure is set', async () => {
  const mailer = new ZMailService({ mailSender: 'info@example.test', auth: { user: 'a@example.test', pass: 'x' }, smtp: { host: 'smtp.example.test', secure: true, auth: { user: 'b@example.test', pass: 'y' } }, sqlService: { exec, query } as any })
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!' })
  expect((nodemailer.createTransport as jest.Mock).mock.calls[0][0]).toEqual({ host: 'smtp.example.test', port: 465, secure: true, auth: { user: 'b@example.test', pass: 'y' } })
})

test('derives a plain-text alternative from html mails', async () => {
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', html: '<style>p{}</style><p>Hallo&nbsp;wereld</p><a href="https://example.test/x">Klik hier</a>' })
  expect(sendMail.mock.calls[0][0].text).toBe('Hallo wereld\nKlik hier (https://example.test/x)')
})

test('keeps an explicit text body over the html-derived text', async () => {
  await createMailer().send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Eigen tekst', html: '<p>Andere tekst</p>' } as any)
  expect(sendMail.mock.calls[0][0].text).toBe('Eigen tekst')
})

test('sendAdvanced injects a preheader, a text part and List-Unsubscribe headers', async () => {
  const mailer = new ZMailService({
    mailSender: 'info@example.test',
    auth: { user: 'sender@example.test', pass: 'synthetic-password' },
    sqlService: { exec, query } as any,
    unsubscribeUrl: (email, hash) => `https://example.test/unsubscribe/${encodeURIComponent(email)}/${hash}`,
  })
  ;(mailer as any).blacklistOrm.genEmailUnsubscribeHash = jest.fn().mockResolvedValue('abc')
  ;(mailer as any).fetchTemplate = jest.fn().mockResolvedValue('<div>:preheader</div><h1>:title</h1><p>:content</p>')
  await mailer.sendAdvanced({ recipient: 'recipient@example.test', subject: 'Unit Test', template: 'x.html', inject: { title: 'Titel', content: '<br>Beste Jan,<br><br>Tot $& ziens' } })
  const sent = sendMail.mock.calls[0][0]
  expect(sent.html).toBe('<div>Beste Jan, Tot $&amp; ziens</div><h1>Titel</h1><p><br>Beste Jan,<br><br>Tot $& ziens</p>')
  expect(sent.text).toBe('Titel\n\nBeste Jan,\n\nTot $& ziens\n\nUitschrijven: https://example.test/unsubscribe/recipient%40example.test/abc')
  expect(sent.headers).toEqual({ 'List-Unsubscribe': '<https://example.test/unsubscribe/recipient%40example.test/abc>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })
})

test('sendAdvanced skips List-Unsubscribe for a recipient with a display name', async () => {
  const mailer = new ZMailService({
    mailSender: 'info@example.test',
    auth: { user: 'sender@example.test', pass: 'synthetic-password' },
    sqlService: { exec, query } as any,
    unsubscribeUrl: () => 'https://example.test/unsubscribe',
  })
  ;(mailer as any).blacklistOrm.genEmailUnsubscribeHash = jest.fn().mockResolvedValue('abc')
  ;(mailer as any).fetchTemplate = jest.fn().mockResolvedValue('<p>:content</p>')
  await mailer.sendAdvanced({ recipient: 'Bedrijf <recipient@example.test>', subject: 'Unit Test', template: 'x.html', inject: { title: 'T', content: 'Hallo' } })
  expect(sendMail.mock.calls[0][0].headers).toBeUndefined()
})

test('renderAdvanced returns the finished mail without sending or storing a hash when dryRun is set', async () => {
  const mailer = new ZMailService({
    mailSender: 'info@example.test',
    auth: { user: 'sender@example.test', pass: 'synthetic-password' },
    sqlService: { exec, query } as any,
    unsubscribeUrl: (email, hash) => `https://example.test/unsubscribe/${encodeURIComponent(email)}/${hash}`,
  })
  const genHash = jest.fn().mockResolvedValue('abc')
  ;(mailer as any).blacklistOrm.genEmailUnsubscribeHash = genHash
  ;(mailer as any).fetchTemplate = jest.fn().mockResolvedValue('<h1>:title</h1><p>:content</p>')
  const rendered = await mailer.renderAdvanced({ recipient: 'recipient@example.test', subject: 'Unit Test', template: 'x.html', inject: { title: 'Titel', content: 'Hallo' } }, { dryRun: true })
  expect(rendered.html).toBe('<h1>Titel</h1><p>Hallo</p>')
  expect(rendered.body).toContain('Uitschrijven: https://example.test/unsubscribe/recipient%40example.test/preview')
  expect(genHash).not.toHaveBeenCalled()
  expect(sendMail).not.toHaveBeenCalled()
})

test('sendAdvanced does not re-scan injected values for placeholders', async () => {
  const mailer = createMailer()
  ;(mailer as any).blacklistOrm.genEmailUnsubscribeHash = jest.fn().mockResolvedValue('abc')
  ;(mailer as any).fetchTemplate = jest.fn().mockResolvedValue('<h1>:title</h1><p>:content</p>')
  await mailer.sendAdvanced({ recipient: 'recipient@example.test', subject: 'Unit Test', template: 'x.html', inject: { title: 'Titel :content', content: 'Gebruik :content en :title' } })
  expect(sendMail.mock.calls[0][0].html).toBe('<h1>Titel :content</h1><p>Gebruik :content en :title</p>')
})

test('uses the login of smtp.accounts when the From address matches, otherwise the default login', async () => {
  const mailer = new ZMailService({
    mailSender: 'noreply@example.test',
    auth: { user: 'noreply@example.test', pass: 'pass-a' },
    smtp: { host: 'smtp.example.test', accounts: { 'info@example.test': { user: 'info@example.test', pass: 'pass-b' } } },
    sqlService: { exec, query } as any,
  })
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', from: 'Bedrijf <Info@Example.test>' })
  await mailer.send({ recipient: 'recipient@example.test', subject: 'Unit Test', body: 'Hello!', from: 'noreply@example.test' })
  const calls = (nodemailer.createTransport as jest.Mock).mock.calls
  expect(calls[0][0].auth).toEqual({ user: 'info@example.test', pass: 'pass-b' })
  expect(calls[1][0].auth).toEqual({ user: 'noreply@example.test', pass: 'pass-a' })
})
