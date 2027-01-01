import { execFileSync, spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
const CONFIGURE_SCRIPT = path.join(ACTION_DIR, 'configure-cache.py')

const TEST_CLIENT_ID = 'cf-read-test-client-id-0001.access'
const TEST_CLIENT_SECRET = 'cf-read-test-super-secret-token-value-987654321'
const TEST_PUBLIC_KEY = 'nix-cache-api.totto2727.dev-1:bco+oOXwgurv+5TXGTPIav32rzxlDYyr6Xa5tCUurJM='
const LARGE_NAR_PAYLOAD = randomBytes(192 * 1024 + 37)
const LARGE_NAR_SHA256 = createHash('sha256').update(LARGE_NAR_PAYLOAD).digest('hex')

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

interface CommandResult {
  code: number | null
  stderr: string
  stdout: string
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
  const tempDir = mkdtempSync(path.join(tmpdir(), 'setup-nix-read-proxy-test-'))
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
      '/prefixed/nix-cache-info',
      {
        body: Buffer.from('StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n'),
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
    [
      '/nar/large-archive.nar.zst',
      {
        body: LARGE_NAR_PAYLOAD,
        contentType: 'application/x-nix-nar',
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
            Authorization: 'Bearer mock-upstream-token',
            'CF-Access-Client-Id': String(req.headers['cf-access-client-id'] ?? ''),
            'CF-Access-Client-Secret': String(req.headers['cf-access-client-secret'] ?? ''),
            'CF-Access-Jwt-Assertion': 'mock-jwt-assertion',
            'Content-Length': String(Buffer.byteLength(reflected)),
            'Content-Type': 'text/plain',
            'Set-Cookie': 'session=mock-upstream-cookie',
          })
          res.end(reflected)
          return
        }

        if (url === '/chunked') {
          res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Transfer-Encoding': 'chunked',
          })
          if (method === 'HEAD') {
            res.end()
            return
          }
          res.write('chunk-one-')
          res.write('chunk-two-')
          res.end('chunk-three')
          return
        }

        const entry = store.get(url)
        if (!entry) {
          res.writeHead(404, { 'Content-Length': '0' })
          res.end()
          return
        }

        res.writeHead(200, {
          'CF-Access-Jwt-Assertion': 'mock-jwt-assertion',
          'Content-Length': String(entry.body.length),
          'Content-Type': entry.contentType,
          'Set-Cookie': 'session=mock-upstream-cookie',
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

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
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
    got100Continue: text.startsWith('HTTP/1.1 100'),
    rawResponseHead,
    statusCode: Number(statusMatch?.groups?.status ?? '0'),
  }
}

const CLEARED_ENV_KEYS = [
  'CACHE_PUBLIC_KEY',
  'CACHE_URL',
  'CF_ACCESS_CLIENT_ID',
  'CF_ACCESS_CLIENT_SECRET',
  'NIX_SSL_CERT_FILE',
  'NIX_USER_CONF_FILES',
  'SSL_CERT_FILE',
  'XDG_CONFIG_HOME',
] as const

