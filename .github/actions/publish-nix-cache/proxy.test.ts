import { execFileSync, spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buffer as readStreamBuffer } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ACTION_DIR = import.meta.dirname
const PROXY_SCRIPT = path.join(ACTION_DIR, 'proxy.py')

const TEST_CLIENT_ID = 'cf-test-client-id-0001.access'
const TEST_CLIENT_SECRET = 'cf-test-super-secret-token-value-987654321'

interface RecordedRequest {
  body: Buffer
  headers: http.IncomingHttpHeaders
  method: string
  url: string
}

interface MockServerContext {
  certPath: string
  close: () => Promise<void>
  port: number
  requests: RecordedRequest[]
  tempDir: string
}

interface ProxyProcessContext {
  port: number
  proc: ChildProcess
  stderr: () => string
  stdout: () => string
  stop: () => Promise<number | null>
}

const generateSelfSignedCert = (dir: string): { certPath: string; keyPath: string } => {
  const certPath = path.join(dir, 'cert.pem')
  const keyPath = path.join(dir, 'key.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: 'pipe' },
  )
  return { certPath, keyPath }
}

const startMockUpstream = async (): Promise<MockServerContext> => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'publish-nix-cache-test-'))
  const { certPath, keyPath } = generateSelfSignedCert(tempDir)
  const requests: RecordedRequest[] = []
  const store = new Map<string, { body: Buffer; contentType: string }>([
    [
      '/nix-cache-info',
      {
        body: Buffer.from('StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 40\n'),
        contentType: 'text/x-nix-cache-info',
      },
    ],
    [
      '/existing00000000000000000000000000.narinfo',
      {
        body: Buffer.from('StorePath: /nix/store/existing00000000000000000000000000-demo\n'),
        contentType: 'text/x-nix-narinfo',
      },
    ],
  ])

  const server = https.createServer(
    {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
    },
    (req, res) => {
      void (async function handleRequest() {
        const body = await readStreamBuffer(req)
        const method = req.method ?? 'GET'
        const url = req.url ?? '/'
        requests.push({ body, headers: req.headers, method, url })

        if (url === '/error/401' || url === '/error/403' || url === '/error/500') {
          const status = Number(url.slice('/error/'.length))
          const reflected = `upstream error ${status}: id=${String(req.headers['cf-access-client-id'])} secret=${String(req.headers['cf-access-client-secret'])}`
          res.writeHead(status, {
            'CF-Access-Client-Secret': String(req.headers['cf-access-client-secret'] ?? ''),
            'Content-Length': String(Buffer.byteLength(reflected)),
            'Content-Type': 'text/plain',
            'Set-Cookie': 'session=mock-upstream-cookie',
          })
          res.end(reflected)
          return
        }

        if (method === 'PUT') {
          store.set(url, {
            body,
            contentType: req.headers['content-type'] ?? 'application/octet-stream',
          })
          res.writeHead(200, { 'Content-Length': '0' })
          res.end()
          return
        }

        const entry = store.get(url)
        if (!entry) {
          res.writeHead(404, { 'Content-Length': '0' })
          res.end()
          return
        }

        res.writeHead(200, {
          'Content-Length': String(entry.body.length),
          'Content-Type': entry.contentType,
        })
        if (method === 'HEAD') {
          res.end()
          return
        }
        res.end(entry.body)
      })()
    },
  )

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const address = server.address()
  if (!(address instanceof Object)) {
    throw new TypeError('Expected mock HTTPS server to bind to a TCP port')
  }

  return {
    certPath,
    close: async () => {
      server.close()
      await once(server, 'close')
      rmSync(tempDir, { force: true, recursive: true })
    },
    port: address.port,
    requests,
    tempDir,
  }
}

const waitForFile = async (filePath: string, maxAttempts: number): Promise<string> => {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const stats = statSync(filePath)
      if (stats.size > 0) {
        return readFileSync(filePath, 'utf-8').trim()
      }
    } catch {
      // Wait for proxy to atomically write the ready file.
    }
    await delay(25)
  }
  throw new Error(`Timed out waiting for ready file: ${filePath}`)
}

const startProxy = async (envOverrides: Record<string, string>, readyDir: string): Promise<ProxyProcessContext> => {
  const readyFile = path.join(readyDir, `port-${randomBytes(4).toString('hex')}`)
  const proc = spawn('python3', [PROXY_SCRIPT, '--ready-file', readyFile], {
    env: {
      ...process.env,
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stdoutBuf = ''
  let stderrBuf = ''
  proc.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf-8')
  })
  proc.stderr.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf-8')
  })

  const portStr = await waitForFile(readyFile, 200)
  const port = Number(portStr)

  return {
    port,
    proc,
    stderr: () => stderrBuf,
    stdout: () => stdoutBuf,
    stop: async () => {
      if (Number.isInteger(proc.exitCode)) {
        return proc.exitCode
      }
      const exitPromise = once(proc, 'exit')
      proc.kill('SIGTERM')
      const exitArgs: unknown[] = await exitPromise
      const [code] = exitArgs
      return Number.isInteger(code) ? Number(code) : null
    },
  }
}

