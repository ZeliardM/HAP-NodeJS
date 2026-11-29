/**
 * HTTP/2 PUT over the publishing point's authenticated TLS connection.
 */

import type { KeyObject } from 'node:crypto'
import type { ClientHttp2Session, OutgoingHttpHeaders } from 'node:http2'
import type { Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'

import type { ModernIngestUserAgent } from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'
import http2 from 'node:http2'

/**
 * The `HKSV/3.0` request profile's User-Agent, with characters its format cannot carry replaced.
 */
export function formatUserAgent(identity: ModernIngestUserAgent): string {
  const software = identity.software.replace(/[^\w.-]+/gu, '-') || 'unknown'
  const fields = [identity.vendor, identity.model, identity.firmwareVersion].map(value => value.replace(/[^\x20-\x7E]|[:;()]/gu, ' ').replace(/\s+/gu, ' ').trim() || 'unknown')
  return `HKSV/3.0 ${software} (${fields.join('; ')})`
}

/**
 * How a transport is opened.
 */
export interface ModernRecordingTransportOptions {
  /**
   * Replaced in tests only. Every upload uses {@link REQUEST_TIMEOUT_MS}.
   */
  readonly timeoutMs?: number
}

/**
 * How long one request may go without progress. Idle, not total, so a large
 * segment still sending is not cut off for being large.
 */
const REQUEST_TIMEOUT_MS = 30_000
/**
 * How much of a response body is kept, and how much of that may be reported.
 */
const BODY_KEEP_BYTES = 4096
const BODY_REPORT_CHARS = 200
/**
 * How long an unanswered stream waits for its session to say why.
 */
const SESSION_REASON_MS = 1000

/**
 * What a publishing connection presents and trusts.
 */
export interface ModernRecordingCredentials {
  /**
   * The CA that issued the certificate, sent after it as the chain.
   */
  readonly ca?: Buffer
  /**
   * The client certificate the home hub issued.
   */
  readonly certificate: Buffer
  /**
   * The key the certificate was requested for.
   */
  readonly privateKey: KeyObject
  /**
   * The publishing point's server CAs, the only roots trusted for it.
   */
  readonly serverCAs: readonly Buffer[]
}

/**
 * What the TLS session negotiated, once one formed.
 */
export interface ModernRecordingTLSReading {
  /**
   * The application protocol it agreed, `h2` for HTTP/2.
   */
  readonly alpn?: string
  /**
   * The server certificate's issuer, by common name or organization.
   */
  readonly issuer?: string
  /**
   * The TLS version.
   */
  readonly protocol?: string
}

/**
 * What came of one request. A `status` means the ingest service answered.
 */
export interface ModernRecordingSendOutcome {
  /**
   * A short text body, cleaned for the log, when the response carried one.
   */
  readonly body?: string
  /**
   * The response's content type.
   */
  readonly contentType?: string
  /**
   * What failed below HTTP, when nothing was answered.
   */
  readonly error?: string
  /**
   * The response body's length, in bytes.
   */
  readonly length?: number
  /**
   * False for a terminal local failure that should not be retried.
   */
  readonly retryable?: boolean
  /**
   * The HTTP status the ingest service answered with.
   */
  readonly status?: number
  /**
   * Present once a TLS session formed, whatever happened after.
   */
  readonly tls?: ModernRecordingTLSReading
}

/**
 * Headers a request carries beyond its type and length, by lowercase name, as
 * HTTP/2 requires. A media segment's `x-extinf-duration` is the one in use.
 */
export type ModernRecordingRequestHeaders = Readonly<Record<string, string>>

/**
 * A connection to the publishing point.
 */
export interface ModernRecordingTransport {
  /**
   * Sends one object to `path`, appended to the publishing URL's own path.
   * Never throws, as every failure is an outcome.
   */
  send: (path: string, body: Buffer, contentType: string, headers?: ModernRecordingRequestHeaders) => Promise<ModernRecordingSendOutcome>
  /**
   * Closes the connection. Later sends fail without connecting again.
   */
  close: () => void | Promise<void>
}

/**
 * Whether an outcome is an acceptance.
 */
export function accepted(outcome: ModernRecordingSendOutcome): boolean {
  return outcome.status !== undefined && outcome.status >= 200 && outcome.status < 300
}

/**
 * Describes one outcome in one clause, with TLS, then the answer or the failure.
 */
export function describeOutcome(outcome: ModernRecordingSendOutcome): string {
  const tls = outcome.tls === undefined
    ? 'no TLS session'
    : `TLS ${outcome.tls.protocol ?? 'session'}${outcome.tls.alpn === undefined
      ? ', no ALPN'
      : ` ${outcome.tls.alpn}`}`
      + `${outcome.tls.issuer === undefined
        ? ''
        : `, server issued by ${outcome.tls.issuer}`}`
  if (outcome.status === undefined) {
    return `${tls}; failed: ${outcome.error ?? 'no answer'}`
  }
  const body = outcome.body === undefined
    ? ''
    : `, "${outcome.body}"`
  return `${tls}; ${String(outcome.status)}, ${outcome.contentType ?? 'no content type'}, `
    + `${String(outcome.length ?? 0)} bytes${body}`
}

/**
 * Appends the resource path only, and leaves the destination's encoded query opaque.
 */
export function requestPath(url: URL, path: string): string {
  return `${url.pathname.endsWith('/')
    ? url.pathname
    : `${url.pathname}/`}${path}${url.search}`
}

/**
 * In memory only. The key's PEM is never written or reported from here.
 */
function tlsOptions(credentials: ModernRecordingCredentials): { ca: string[], cert: string, key: string } {
  return {
    ca: credentials.serverCAs.map(toPem),
    cert: [
      credentials.certificate,
      ...(credentials.ca === undefined
        ? []
        : [credentials.ca]),
    ].map(toPem).join(''),
    key: credentials.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  }
}

/**
 * A transport to the publishing point `url`. It connects on its first send, and
 * again on the next one after a connection stalled or closed.
 */
export function openRecordingTransport(url: URL, credentials: ModernRecordingCredentials, options: ModernRecordingTransportOptions = {}): ModernRecordingTransport {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const ending = new Set<Promise<void>>()
  const ended = new WeakMap<ClientHttp2Session, Promise<void>>()
  let closed = false
  let session: ClientHttp2Session | undefined
  let tls: ModernRecordingTLSReading | undefined
  let sessionError: string | undefined
  /**
   * The real socket associated with each connected HTTP/2 session.
   */
  const sockets = new WeakMap<ClientHttp2Session, Socket>()

  /**
   * Ends a session and its socket. A session with a write in flight waits for
   * the write before its socket goes, and a peer that has stopped reading never
   * lets it finish, so the connection and its unsent body would outlive the upload.
   * The session's own `socket` is a proxy that refuses to be destroyed, so the
   * socket from `connect` is the one ended here.
   */
  const end = (target: ClientHttp2Session, error?: Error): Promise<void> => {
    const previous = ended.get(target)
    if (previous !== undefined) {
      return previous
    }
    const socket = sockets.get(target)
    const pending = Promise.all([
      waitForClose(target, () => target.destroyed),
      ...(socket === undefined
        ? []
        : [
            waitForClose(socket, () => socket.closed),
          ]),
    ]).then(() => undefined)
    ended.set(target, pending)
    ending.add(pending)
    void pending.then(() => ending.delete(pending))
    target.destroy(error)
    socket?.destroy()
    return pending
  }

  const connect = (): ClientHttp2Session => {
    if (session !== undefined && !session.closed && !session.destroyed) {
      return session
    }
    tls = undefined
    sessionError = undefined
    const opened = http2.connect(url.origin, tlsOptions(credentials))
    opened.on('connect', (_session: ClientHttp2Session, socket: Socket) => {
      sockets.set(opened, socket)
      tls = readTls(socket as TLSSocket)
    })
    opened.on('error', (error: Error & { code?: string }) => {
      sessionError = errorText(error)
    })
    session = opened
    return opened
  }

  /**
   * Waits briefly for the session to say why a stream ended unanswered. Under
   * TLS 1.3 the session forms before the server judges the client certificate,
   * so a refused certificate reaches Node only as the connection closing, with no
   * error or alert text. This lets that read differently from a failed chain.
   */
  const sessionReason = async (): Promise<string | undefined> => {
    const current = session
    const reason = (): string | undefined => sessionError
      ?? (current?.closed === true || current?.destroyed === true
        ? 'the server closed the connection without answering'
        : undefined)
    if (current !== undefined && reason() === undefined) {
      await new Promise<void>((resolve) => {
        // both listeners go whichever way this ends, since a session that answers many
        // failed streams must not collect one pair per stream
        const pending: { timer?: ReturnType<typeof setTimeout> } = {}
        const done = (): void => {
          clearTimeout(pending.timer)
          current.off('error', done)
          current.off('close', done)
          resolve()
        }
        pending.timer = setTimeout(done, SESSION_REASON_MS)
        pending.timer.unref()
        current.once('error', done)
        current.once('close', done)
      })
    }
    return reason()
  }

  const send = async (path: string, body: Buffer, contentType: string, extra: ModernRecordingRequestHeaders = {}): Promise<ModernRecordingSendOutcome> =>
    new Promise<ModernRecordingSendOutcome>((resolve) => {
      const headers: OutgoingHttpHeaders = {
        ...extra,
        ':method': 'PUT',
        ':path': requestPath(url, path),
        // the bare host. Node would write `host:port` even for the default port,
        // which Apple's client stack, curl and Go all leave out
        ':authority': url.host,
        'content-length': body.length,
        'content-type': contentType,
      }
      if (closed) {
        resolve({ error: 'the transport was closed', retryable: false })
        return
      }
      let own: ClientHttp2Session
      let request: import('node:http2').ClientHttp2Stream
      try {
        own = connect()
        request = own.request(headers)
      } catch (error) {
        resolve({
          error: errorText(error as Error),
        })
        return
      }
      const reader = new BodyReader()
      let status: number | undefined
      let responseType: string | undefined
      let settled = false
      const finish = (outcome: ModernRecordingSendOutcome): void => {
        if (!settled) {
          settled = true
          resolve(outcome)
        }
      }
      // the stream's own idle timer, which HTTP/2 clears when the stream closes
      request.setTimeout(timeoutMs, () => {
        request.close(http2.constants.NGHTTP2_CANCEL)
        finish(failure(`no progress within ${String(timeoutMs)} ms`, tls))
        // a stalled stream is a stalled connection as far as a retry can tell, so
        // the next send connects again rather than queueing behind it
        if (session === own) {
          session = undefined
        }
        end(own)
      })

      request.on('response', (response) => {
        status = Number(response[':status'])
        const type = response['content-type']
        responseType = typeof type === 'string'
          ? type
          : undefined
      })
      request.on('data', (chunk: Buffer) => reader.push(chunk))
      request.on('end', () => {
        if (status !== undefined) {
          finish(answered(status, responseType, reader, tls))
          return
        }
        void sessionReason().then(reason => finish(failure(reason ?? 'the stream ended without a response', tls)))
      })
      request.on('error', (error: Error & { code?: string, cause?: unknown }) => {
        // a stream waiting for its session is cancelled with the session's own
        // error as its cause, which the session reports only after the stream has
        // ended. The cause tells an outage from a refusal
        if (error.code === 'ERR_HTTP2_STREAM_CANCEL' && error.cause instanceof Error) {
          finish(failure(errorText(error.cause), tls))
          return
        }
        void sessionReason().then(reason => finish(failure(reason ?? errorText(error), tls)))
      })

      request.end(body)
    })

  return {
    // destroyed, not closed gracefully, because a cancelled upload must not wait for a
    // request in flight, and the error makes that stream's `send` settle
    close: async () => {
      closed = true
      if (session !== undefined) {
        void end(session, new Error('the transport was closed'))
      }
      session = undefined
      await Promise.all(ending)
    },
    send,
  }
}

/**
 * Keeps the start of a response body, and counts all of it.
 */
class BodyReader {
  private readonly chunks: Buffer[] = []
  private chunkBytes = 0
  length = 0

  push(chunk: Buffer): void {
    this.length += chunk.length
    if (this.chunkBytes < BODY_KEEP_BYTES) {
      const part = chunk.subarray(0, BODY_KEEP_BYTES - this.chunkBytes)
      this.chunks.push(part)
      this.chunkBytes += part.length
    }
  }

  kept(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

function answered(status: number, contentType: string | undefined, reader: BodyReader, tls: ModernRecordingTLSReading | undefined): ModernRecordingSendOutcome {
  const body = reportableBody(contentType, reader.kept())
  return {
    ...(body === undefined
      ? {}
      : { body }),
    ...(contentType === undefined
      ? {}
      : { contentType }),
    length: reader.length,
    status,
    ...(tls === undefined
      ? {}
      : { tls }),
  }
}

function failure(error: string, tls: ModernRecordingTLSReading | undefined): ModernRecordingSendOutcome {
  return {
    error,
    ...(tls === undefined
      ? {}
      : { tls }),
  }
}

/**
 * A response body fit for the log, as short text only, with anything that could
 * be a URL or a token replaced.
 */
export function reportableBody(contentType: string | undefined, kept: Buffer): string | undefined {
  if (kept.length === 0) {
    return undefined
  }
  if (contentType !== undefined && !/^(?:text\/|application\/(?:json|problem\+json|xml))/iu.test(contentType)) {
    return undefined
  }
  const text = kept.toString('utf8')
  if (/[^\t\n\r\x20-\x7E]/u.test(text)) {
    return undefined
  }
  const cleaned = text
    // a URL ends at a quote or a bracket as well as a space, since in compact JSON
    // nothing else ends it, and the rest of the body would go with it
    .replace(/[a-z][\w+.-]*:\/\/[^\s"'<>]+/giu, '<url>')
    .replace(/[\w+/=-]{24,}/gu, '<redacted>')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length > BODY_REPORT_CHARS
    ? `${cleaned.slice(0, BODY_REPORT_CHARS)}...`
    : cleaned
}

function readTls(socket: TLSSocket | undefined): ModernRecordingTLSReading | undefined {
  if (socket === undefined || typeof socket.getProtocol !== 'function') {
    return undefined
  }
  const alpn = socket.alpnProtocol
  const protocol = socket.getProtocol()
  const peer = socket.getPeerCertificate()
  const issuer = peer.issuer === undefined
    ? undefined
    : (peer.issuer.CN ?? peer.issuer.O)
  return {
    ...(typeof alpn === 'string'
      ? { alpn }
      : {}),
    ...(typeof issuer === 'string'
      ? { issuer }
      : {}),
    ...(protocol === null
      ? {}
      : { protocol }),
  }
}

function errorText(error: Error & { code?: string }): string {
  return error.code === undefined
    ? error.message
    : `${error.code}: ${error.message}`
}

function toPem(der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/gu) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}

/**
 * Destroyed transports join close events, so a broken peer cannot hold teardown.
 */
async function waitForClose(target: { once: (event: 'close', listener: () => void) => unknown, off: (event: 'close', listener: () => void) => unknown }, alreadyClosed: () => boolean): Promise<void> {
  if (alreadyClosed()) {
    return
  }
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (): void => {
      clearTimeout(timer)
      target.off('close', done)
      resolve()
    }
    timer = setTimeout(done, 1000)
    timer.unref()
    target.once('close', done)
  })
}