const runPythonScript = async (
  scriptPath: string,
  env: Record<string, string>,
  clearDefaults = false,
): Promise<CommandResult> => {
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  if (clearDefaults) {
    for (const key of CLEARED_ENV_KEYS) {
      Reflect.deleteProperty(childEnv, key)
    }
  }
  Object.assign(childEnv, env)
  const proc = spawn('python3', [scriptPath], {
    env: childEnv,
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
  const [code] = exitArgs
  return {
    code: Number.isInteger(code) ? Number(code) : null,
    stderr,
    stdout,
  }
}

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const stopPidAndWait = async (pid: number): Promise<void> => {
  if (!isProcessAlive(pid)) {
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!isProcessAlive(pid)) {
      return
    }
    await delay(25)
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already exited.
  }
}

describe('setup-nix read-only loopback proxy', () => {
  let upstream: MockServerContext
  let proxy: ProxyProcessContext

  beforeAll(async () => {
    upstream = await startMockUpstream()
    proxy = await startProxy(
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        SSL_CERT_FILE: upstream.certPath,
      },
      upstream.tempDir,
    )
  })

  afterAll(async () => {
    await proxy.stop()
    await upstream.close()
  })

  it('forwards GET requests, injects Access headers, and strips spoofed or sensitive headers', async () => {
    const res = await sendHttpRequest({
      headers: {
        Authorization: 'Basic c3Bvb2ZlZDpzdG9sZW4=',
        'CF-Access-Client-Id': 'spoofed-id',
        'CF-Access-Client-Secret': 'spoofed-secret',
        'CF-Access-Custom-Header': 'spoofed-custom',
        'CF-Access-Jwt-Assertion': 'spoofed-jwt',
        Connection: 'keep-alive, X-Hop-By-Hop',
        'X-Hop-By-Hop': 'should-be-stripped',
      },
      method: 'GET',
      path: '/nix-cache-info',
      port: proxy.port,
    })

    expect(res.status).toBe(200)
    expect(res.body.toString('utf-8')).toContain('StoreDir: /nix/store')
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(res.headers['cf-access-jwt-assertion']).toBeUndefined()

    const last = upstream.requests.at(-1)
    expect(last?.method).toBe('GET')
    expect(last?.url).toBe('/nix-cache-info')
    expect(last?.headers['cf-access-client-id']).toBe(TEST_CLIENT_ID)
    expect(last?.headers['cf-access-client-secret']).toBe(TEST_CLIENT_SECRET)
    expect(last?.headers.authorization).toBeUndefined()
    expect(last?.headers['cf-access-jwt-assertion']).toBeUndefined()
    expect(last?.headers['cf-access-custom-header']).toBeUndefined()
    expect(last?.headers['x-hop-by-hop']).toBeUndefined()
  })

  it('streams large NAR payloads, chunked responses, base_path URLs, and concurrent GET requests', async () => {
    const narRes = await sendHttpRequest({
      method: 'GET',
      path: '/nar/large-archive.nar.zst',
      port: proxy.port,
    })
    expect(narRes.status).toBe(200)
    expect(createHash('sha256').update(narRes.body).digest('hex')).toBe(LARGE_NAR_SHA256)

    const chunkedRes = await sendHttpRequest({
      method: 'GET',
      path: '/chunked',
      port: proxy.port,
    })
    expect(chunkedRes.status).toBe(200)
    expect(chunkedRes.body.toString('utf-8')).toBe('chunk-one-chunk-two-chunk-three')

    const concurrent = await Promise.all(
      Array.from({ length: 16 }, () =>
        sendHttpRequest({
          method: 'GET',
          path: '/existing00000000000000000000000000.narinfo',
          port: proxy.port,
        }),
      ),
    )
    for (const res of concurrent) {
      expect(res.status).toBe(200)
      expect(res.body.toString('utf-8')).toContain('StorePath:')
    }

    const prefixedProxy = await startProxy(
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}/prefixed`,
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        SSL_CERT_FILE: upstream.certPath,
      },
      upstream.tempDir,
    )
    try {
      const prefixedRes = await sendHttpRequest({
        method: 'GET',
        path: '/nix-cache-info',
        port: prefixedProxy.port,
      })
      expect(prefixedRes.status).toBe(200)
      expect(prefixedRes.body.toString('utf-8')).toContain('Priority: 41')
    } finally {
      await prefixedProxy.stop()
    }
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
    expect(upstream.requests.at(-1)?.headers['cf-access-client-id']).toBe(TEST_CLIENT_ID)
    expect(upstream.requests.at(-1)?.headers['cf-access-client-secret']).toBe(TEST_CLIENT_SECRET)

    const missing = await sendHttpRequest({
      method: 'HEAD',
      path: '/missing000000000000000000000000000.narinfo',
      port: proxy.port,
    })
    expect(missing.status).toBe(404)
    expect(missing.body.length).toBe(0)
  })

  it('rejects PUT, POST, DELETE, PATCH, and OPTIONS locally with 405 and zero upstream requests', async () => {
    const beforeCount = upstream.requests.length

    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS']) {
      const body = method === 'PUT' ? Buffer.from('should-not-upload') : undefined
      const res = await sendHttpRequest({
        body,
        headers: body ? { 'Content-Length': String(body.length) } : undefined,
        method,
        path: '/nix-cache-info',
        port: proxy.port,
      })
      expect(res.status).toBe(405)
      expect(res.headers.allow).toBe('GET, HEAD')
      expect(res.body.length).toBe(0)
    }

    const expectResult = await sendRawExpectContinuePut(
      proxy.port,
      '/nar/blocked.nar.zst',
      Buffer.from('blocked-payload'),
    )
    expect(expectResult.got100Continue).toBe(false)
    expect(expectResult.statusCode).toBe(405)
    expect(expectResult.rawResponseHead).toContain('Allow: GET, HEAD')

    expect(upstream.requests.length).toBe(beforeCount)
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
      expect(res.headers.authorization).toBeUndefined()
      expect(res.headers['cf-access-jwt-assertion']).toBeUndefined()
      expect(res.headers['set-cookie']).toBeUndefined()
    }

    expect(proxy.stdout()).not.toContain(TEST_CLIENT_SECRET)
    expect(proxy.stderr()).not.toContain(TEST_CLIENT_SECRET)
    expect(proxy.stdout()).not.toContain(TEST_CLIENT_ID)
    expect(proxy.stderr()).not.toContain(TEST_CLIENT_ID)
  })

  it('skips socket.getfqdn, sets request_queue_size >= 128, and passes explicit HTTPSConnection timeout', () => {
    const script = [
      'import importlib.util, inspect, socket, ssl, sys',
      'def fail_getfqdn(*args, **kwargs):',
      '    raise AssertionError("socket.getfqdn must not be called")',
      'socket.getfqdn = fail_getfqdn',
      'spec = importlib.util.spec_from_file_location("setup_nix_proxy_mod", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'cfg = mod.ProxyConfig(host="example.com", port=443, base_path="", client_id="id", client_secret="sec", ssl_context=ssl.create_default_context())',
      'assert cfg.timeout > 0, cfg.timeout',
      'srv = mod.ProxyServer(("127.0.0.1", 0), cfg)',
      'try:',
      '    assert srv.server_name == "127.0.0.1", srv.server_name',
      '    assert srv.server_port > 0, srv.server_port',
      '    assert srv.request_queue_size >= 128, srv.request_queue_size',
      'finally:',
      '    srv.server_close()',
      'src = inspect.getsource(mod.ProxyHandler._forward)',
      'assert "timeout=config.timeout" in src',
    ].join('\n')
    execFileSync('python3', ['-c', script, PROXY_SCRIPT], { stdio: 'pipe' })
  })

  it('resolves NIX_SSL_CERT_FILE and falls back to /etc/ssl/cert.pem when default store is empty', async () => {
    const nixCertProxy = await startProxy(
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        NIX_SSL_CERT_FILE: upstream.certPath,
        SSL_CERT_FILE: '',
      },
      upstream.tempDir,
    )
    try {
      const res = await sendHttpRequest({
        method: 'GET',
        path: '/nix-cache-info',
        port: nixCertProxy.port,
      })
      expect(res.status).toBe(200)
    } finally {
      await nixCertProxy.stop()
    }

    const fallbackScript = [
      'import importlib.util, pathlib, ssl, sys',
      'spec = importlib.util.spec_from_file_location("setup_nix_proxy_ssl", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'loaded = []',
      'class FakeContext:',
      '    def cert_store_stats(self):',
      '        return {"x509_ca": 0}',
      '    def load_verify_locations(self, cafile=None):',
      '        loaded.append(cafile)',
      'ssl.create_default_context = lambda cafile=None: FakeContext()',
      'mod.FALLBACK_CA_BUNDLE = pathlib.Path(sys.argv[2])',
      'mod.build_ssl_context({})',
      'assert loaded == [sys.argv[2]], loaded',
    ].join('\n')
    execFileSync('python3', ['-c', fallbackScript, PROXY_SCRIPT, upstream.certPath], { stdio: 'pipe' })
  })

  it('rejects invalid CACHE_URL and CTL credentials at proxy startup without leaking secrets', () => {
    const invalidEnvs: Record<string, string>[] = [
      { CACHE_URL: '' },
      { CACHE_URL: 'http://nix-cache-ci-read.totto2727.dev' },
      { CACHE_URL: 'https://' },
      { CACHE_URL: 'https://user:pass@nix-cache-ci-read.totto2727.dev' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev?priority=50' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev#frag' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev\r\nX-Injected: 1' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev:99999' },
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_ID: `${TEST_CLIENT_ID}\n`,
      },
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_SECRET: `${TEST_CLIENT_SECRET}\r`,
      },
    ]

    const script = [
      'import contextlib, importlib.util, io, json, os, sys',
      'spec = importlib.util.spec_from_file_location("setup_nix_proxy_invalid", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'data = json.load(sys.stdin)',
      'client_id = data["clientId"]',
      'client_secret = data["clientSecret"]',
      'orig_env = dict(os.environ)',
      'for override in data["cases"]:',
      '    out_buf = io.StringIO()',
      '    err_buf = io.StringIO()',
      '    try:',
      '        os.environ.clear()',
      '        os.environ.update(orig_env)',
      '        os.environ["CF_ACCESS_CLIENT_ID"] = client_id',
      '        os.environ["CF_ACCESS_CLIENT_SECRET"] = client_secret',
      '        os.environ.update(override)',
      '        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):',
      '            rc = mod.main([])',
      '    finally:',
      '        os.environ.clear()',
      '        os.environ.update(orig_env)',
      '    out = out_buf.getvalue()',
      '    err = err_buf.getvalue()',
      '    assert rc == 1, f"expected exit 1 for {override!r}, got {rc}"',
      '    assert "::error::" in err, f"missing ::error:: for {override!r}"',
      '    assert client_secret not in out and client_secret not in err, f"leaked secret for {override!r}"',
      '    assert client_id not in out and client_id not in err, f"leaked client id for {override!r}"',
    ].join('\n')

    const result = spawnSync('python3', ['-c', script, PROXY_SCRIPT], {
      encoding: 'utf-8',
      input: JSON.stringify({
        cases: invalidEnvs,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
      }),
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })

  it('exits 1 without leaking secrets via CLI for invalid proxy startup env', async () => {
    const cliCases: Record<string, string>[] = [
      { CACHE_URL: 'http://nix-cache-ci-read.totto2727.dev' },
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_SECRET: `${TEST_CLIENT_SECRET}\r`,
      },
    ]

    for (const override of cliCases) {
      const result = await runPythonScript(PROXY_SCRIPT, {
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        ...override,
      })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('::error::')
      expect(result.stdout).not.toContain(TEST_CLIENT_SECRET)
      expect(result.stderr).not.toContain(TEST_CLIENT_SECRET)
      expect(result.stdout).not.toContain(TEST_CLIENT_ID)
      expect(result.stderr).not.toContain(TEST_CLIENT_ID)
    }
  })

  it('ignores SIGHUP and shuts down cleanly on SIGTERM', async () => {
    const ephemeral = await startProxy(
      {
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        SSL_CERT_FILE: upstream.certPath,
      },
      upstream.tempDir,
    )
    ephemeral.proc.kill('SIGHUP')
    await delay(100)

    const res = await sendHttpRequest({
      method: 'GET',
      path: '/nix-cache-info',
      port: ephemeral.port,
    })
    expect(res.status).toBe(200)

    const exitCode = await ephemeral.stop()
    expect(exitCode).toBe(0)
  })
})

describe('setup-nix configure-cache.py', () => {
  let upstream: MockServerContext
  let workDir: string

  beforeAll(async () => {
    upstream = await startMockUpstream()
    workDir = mkdtempSync(path.join(tmpdir(), 'setup-nix-configure-test-'))
  })

  afterAll(async () => {
    rmSync(workDir, { force: true, recursive: true })
    await upstream.close()
  })

  it('performs a clean no-op when both credentials are empty', async () => {
    const caseDir = mkdtempSync(path.join(workDir, 'noop-'))
    const runnerTemp = path.join(caseDir, 'runner-temp')
    const homeDir = path.join(caseDir, 'home')
    mkdirSync(runnerTemp)
    mkdirSync(homeDir)

    const result = await runPythonScript(
      CONFIGURE_SCRIPT,
      {
        CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
        CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: '',
        HOME: homeDir,
        RUNNER_TEMP: runnerTemp,
      },
      true,
    )

    expect(result.code).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
    expect(readdirSync(runnerTemp)).toEqual([])
    expect(readdirSync(homeDir)).not.toContain('.config')
  })

  it('fails closed when only one credential is set without echoing secrets', async () => {
    const partialCases: Record<string, string>[] = [
      { CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID, CF_ACCESS_CLIENT_SECRET: '' },
      { CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET },
    ]

    for (const creds of partialCases) {
      const caseDir = mkdtempSync(path.join(workDir, 'partial-'))
      const runnerTemp = path.join(caseDir, 'runner-temp')
      const homeDir = path.join(caseDir, 'home')
      mkdirSync(runnerTemp)
      mkdirSync(homeDir)

      const result = await runPythonScript(
        CONFIGURE_SCRIPT,
        {
          CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
          CACHE_URL: `https://127.0.0.1:${upstream.port}`,
          HOME: homeDir,
          RUNNER_TEMP: runnerTemp,
          SSL_CERT_FILE: upstream.certPath,
          ...creds,
        },
        true,
      )

      expect(result.code).toBe(1)
      expect(result.stderr).toContain('::error::')
      expect(result.stdout).not.toContain(TEST_CLIENT_ID)
      expect(result.stderr).not.toContain(TEST_CLIENT_ID)
      expect(result.stdout).not.toContain(TEST_CLIENT_SECRET)
      expect(result.stderr).not.toContain(TEST_CLIENT_SECRET)
      expect(readdirSync(runnerTemp)).toEqual([])
      expect(readdirSync(homeDir)).not.toContain('.config')
    }
  })

  it('rejects invalid CACHE_URL, CACHE_PUBLIC_KEY, and CTL credentials without leaking secrets', () => {
    const invalidCases: Record<string, string>[] = [
      { CACHE_URL: 'http://nix-cache-ci-read.totto2727.dev' },
      { CACHE_URL: '' },
      { CACHE_URL: 'https://user:pass@nix-cache-ci-read.totto2727.dev' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev?foo=bar' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev#frag' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev ' },
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev\nextra-substituters = evil' },
      { CACHE_PUBLIC_KEY: '' },
      { CACHE_PUBLIC_KEY: 'no-colon-separator' },
      { CACHE_PUBLIC_KEY: ':bco+oOXw' },
      { CACHE_PUBLIC_KEY: 'name:' },
      { CACHE_PUBLIC_KEY: 'name:not!valid!base64' },
      { CACHE_PUBLIC_KEY: `${TEST_PUBLIC_KEY} ` },
      { CACHE_PUBLIC_KEY: `${TEST_PUBLIC_KEY}\nextra-trusted-users = *` },
      { CF_ACCESS_CLIENT_ID: `${TEST_CLIENT_ID}\n` },
      { CF_ACCESS_CLIENT_SECRET: `${TEST_CLIENT_SECRET}\r` },
    ]

    const script = [
      'import contextlib, importlib.util, io, json, os, sys, tempfile',
      'spec = importlib.util.spec_from_file_location("setup_nix_configure_invalid", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'data = json.load(sys.stdin)',
      'base_env = data["baseEnv"]',
      'client_id = data["clientId"]',
      'client_secret = data["clientSecret"]',
      'work_dir = data["workDir"]',
      'orig_env = dict(os.environ)',
      'for override in data["cases"]:',
      '    case_dir = tempfile.mkdtemp(prefix="invalid-", dir=work_dir)',
      '    runner_temp = os.path.join(case_dir, "runner-temp")',
      '    home_dir = os.path.join(case_dir, "home")',
      '    os.mkdir(runner_temp)',
      '    os.mkdir(home_dir)',
      '    out_buf = io.StringIO()',
      '    err_buf = io.StringIO()',
      '    try:',
      '        os.environ.clear()',
      '        os.environ.update(orig_env)',
      '        os.environ.pop("NIX_USER_CONF_FILES", None)',
      '        os.environ.pop("XDG_CONFIG_HOME", None)',
      '        os.environ.update(base_env)',
      '        os.environ["HOME"] = home_dir',
      '        os.environ["RUNNER_TEMP"] = runner_temp',
      '        os.environ.update(override)',
      '        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):',
      '            rc = mod.main()',
      '    finally:',
      '        os.environ.clear()',
      '        os.environ.update(orig_env)',
      '    out = out_buf.getvalue()',
      '    err = err_buf.getvalue()',
      '    assert rc == 1, f"expected exit 1 for {override!r}, got {rc}"',
      '    assert "::error::" in err, f"missing ::error:: for {override!r}"',
      '    assert client_id not in out and client_id not in err, f"leaked client id for {override!r}"',
      '    assert client_secret not in out and client_secret not in err, f"leaked secret for {override!r}"',
      '    assert os.listdir(runner_temp) == [], f"runner_temp not empty for {override!r}"',
      '    assert ".config" not in os.listdir(home_dir), f".config created for {override!r}"',
    ].join('\n')

    const result = spawnSync('python3', ['-c', script, CONFIGURE_SCRIPT], {
      encoding: 'utf-8',
      input: JSON.stringify({
        baseEnv: {
          CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
          CACHE_URL: `https://127.0.0.1:${upstream.port}`,
          CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
          CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
          SSL_CERT_FILE: upstream.certPath,
        },
        cases: invalidCases,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        workDir,
      }),
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })

  it('exits 1 without leaking secrets or touching disk via CLI for invalid configure-cache inputs', async () => {
    const cliCases: Record<string, string>[] = [
      { CACHE_URL: 'https://nix-cache-ci-read.totto2727.dev\nextra-substituters = evil' },
      { CACHE_PUBLIC_KEY: `${TEST_PUBLIC_KEY}\nextra-trusted-users = *` },
      { CF_ACCESS_CLIENT_SECRET: `${TEST_CLIENT_SECRET}\r` },
    ]

    for (const override of cliCases) {
      const caseDir = mkdtempSync(path.join(workDir, 'invalid-cli-'))
      const runnerTemp = path.join(caseDir, 'runner-temp')
      const homeDir = path.join(caseDir, 'home')
      mkdirSync(runnerTemp)
      mkdirSync(homeDir)

      const result = await runPythonScript(
        CONFIGURE_SCRIPT,
        {
          CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
          CACHE_URL: `https://127.0.0.1:${upstream.port}`,
          CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
          CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
          HOME: homeDir,
          RUNNER_TEMP: runnerTemp,
          SSL_CERT_FILE: upstream.certPath,
          ...override,
        },
        true,
      )

      expect(result.code).toBe(1)
      expect(result.stderr).toContain('::error::')
      expect(result.stdout).not.toContain(TEST_CLIENT_ID)
      expect(result.stderr).not.toContain(TEST_CLIENT_ID)
      expect(result.stdout).not.toContain(TEST_CLIENT_SECRET)
      expect(result.stderr).not.toContain(TEST_CLIENT_SECRET)
      expect(readdirSync(runnerTemp)).toEqual([])
      expect(readdirSync(homeDir)).not.toContain('.config')
    }
  })

  it.each<{
    env: (caseDir: string) => Record<string, string>
    expectedConf: (caseDir: string) => string
    name: string
    setup?: (caseDir: string) => void
  }>([
    {
      env: (caseDir) => ({
        NIX_USER_CONF_FILES: `${path.join(caseDir, 'first.conf')}:${path.join(caseDir, 'last.conf')}`,
      }),
      expectedConf: (caseDir) => path.join(caseDir, 'last.conf'),
      name: 'NIX_USER_CONF_FILES last entry',
      setup: (caseDir) => {
        writeFileSync(path.join(caseDir, 'last.conf'), 'warn-dirty = false\n')
      },
    },
    {
      env: (caseDir) => ({
        XDG_CONFIG_HOME: path.join(caseDir, 'xdg'),
      }),
      expectedConf: (caseDir) => path.join(caseDir, 'xdg', 'nix', 'nix.conf'),
      name: 'XDG_CONFIG_HOME',
    },
    {
      env: (caseDir) => ({
        HOME: path.join(caseDir, 'home'),
      }),
      expectedConf: (caseDir) => path.join(caseDir, 'home', '.config', 'nix', 'nix.conf'),
      name: 'HOME fallback',
    },
  ])(
    'spawns detached proxy, writes mode-0700 dir/0600 PID without secrets, and resolves nix.conf precedence ($name)',
    async (testCase) => {
      const caseDir = mkdtempSync(path.join(workDir, 'start-'))
      const runnerTemp = path.join(caseDir, 'runner-temp')
      mkdirSync(runnerTemp)
      testCase.setup?.(caseDir)

      let spawnedPid = 0
      try {
        const result = await runPythonScript(
          CONFIGURE_SCRIPT,
          {
            CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
            CACHE_URL: `https://127.0.0.1:${upstream.port}`,
            CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
            CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
            HOME: path.join(caseDir, 'default-home'),
            RUNNER_TEMP: runnerTemp,
            SSL_CERT_FILE: upstream.certPath,
            ...testCase.env(caseDir),
          },
          true,
        )

        expect(result.code, `${testCase.name}: ${result.stderr}`).toBe(0)

        const runtimeDirs = readdirSync(runnerTemp)
        expect(runtimeDirs).toHaveLength(1)
        const runtimeDir = path.join(runnerTemp, runtimeDirs[0] ?? '')
        expect(statSync(runtimeDir).mode % 0o1000).toBe(0o700)

        const pidFile = path.join(runtimeDir, 'proxy.pid')
        expect(statSync(pidFile).mode % 0o1000).toBe(0o600)
        spawnedPid = Number(readFileSync(pidFile, 'utf-8').trim())
        expect(Number.isInteger(spawnedPid) && spawnedPid > 0).toBe(true)

        for (const entry of readdirSync(runtimeDir)) {
          const content = readFileSync(path.join(runtimeDir, entry), 'utf-8')
          expect(content).not.toContain(TEST_CLIENT_ID)
          expect(content).not.toContain(TEST_CLIENT_SECRET)
        }

        const confPath = testCase.expectedConf(caseDir)
        const confContent = readFileSync(confPath, 'utf-8')
        expect(confContent).not.toContain(TEST_CLIENT_ID)
        expect(confContent).not.toContain(TEST_CLIENT_SECRET)
        if (testCase.name === 'NIX_USER_CONF_FILES last entry') {
          expect(confContent).toContain('warn-dirty = false')
        }
        expect(confContent).toContain(`extra-trusted-public-keys = ${TEST_PUBLIC_KEY}`)

        const match = /^extra-substituters = http:\/\/127\.0\.0\.1:(?<port>\d+)$/mu.exec(confContent)
        expect(match?.groups?.port).toBeDefined()
        const port = Number(match?.groups?.port)

        const getRes = await sendHttpRequest({
          method: 'GET',
          path: '/nix-cache-info',
          port,
        })
        expect(getRes.status).toBe(200)
        expect(upstream.requests.at(-1)?.headers['cf-access-client-id']).toBe(TEST_CLIENT_ID)
        expect(upstream.requests.at(-1)?.headers['cf-access-client-secret']).toBe(TEST_CLIENT_SECRET)

        const beforePutCount = upstream.requests.length
        const putRes = await sendHttpRequest({
          body: Buffer.from('blocked'),
          headers: { 'Content-Length': '7' },
          method: 'PUT',
          path: '/nix-cache-info',
          port,
        })
        expect(putRes.status).toBe(405)
        expect(putRes.headers.allow).toBe('GET, HEAD')
        expect(upstream.requests.length).toBe(beforePutCount)
      } finally {
        if (spawnedPid > 0) {
          await stopPidAndWait(spawnedPid)
          expect(isProcessAlive(spawnedPid)).toBe(false)
        }
      }
    },
  )

  it('cleans up spawned proxy and temp directory when nix.conf write fails', async () => {
    const unwritableDir = mkdtempSync(path.join(workDir, 'unwritable-'))
    const runnerTemp1 = path.join(unwritableDir, 'runner-temp')
    const confIsDir = path.join(unwritableDir, 'nix.conf')
    mkdirSync(runnerTemp1)
    mkdirSync(confIsDir)

    const writeFailure = await runPythonScript(
      CONFIGURE_SCRIPT,
      {
        CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        NIX_USER_CONF_FILES: confIsDir,
        RUNNER_TEMP: runnerTemp1,
        SSL_CERT_FILE: upstream.certPath,
      },
      true,
    )
    expect(writeFailure.code).toBe(1)
    expect(writeFailure.stderr).toContain('::error::')
    expect(readdirSync(runnerTemp1)).toEqual([])
  })

  it('cleans up temp directory when proxy exits early', async () => {
    const earlyExitDir = mkdtempSync(path.join(workDir, 'early-exit-'))
    const runnerTemp2 = path.join(earlyExitDir, 'runner-temp')
    const confPath2 = path.join(earlyExitDir, 'nix.conf')
    mkdirSync(runnerTemp2)

    const earlyFailure = await runPythonScript(
      CONFIGURE_SCRIPT,
      {
        CACHE_PUBLIC_KEY: TEST_PUBLIC_KEY,
        CACHE_URL: `https://127.0.0.1:${upstream.port}`,
        CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
        CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
        NIX_USER_CONF_FILES: confPath2,
        RUNNER_TEMP: runnerTemp2,
        SSL_CERT_FILE: path.join(earlyExitDir, 'does-not-exist.pem'),
      },
      true,
    )
    expect(earlyFailure.code).toBe(1)
    expect(earlyFailure.stderr).toContain('::error::')
    expect(readdirSync(runnerTemp2)).toEqual([])
    expect(readdirSync(earlyExitDir)).not.toContain('nix.conf')
  })
})
