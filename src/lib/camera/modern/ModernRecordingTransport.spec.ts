/**
 * HTTP/2 request shape and credential verification against a local mTLS receiver.
 */

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http2'
import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'

import type { ModernRecordingSendOutcome } from './ModernRecordingTransport.js'

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http2 from 'node:http2'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { captureTimers } from '../../../test-utils/modernRecording.js'
import { clientCSR, generateClientKey } from './ModernRecordingIdentity.js'
import { describeOutcome, formatUserAgent, openRecordingTransport, reportableBody, requestPath } from './ModernRecordingTransport.js'

const openssl: string | undefined = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return 'openssl'
  } catch {
    return undefined
  }
})()

interface Received {
  readonly alpn: string | false | null
  readonly body: Buffer
  readonly client: string | undefined
  readonly headers: IncomingHttpHeaders
  readonly method: string | undefined
  readonly path: string | undefined
  readonly servername: string | false | null
  readonly version: string
}

const SENSOR = '8F2C1A4E-0000-4000-8000-00000000C0DE'

let directory: string
let server: http2.Http2SecureServer
let port: number
const received: Received[] = []
/**
 * What the server answers next, set per test.
 */
/**
 * `reset` ends the stream without an answer while keeping the session up.
 */
let answer: { body: string, status: number, type: string, reset?: boolean } = { body: '', status: 200, type: 'text/plain' }

const pem: Record<'clientCa' | 'otherCa' | 'serverCa', Buffer> = {
  clientCa: Buffer.alloc(0),
  otherCa: Buffer.alloc(0),
  serverCa: Buffer.alloc(0),
}
const der: Record<'client' | 'clientCa' | 'strangerClient', Buffer> = {
  client: Buffer.alloc(0),
  clientCa: Buffer.alloc(0),
  strangerClient: Buffer.alloc(0),
}
const clientKey = generateClientKey()

function run(...args: string[]): void {
  execFileSync(openssl as string, args, { cwd: directory, stdio: 'pipe' })
}

function file(name: string): string {
  return path.join(directory, name)
}

function makeCa(name: string, subject: string): void {
  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-subj', `/CN=${subject}`)
}

function toDer(name: string): Buffer {
  run('x509', '-in', `${name}.pem`, '-outform', 'DER', '-out', `${name}.der`)
  return readFileSync(file(`${name}.der`))
}