const sendHttpRequest = async (options: {
  body?: Buffer
  headers?: http.OutgoingHttpHeaders
  method: string
  path: string
  port: number
}): Promise<{ body: Buffer; headers: http.IncomingHttpHeaders; status: number }> => {
  const req = http.request({
    headers: options.headers,
    host: '127.0.0.1',
    method: options.method,
    path: options.path,
    port: options.port,
  })
  const responsePromise = once(req, 'response')
  if (options.body) {
    req.end(options.body)
  } else {
    req.end()
  }
  const responseArgs: unknown[] = await responsePromise
  const [res] = responseArgs
  if (!(res instanceof http.IncomingMessage)) {
    throw new TypeError('Expected HTTP IncomingMessage response')
  }
  const body = await readStreamBuffer(res)
  return {
    body,
    headers: res.headers,
    status: res.statusCode ?? 0,
  }
}

const sendRawExpectContinuePut = async (
  port: number,
  reqPath: string,
  payload: Buffer,
): Promise<{
  got100Continue: boolean
  rawResponseHead: string
  statusCode: number
}> => {
  const socket = net.createConnection({ host: '127.0.0.1', port })
  let buffer = Buffer.alloc(0)
  let got100Continue = false
  let sentBody = false

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    if (!got100Continue) {
      const text = buffer.toString('latin1')
      const marker = text.indexOf('\r\n\r\n')
      if (marker !== -1) {
        const firstHead = text.slice(0, marker)
        if (firstHead.startsWith('HTTP/1.1 100')) {
          got100Continue = true
          buffer = buffer.subarray(marker + 4)
          if (!sentBody) {
            sentBody = true
            socket.write(payload)
          }
        }
      }
    }
  })

  await once(socket, 'connect')
  const headers = [
    `PUT ${reqPath} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Content-Type: application/x-nix-nar',
    `Content-Length: ${payload.length}`,
    'Expect: 100-continue',
    'Connection: close',
    '',
    '',
  ].join('\r\n')
  socket.write(headers)
  await once(socket, 'end')

  const text = buffer.toString('latin1')
  const headEnd = text.indexOf('\r\n\r\n')
  const rawResponseHead = headEnd === -1 ? text : text.slice(0, headEnd)
  const statusMatch = /^HTTP\/1\.1\s+(?<status>\d{3})/u.exec(rawResponseHead)
  return {
    got100Continue,
    rawResponseHead,
    statusCode: Number(statusMatch?.groups?.status ?? '0'),
  }
}

describe('publish-nix-cache loopback proxy', () => {
  let upstream: MockServerContext
  let proxy: ProxyProcessContext

  beforeAll(async () => {
    upstream = await startMockUpstream()
    proxy = await startProxy(
      {
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        NIX_CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        SSL_CERT_FILE: upstream.certPath,
      },
      upstream.tempDir,
    )
  })

  afterAll(async () => {
    await proxy.stop()
    await upstream.close()
  })

  it('forwards GET /nix-cache-info and injects Cloudflare Access headers', async () => {
    const res = await sendHttpRequest({
      headers: {
        'CF-Access-Client-Id': 'spoofed-id',
        'CF-Access-Client-Secret': 'spoofed-secret',
      },
      method: 'GET',
      path: '/nix-cache-info',
      port: proxy.port,
    })

    expect(res.status).toBe(200)
    expect(res.body.toString('utf-8')).toContain('StoreDir: /nix/store')

    const last = upstream.requests.at(-1)
    expect(last?.method).toBe('GET')
    expect(last?.url).toBe('/nix-cache-info')
    expect(last?.headers['cf-access-client-id']).toBe(TEST_CLIENT_ID)
    expect(last?.headers['cf-access-client-secret']).toBe(TEST_CLIENT_SECRET)
  })

  it('forwards HEAD /<hash>.narinfo for 200 and 404 with 0 body bytes', async () => {
    const existing = await sendHttpRequest({
      method: 'HEAD',
      path: '/existing00000000000000000000000000.narinfo',
      port: proxy.port,
    })
    expect(existing.status).toBe(200)
    expect(Number(existing.headers['content-length'])).toBeGreaterThan(0)
    expect(existing.body.length).toBe(0)

    const missing = await sendHttpRequest({
      method: 'HEAD',
      path: '/missing000000000000000000000000000.narinfo',
      port: proxy.port,
    })
    expect(missing.status).toBe(404)
    expect(missing.body.length).toBe(0)
  })

  it('handles PUT /nar/<file> > 1 KiB with Expect: 100-continue and streams exact Content-Length', async () => {
    const payload = randomBytes(192 * 1024 + 37)
    const expectedHash = createHash('sha256').update(payload).digest('hex')
    const narPath = '/nar/test-large-archive.nar.zst'

    const result = await sendRawExpectContinuePut(proxy.port, narPath, payload)
    expect(result.got100Continue).toBe(true)
    expect(result.statusCode).toBe(200)

    const uploaded = upstream.requests.at(-1)
    expect(uploaded?.method).toBe('PUT')
    expect(uploaded?.url).toBe(narPath)
    expect(uploaded?.headers['content-length']).toBe(String(payload.length))
    expect(uploaded?.headers['cf-access-client-id']).toBe(TEST_CLIENT_ID)
    expect(uploaded?.headers['cf-access-client-secret']).toBe(TEST_CLIENT_SECRET)
    expect(
      createHash('sha256')
        .update(uploaded?.body ?? Buffer.alloc(0))
        .digest('hex'),
    ).toBe(expectedHash)
  })

  it('forwards PUT /<hash>.narinfo and subsequent GET retrieves uploaded content', async () => {
    const narinfo = Buffer.from(
      'StorePath: /nix/store/uploaded0000000000000000000000000-app\nURL: nar/test-large-archive.nar.zst\nCompression: zstd\n',
    )
    const narinfoPath = '/uploaded0000000000000000000000000.narinfo'

    const putRes = await sendHttpRequest({
      body: narinfo,
      headers: {
        'Content-Length': String(narinfo.length),
        'Content-Type': 'text/x-nix-narinfo',
      },
      method: 'PUT',
      path: narinfoPath,
      port: proxy.port,
    })
    expect(putRes.status).toBe(200)

    const getRes = await sendHttpRequest({
      method: 'GET',
      path: narinfoPath,
      port: proxy.port,
    })
    expect(getRes.status).toBe(200)
    expect(getRes.body.equals(narinfo)).toBe(true)
  })

  it('rejects disallowed HTTP methods with 405 Method Not Allowed', async () => {
    for (const method of ['POST', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = await sendHttpRequest({
        method,
        path: '/nix-cache-info',
        port: proxy.port,
      })
      expect(res.status).toBe(405)
      expect(res.headers.allow).toBe('GET, HEAD, PUT')
      expect(res.body.length).toBe(0)
    }
  })

  it('does not leak secrets on upstream 401, 403, or 500 errors', async () => {
    for (const status of [401, 403, 500]) {
      const res = await sendHttpRequest({
        method: 'GET',
        path: `/error/${status}`,
        port: proxy.port,
      })
      expect(res.status).toBe(status)
      expect(res.body.length).toBe(0)
      const combinedHeaders = JSON.stringify(res.headers)
      expect(combinedHeaders).not.toContain(TEST_CLIENT_SECRET)
      expect(combinedHeaders).not.toContain(TEST_CLIENT_ID)
      expect(res.headers['set-cookie']).toBeUndefined()
    }

    expect(proxy.stdout()).not.toContain(TEST_CLIENT_SECRET)
    expect(proxy.stderr()).not.toContain(TEST_CLIENT_SECRET)
    expect(proxy.stdout()).not.toContain(TEST_CLIENT_ID)
    expect(proxy.stderr()).not.toContain(TEST_CLIENT_ID)
  })

  it('rejects invalid cache-url values at startup without leaking credentials', () => {
    const invalidUrls = [
      '',
      'http://nix-cache-ci.totto2727.dev',
      'https://',
      'https://user:pass@nix-cache-ci.totto2727.dev',
      'https://nix-cache-ci.totto2727.dev?compression=zstd',
      'https://nix-cache-ci.totto2727.dev#frag',
      'https://nix-cache-ci.totto2727.dev\r\nX-Injected: 1',
    ]

    const script = [
      'import contextlib, importlib.util, io, json, os, sys',
      'spec = importlib.util.spec_from_file_location("publish_nix_cache_proxy_invalid", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'data = json.load(sys.stdin)',
      'client_id = data["clientId"]',
      'client_secret = data["clientSecret"]',
      'orig_env = dict(os.environ)',
      'for invalid_url in data["urls"]:',
      '    out_buf = io.StringIO()',
      '    err_buf = io.StringIO()',
      '    try:',
      '        os.environ.clear()',
      '        os.environ.update(orig_env)',
      '        os.environ["CF_ACCESS_CLIENT_ID"] = client_id',
      '        os.environ["CF_ACCESS_CLIENT_SECRET"] = client_secret',
      '        os.environ["NIX_CACHE_URL"] = invalid_url',
      '        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):',
      '            rc = mod.main([])',
      '    finally:',
      '        os.environ.clear()',
      '        os.environ.update(orig_env)',
      '    out = out_buf.getvalue()',
      '    err = err_buf.getvalue()',
      '    assert rc == 1, f"expected exit 1 for {invalid_url!r}, got {rc}"',
      '    assert "::error::" in err, f"missing ::error:: for {invalid_url!r}"',
      '    assert client_secret not in out and client_secret not in err, f"leaked secret for {invalid_url!r}"',
      '    assert client_id not in out and client_id not in err, f"leaked client id for {invalid_url!r}"',
    ].join('\n')

    const result = spawnSync('python3', ['-c', script, PROXY_SCRIPT], {
      encoding: 'utf-8',
      input: JSON.stringify({
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        urls: invalidUrls,
      }),
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })

  it('exits 1 without leaking credentials via CLI for invalid cache-url values', async () => {
    const cliUrls = ['http://nix-cache-ci.totto2727.dev', 'https://nix-cache-ci.totto2727.dev\r\nX-Injected: 1']

    for (const invalidUrl of cliUrls) {
      const proc = spawn('python3', [PROXY_SCRIPT], {
        env: {
          ...process.env,
          CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
          CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
          NIX_CACHE_URL: invalidUrl,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      proc.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf-8')
      })
      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf-8')
      })
      const exitArgs: unknown[] = await once(proc, 'exit')

      expect(exitArgs[0]).toBe(1)
      expect(stderr).toContain('::error::')
      expect(stdout).not.toContain(TEST_CLIENT_SECRET)
      expect(stderr).not.toContain(TEST_CLIENT_SECRET)
      expect(stdout).not.toContain(TEST_CLIENT_ID)
      expect(stderr).not.toContain(TEST_CLIENT_ID)
    }
  })

  it('streams chunked PUT requests and handles concurrent uploads', async () => {
    const chunkedPayload = randomBytes(96 * 1024 + 13)
    const expectedHash = createHash('sha256').update(chunkedPayload).digest('hex')
    const chunkedPath = '/nar/chunked-upload.nar.zst'

    const chunkedRes = await sendHttpRequest({
      body: chunkedPayload,
      headers: {
        'Content-Type': 'application/x-nix-nar',
        'Transfer-Encoding': 'chunked',
      },
      method: 'PUT',
      path: chunkedPath,
      port: proxy.port,
    })
    expect(chunkedRes.status).toBe(200)

    const uploadedChunked = upstream.requests.find((r) => r.method === 'PUT' && r.url === chunkedPath)
    expect(uploadedChunked).toBeDefined()
    expect(
      createHash('sha256')
        .update(uploadedChunked?.body ?? Buffer.alloc(0))
        .digest('hex'),
    ).toBe(expectedHash)

    const concurrentResults = await Promise.all(
      Array.from({ length: 6 }, (_, index) => {
        const body = randomBytes(4096)
        return sendHttpRequest({
          body,
          headers: { 'Content-Length': String(body.length) },
          method: 'PUT',
          path: `/nar/concurrent-${index}.nar.zst`,
          port: proxy.port,
        })
      }),
    )
    for (const res of concurrentResults) {
      expect(res.status).toBe(200)
    }
  })

  it('binds ProxyServer without calling socket.getfqdn', () => {
    const script = [
      'import importlib.util, socket, ssl, sys',
      'def fail_getfqdn(*args, **kwargs):',
      '    raise AssertionError("socket.getfqdn must not be called")',
      'socket.getfqdn = fail_getfqdn',
      'spec = importlib.util.spec_from_file_location("proxy_mod", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'cfg = mod.ProxyConfig(host="example.com", port=443, base_path="", client_id="id", client_secret="sec", ssl_context=ssl.create_default_context())',
      'srv = mod.ProxyServer(("127.0.0.1", 0), cfg)',
      'try:',
      '    assert srv.server_name == "127.0.0.1", srv.server_name',
      '    assert srv.server_port > 0, srv.server_port',
      'finally:',
      '    srv.server_close()',
    ].join('\n')
    execFileSync('python3', ['-c', script, PROXY_SCRIPT], { stdio: 'pipe' })
  })

  it('shuts down cleanly on SIGTERM', async () => {
    const ephemeral = await startProxy(
      {
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        NIX_CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        SSL_CERT_FILE: upstream.certPath,
      },
      upstream.tempDir,
    )

    const exitCode = await ephemeral.stop()
    expect(exitCode).toBe(0)
  })
})