beforeAll(async () => {
  if (openssl === undefined) {
    return
  }
  directory = mkdtempSync(path.join(tmpdir(), 'cmaf-transport-'))
  makeCa('server-ca', 'Test Server CA')
  makeCa('home-ca', 'Test Home CA')
  makeCa('other-ca', 'Test Other CA')

  // the server, issued for the address the tests connect to
  writeFileSync(file('server.ext'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n')
  run('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=ingest')
  run('x509', '-req', '-in', 'server.csr', '-CA', 'server-ca.pem', '-CAkey', 'server-ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'server.ext', '-out', 'server.pem')

  // the camera's certificate, issued by the home from the camera's own request
  writeFileSync(file('client.csr'), clientCSR(clientKey, SENSOR))
  run('x509', '-req', '-inform', 'DER', '-in', 'client.csr', '-CA', 'home-ca.pem', '-CAkey', 'home-ca.key', '-CAcreateserial', '-days', '2', '-out', 'client.pem')
  // the same request, issued by a CA the server does not trust
  run('x509', '-req', '-inform', 'DER', '-in', 'client.csr', '-CA', 'other-ca.pem', '-CAkey', 'other-ca.key', '-CAcreateserial', '-days', '2', '-out', 'stranger.pem')

  pem.serverCa = readFileSync(file('server-ca.pem'))
  pem.clientCa = readFileSync(file('home-ca.pem'))
  pem.otherCa = readFileSync(file('other-ca.pem'))
  der.client = toDer('client')
  der.clientCa = toDer('home-ca')
  der.strangerClient = toDer('stranger')

  server = http2.createSecureServer({
    ca: pem.clientCa,
    cert: readFileSync(file('server.pem')),
    key: readFileSync(file('server.key')),
    rejectUnauthorized: true,
    requestCert: true,
  })
  server.on('request', (request: http2.Http2ServerRequest, response: http2.Http2ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const socket = request.socket as TLSSocket
      const client: string | string[] | undefined = socket.getPeerCertificate().subject?.CN
      received.push({
        alpn: socket.alpnProtocol,
        body: Buffer.concat(chunks),
        client: Array.isArray(client)
          ? client[0]
          : client,
        headers: request.headers,
        method: request.method,
        path: request.url,
        servername: socket.servername,
        version: request.httpVersion,
      })
      if (answer.reset === true) {
        response.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
        return
      }
      response.writeHead(answer.status, { 'content-type': answer.type })
      response.end(answer.body)
    })
  })
  server.on('sessionError', () => undefined)
  server.on('tlsClientError', () => undefined)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  if (openssl === undefined) {
    return
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  rmSync(directory, { force: true, recursive: true })
})

function publishingUrl(): URL {
  return new URL(`https://127.0.0.1:${String(port)}/ingest/abc123/?token=never-sent`)
}

function credentials(overrides: { certificate?: Buffer, serverCAs?: Buffer[] } = {}): Parameters<typeof openRecordingTransport>[1] {
  return {
    ca: der.clientCa,
    certificate: overrides.certificate ?? der.client,
    privateKey: createPrivateKey(clientKey.export({ format: 'pem', type: 'pkcs8' })),
    serverCAs: overrides.serverCAs ?? [
      pemToDer(pem.serverCa),
    ],
  }
}

function pemToDer(text: Buffer): Buffer {
  return Buffer.from(text.toString('utf8').replace(/-----[^-]+-----|\s/gu, ''), 'base64')
}

async function send(
  body: Buffer,
  options: Parameters<typeof credentials>[0] & { headers?: Record<string, string>, url?: URL } = {},
): Promise<{
  outcome: ModernRecordingSendOutcome
  seen: Received | undefined
}> {
  const before = received.length
  const transport = openRecordingTransport(options.url ?? publishingUrl(), credentials(options))
  try {
    const outcome = await transport.send('session_7/high/high.init', body, 'video/mp4', {
      'user-agent': 'HKSV/3.0 HomeHelper-1.0 (Acme; Model; Firmware)',
      ...options.headers,
    })
    return { outcome, seen: received[before] }
  } finally {
    transport.close()
  }
}

describe.skipIf(openssl === undefined)('the request shape, against a server that demands a client certificate', () => {
  it('should send HTTP/2, PUT, a declared length and the URL\'s host as :authority, under the publishing path and with its opaque query', async () => {
    answer = { body: '', status: 201, type: 'text/plain' }
    const body = randomBytes(1000)
    const { outcome, seen } = await send(body)
    expect(outcome.status).toBe(201)
    expect(seen?.version).toBe('2.0')
    expect(seen?.alpn).toBe('h2')
    expect(seen?.method).toBe('PUT')
    expect(seen?.path).toBe('/ingest/abc123/session_7/high/high.init?token=never-sent')
    expect(seen?.headers['content-length']).toBe('1000')
    expect(seen?.headers['content-type']).toBe('video/mp4')
    expect(seen?.headers['user-agent']).toBe('HKSV/3.0 HomeHelper-1.0 (Acme; Model; Firmware)')
    // a test server cannot sit on 443, so here the host keeps its port
    expect(seen?.headers[':authority']).toBe(publishingUrl().host)
    expect(seen?.client).toBe(SENSOR)
    expect(seen?.body).toStrictEqual(body)
    expect(outcome.tls?.alpn).toBe('h2')
    expect(outcome.tls?.issuer).toBe('Test Server CA')
    expect(outcome.tls?.protocol ?? '').toMatch(/^TLSv1\.[23]$/u)
  })

  it('should send the bare host as :authority for a URL on the default port, where Node would name the port', async () => {
    answer = { body: '', status: 200, type: 'text/plain' }
    // the publishing URL names no port; its connection is carried to the test
    // server's real one, so what arrives is what the transport itself set
    const original = http2.connect.bind(http2)
    const spy = vi.spyOn(http2, 'connect').mockImplementation(((authority: string, given: http2.SecureClientSessionOptions) => original(authority, {
      ...given,
      createConnection: () => tls.connect({
        ...given,
        ALPNProtocols: ['h2'],
        host: '127.0.0.1',
        port,
      }),
    })) as typeof http2.connect)
    let seen: Received | undefined
    try {
      seen = (await send(randomBytes(8), {
        url: new URL('https://127.0.0.1/ingest/abc123/'),
      })).seen
    } finally {
      spy.mockRestore()
    }
    expect(seen?.path).toBe('/ingest/abc123/session_7/high/high.init')
    expect(seen?.headers[':authority']).toBe('127.0.0.1')
  })

  it('should show why the bare host is set: left to itself, Node names the default port in :authority (measured)', async () => {
    answer = { body: '', status: 200, type: 'text/plain' }
    const before = received.length
    // an origin on the default port, carried to the test server's real one
    const session = http2.connect('https://127.0.0.1', {
      createConnection: () => tls.connect({
        ALPNProtocols: ['h2'],
        ca: pem.serverCa,
        cert: Buffer.concat([
          readFileSync(file('client.pem')),
          pem.clientCa,
        ]),
        host: '127.0.0.1',
        key: clientKey.export({ format: 'pem', type: 'pkcs8' }),
        port,
      }),
    })
    const put = async (headers: OutgoingHttpHeaders): Promise<unknown> => new Promise((resolve, reject) => {
      const request = session.request({
        ':method': 'PUT',
        ':path': '/x',
        'content-length': 0,
        ...headers,
      })
      const sent: unknown = request.sentHeaders[':authority']
      request.on('response', () => request.resume())
      request.on('end', () => resolve(sent))
      request.on('error', reject)
      request.end()
    })
    let defaulted: unknown
    let given: unknown
    try {
      defaulted = await put({})
      given = await put({ ':authority': '127.0.0.1' })
    } finally {
      session.close()
    }
    // left to Node, the default port is named; given, the bare host goes through as is
    expect(received[before]?.headers[':authority']).toBe('127.0.0.1:443')
    expect(defaulted).toBe('127.0.0.1:443')
    expect(received[before + 1]?.headers[':authority']).toBe('127.0.0.1')
    expect(given).toBe('127.0.0.1')
  })

  it('should carry a request\'s extra headers, without letting one replace the type or length', async () => {
    answer = { body: '', status: 200, type: 'text/plain' }
    const { seen } = await send(randomBytes(10), {
      headers: { 'content-length': '999', 'content-type': 'text/plain', 'x-extinf-duration': '4.000' },
    })
    expect(seen?.headers['x-extinf-duration']).toBe('4.000')
    expect(seen?.headers['content-type']).toBe('video/mp4')
    expect(seen?.headers['content-length']).toBe('10')
  })

  it('should await client session closure and cannot reconnect after explicit shutdown', async () => {
    answer = { body: '', status: 200, type: 'text/plain' }
    const connect = http2.connect.bind(http2)
    let client: http2.ClientHttp2Session | undefined
    let closed = false
    const spy = vi.spyOn(http2, 'connect').mockImplementation(((authority: string, options: http2.SecureClientSessionOptions) => {
      client = connect(authority, options)
      client.once('close', () => {
        closed = true
      })
      return client
    }) as typeof http2.connect)
    const transport = openRecordingTransport(publishingUrl(), credentials())
    try {
      expect((await transport.send('session_1/index.m3u8', Buffer.from('test'), 'application/vnd.apple.mpegurl')).status).toBe(200)
      await transport.close()
      expect(closed).toBe(true)
      expect(client?.destroyed).toBe(true)
      const count = received.length
      const outcome = await transport.send('session_1/high/high.init', Buffer.alloc(0), 'video/mp4')
      expect(outcome.retryable).toBe(false)
      expect(received.length).toBe(count)
    } finally {
      await transport.close()
      spy.mockRestore()
    }
  })

  it('should send one object after another over one connection', async () => {
    answer = { body: '', status: 200, type: 'text/plain' }
    const before = received.length
    const transport = openRecordingTransport(publishingUrl(), credentials())
    try {
      for (const name of ['a', 'b', 'c']) {
        expect((await transport.send(`session_7/${name}`, randomBytes(4), 'video/mp4')).status).toBe(200)
      }
    } finally {
      transport.close()
    }
    expect(received.slice(before).map(seen => seen.path)).toStrictEqual(['/ingest/abc123/session_7/a?token=never-sent', '/ingest/abc123/session_7/b?token=never-sent', '/ingest/abc123/session_7/c?token=never-sent'])
  })
})

describe.skipIf(openssl === undefined)('what an outcome can tell apart', () => {
  it('should report a refusal\'s short text body, with URLs and tokens replaced', async () => {
    answer = {
      body: JSON.stringify({
        error: 'Invalid Token',
        see: 'https://example.invalid/a?b=c',
        token: 'A'.repeat(40),
      }),
      status: 403,
      type: 'application/json',
    }
    const { outcome } = await send(randomBytes(8))
    expect(outcome.status).toBe(403)
    expect(outcome.contentType).toBe('application/json')
    expect(outcome.body ?? '').toMatch(/Invalid Token/u)
    expect(outcome.body ?? '').toMatch(/<url>/u)
    expect(outcome.body ?? '').toMatch(/<redacted>/u)
    expect(outcome.body ?? '').not.toMatch(/A{24}|example\.invalid/u)
    expect(describeOutcome(outcome)).toMatch(/^TLS TLSv1\.\d h2, server issued by Test Server CA; 403, application\/json, \d+ bytes, "/u)
    answer = { body: '', status: 200, type: 'text/plain' }
  })

  it('should fail before any TLS session when the server is not trusted through the publishing point\'s CAs', async () => {
    const before = received.length
    const { outcome } = await send(randomBytes(8), {
      serverCAs: [
        pemToDer(pem.otherCa),
      ],
    })
    expect(outcome.status).toBe(undefined)
    expect(outcome.tls).toBe(undefined)
    // the chain's own error: a stream waiting for its session once read only
    // "closed without answering" here
    expect(outcome.error ?? '').toMatch(/CERT|UNABLE_TO|SELF_SIGNED/u)
    expect(describeOutcome(outcome)).toMatch(/^no TLS session; failed: /u)
    expect(received.length).toBe(before)
  })

  it('should name a refused connection, so an outage reads as one', async () => {
    // a port that was just closed, so nothing listens on it
    const closed = net.createServer()
    await new Promise<void>((resolve) => {
      closed.listen(0, '127.0.0.1', resolve)
    })
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise<void>((resolve) => {
      closed.close(() => resolve())
    })
    const transport = openRecordingTransport(new URL(`https://127.0.0.1:${String(closedPort)}/p/`), credentials())
    const outcome = await transport.send('session_1/video/video.init', randomBytes(8), 'video/mp4')
    transport.close()
    expect(outcome.tls).toBe(undefined)
    expect(outcome.error ?? '').toMatch(/ECONNREFUSED/u)
  }, 30_000)

  it('should connect again for a retry after a request stalled, rather than queueing behind it', async () => {
    const accepted: net.Socket[] = []
    // takes the connection and never answers the TLS handshake
    const stall = net.createServer(socket => accepted.push(socket))
    await new Promise<void>((resolve) => {
      stall.listen(0, '127.0.0.1', resolve)
    })
    const stallPort = (stall.address() as AddressInfo).port
    const transport = openRecordingTransport(new URL(`https://127.0.0.1:${String(stallPort)}/p/`), credentials(), { timeoutMs: 300 })
    try {
      const first = await transport.send('session_1/video/video.init', randomBytes(8), 'video/mp4')
      expect(first.error ?? '').toMatch(/no progress within 300 ms/u)
      await transport.send('session_1/video/video.init', randomBytes(8), 'video/mp4')
      expect(accepted.length).toBe(2)
    } finally {
      transport.close()
      accepted.forEach(socket => socket.destroy())
      await new Promise<void>((resolve) => {
        stall.close(() => resolve())
      })
    }
  }, 30_000)

  it('should fail without an answer when the server does not accept the client certificate', async () => {
    const before = received.length
    const { outcome } = await send(randomBytes(8), { certificate: der.strangerClient })
    // the session forms, then closes unanswered: under TLS 1.3 the server
    // judges the certificate after the handshake, and its refusal reaches Node as
    // the connection ending, with no alert text. That still separates it from an
    // untrusted server, which never forms a session at all
    expect(outcome.status).toBe(undefined)
    expect(outcome.tls !== undefined).toBeTruthy()
    expect(outcome.error).toBe('the server closed the connection without answering')
    expect(received.length).toBe(before)
  })
})

describe('the waits that end a connection', () => {
  it('should let the process exit while it waits for a session to explain a reset stream, or for it to close', async () => {
    const timers = captureTimers()
    const transport = openRecordingTransport(publishingUrl(), credentials())
    try {
      answer = {
        body: '',
        status: 200,
        type: 'text/plain',
        reset: true,
      }
      expect((await transport.send('session_1/index.m3u8', Buffer.from('test'), 'application/vnd.apple.mpegurl')).status).toBe(undefined)
      answer = { body: '', status: 200, type: 'text/plain' }
      await transport.close()
      // one wait for the session to explain the reset stream, then one each for the session and its socket to close
      const waits = timers.started(1000)
      expect(waits.length).toBe(3)
      expect(waits.filter(timer => timer.hasRef())).toEqual([])
    } finally {
      answer = { body: '', status: 200, type: 'text/plain' }
      await transport.close()
      timers.restore()
    }
  })
})

describe('the parts that need no server', () => {
  it('should format actual metadata without allowing control or structured-field injection', () => {
    expect(formatUserAgent({
      software: 'HomeHelper/1.0.0-beta.0',
      vendor: 'Acme; (Inc)',
      model: 'Cam:123\r\n',
      firmwareVersion: '1_2-3',
    })).toBe('HKSV/3.0 HomeHelper-1.0.0-beta.0 (Acme Inc; Cam 123; 1_2-3)')
    expect(formatUserAgent({
      software: '',
      vendor: '',
      model: '',
      firmwareVersion: '',
    })).toBe('HKSV/3.0 unknown (unknown; unknown; unknown)')
    expect(requestPath(new URL('https://h/a%2Fb/?t=a%2Fb&sig=x%3Dy'), 'session_1/high/high.init')).toBe('/a%2Fb/session_1/high/high.init?t=a%2Fb&sig=x%3Dy')
  })

  it('should join the appended path onto the publishing path, and retain its opaque query', () => {
    expect(requestPath(new URL('https://h/a/b/?t=1'), 'session_1/index.m3u8')).toBe('/a/b/session_1/index.m3u8?t=1')
    expect(requestPath(new URL('https://h/a/b?t=1'), 'x')).toBe('/a/b/x?t=1')
    expect(requestPath(new URL('https://h'), 'x')).toBe('/x')
  })

  it('should word an outcome as TLS, then the answer or the failure', () => {
    const tls = { alpn: 'h2', issuer: 'Test Server CA', protocol: 'TLSv1.3' }
    expect(describeOutcome({
      body: 'Bad Request',
      contentType: 'text/plain',
      length: 11,
      status: 400,
      tls,
    })).toBe('TLS TLSv1.3 h2, server issued by Test Server CA; 400, text/plain, 11 bytes, "Bad Request"')
    expect(describeOutcome({
      length: 0,
      status: 400,
      tls: { protocol: 'TLSv1.3' },
    })).toBe('TLS TLSv1.3, no ALPN; 400, no content type, 0 bytes')
    expect(describeOutcome({ error: 'ECONNRESET: socket hang up', tls })).toBe('TLS TLSv1.3 h2, server issued by Test Server CA; failed: ECONNRESET: socket hang up')
    expect(describeOutcome({})).toBe('no TLS session; failed: no answer')
  })

  it('should report no body that is binary, long-token-shaped, or of a media type', () => {
    expect(reportableBody('application/octet-stream', Buffer.from('text'))).toBe(undefined)
    expect(reportableBody('text/plain', Buffer.from([0x00, 0xFF]))).toBe(undefined)
    expect(reportableBody('text/plain', Buffer.alloc(0))).toBe(undefined)
    expect(reportableBody('text/plain', Buffer.from('Bad  Request\n'))).toBe('Bad Request')
    expect((reportableBody(undefined, Buffer.from('x'.repeat(10).concat(' y'.repeat(300)))) ?? '').length).toBe(203)
  })
})
