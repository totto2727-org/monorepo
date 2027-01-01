import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ACTION_DIR = import.meta.dirname
const CLOSURE_SCRIPT = path.join(ACTION_DIR, 'closure.py')

const STORE_A = '/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-alpha'
const STORE_B = '/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-beta'
const STORE_C = '/nix/store/cccccccccccccccccccccccccccccccc-gamma'
const STORE_D = '/nix/store/dddddddddddddddddddddddddddddddd-delta'
const STORE_E = '/nix/store/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-epsilon'

const NIXOS_SIG =
  'cache.nixos.org-1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
const CUSTOM_SIG =
  'nix-cache-api.totto2727.dev-1:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=='
const OTHER_SIG =
  'cache.nixos.org-2:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=='

interface CliResult {
  status: number | null
  stderr: string
  stdout: string
}

const runClosure = (args: string[], options?: { env?: Record<string, string>; input?: string }): CliResult => {
  const result = spawnSync('python3', [CLOSURE_SCRIPT, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...options?.env,
    },
    input: options?.input,
  })
  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  }
}

const readNulPaths = (filePath: string): string[] => {
  const raw = readFileSync(filePath)
  if (raw.byteLength === 0) {
    return []
  }
  const text = raw.toString('utf-8')
  const trimmed = text.endsWith('\0') ? text.slice(0, -1) : text
  return trimmed.split('\0')
}

const writeNulPaths = (filePath: string, paths: string[]): void => {
  const content = paths.map((storePath) => `${storePath}\0`).join('')
  writeFileSync(filePath, content, 'utf-8')
}

const createMockNix = (dir: string, logPath: string, failOnCall = 0): string => {
  const scriptPath = path.join(dir, 'mock-nix')
  const lines = [
    '#!/usr/bin/env python3',
    'import json, os, sys',
    `log_path = ${JSON.stringify(logPath)}`,
    `fail_on_call = ${failOnCall > 0 ? String(failOnCall) : 'None'}`,
    'calls = []',
    'if os.path.exists(log_path):',
    '    with open(log_path, "r", encoding="utf-8") as fh:',
    '        calls = json.load(fh)',
    'calls.append({',
    '    "argv": sys.argv[1:],',
    '    "hasClientId": "CF_ACCESS_CLIENT_ID" in os.environ,',
    '    "hasClientSecret": "CF_ACCESS_CLIENT_SECRET" in os.environ,',
    '})',
    'with open(log_path, "w", encoding="utf-8") as fh:',
    '    json.dump(calls, fh)',
    'if fail_on_call is not None and len(calls) == fail_on_call:',
    '    sys.exit(42)',
    'sys.exit(0)',
  ]
  writeFileSync(scriptPath, `${lines.join('\n')}\n`, 'utf-8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

const readMockNixCalls = (logPath: string): unknown[] => {
  try {
    const content = readFileSync(logPath, 'utf-8')
    const parsed: unknown = JSON.parse(content)
    if (!Array.isArray(parsed)) {
      throw new TypeError('Expected mock nix log to be an array')
    }
    return parsed.map((entry: unknown) => entry)
  } catch {
    return []
  }
}

describe('publish-nix-cache closure filter and batched copy helper', () => {
  let workDir: string

  beforeAll(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'publish-nix-cache-closure-test-'))
  })

  afterAll(() => {
    rmSync(workDir, { force: true, recursive: true })
  })

  it('filters format 1 array entries with mixed signatures, deduplicates, and sorts', () => {
    const outputFile = path.join(workDir, 'format1-array.nul')
    const payload = [
      { path: STORE_D, signatures: [OTHER_SIG] },
      { path: STORE_B, signatures: [CUSTOM_SIG, NIXOS_SIG] },
      { path: STORE_A, signatures: [] },
      { path: STORE_C },
      { path: STORE_E, signatures: [CUSTOM_SIG] },
      { path: STORE_C, signatures: [NIXOS_SIG] },
      { path: STORE_A, signatures: [] },
    ]

    const result = runClosure(['filter', '--output', outputFile], {
      input: JSON.stringify(payload),
    })

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('uploading 3 of 5 closure store paths (2 signed by cache.nixos.org-1: skipped).')
    expect(readNulPaths(outputFile)).toEqual([STORE_A, STORE_D, STORE_E])
  })

  it('filters format 1 object entries matching Nix 2.33 output', () => {
    const inputFile = path.join(workDir, 'format1-object.json')
    const outputFile = path.join(workDir, 'format1-object.nul')
    const payload = Object.fromEntries([
      [
        STORE_C,
        {
          ca: null,
          narSize: 100,
          signatures: [CUSTOM_SIG],
          storeDir: '/nix/store',
          version: 1,
        },
      ],
      [
        STORE_A,
        {
          ca: null,
          narSize: 200,
          signatures: [NIXOS_SIG],
          storeDir: '/nix/store',
          version: 1,
        },
      ],
      [
        STORE_B,
        {
          ca: null,
          narSize: 300,
          signatures: [],
          storeDir: '/nix/store',
          version: 1,
        },
      ],
      [
        STORE_D,
        {
          ca: null,
          narSize: 400,
          signatures: [OTHER_SIG],
          storeDir: '/nix/store',
          version: 1,
        },
      ],
    ])
    writeFileSync(inputFile, JSON.stringify(payload), 'utf-8')

    const result = runClosure(['filter', '--input', inputFile, '--output', outputFile])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('uploading 3 of 4 closure store paths (1 signed by cache.nixos.org-1: skipped).')
    expect(readNulPaths(outputFile)).toEqual([STORE_B, STORE_C, STORE_D])
  })

  it('filters format 2 objects with and without explicit version field', () => {
    const basenameA = STORE_A.slice('/nix/store/'.length)
    const basenameB = STORE_B.slice('/nix/store/'.length)
    const basenameC = STORE_C.slice('/nix/store/'.length)

    const withVersion = {
      info: Object.fromEntries([
        [basenameC, { signatures: [CUSTOM_SIG] }],
        [basenameA, { signatures: [] }],
        [basenameB, { signatures: [NIXOS_SIG] }],
      ]),
      storeDir: '/nix/store',
      version: 2,
    }
    const outputWithVersion = path.join(workDir, 'format2-v2.nul')
    const resWithVersion = runClosure(['filter', '--output', outputWithVersion], {
      input: JSON.stringify(withVersion),
    })
    expect(resWithVersion.status).toBe(0)
    expect(resWithVersion.stdout).toContain(
      'uploading 2 of 3 closure store paths (1 signed by cache.nixos.org-1: skipped).',
    )
    expect(readNulPaths(outputWithVersion)).toEqual([STORE_A, STORE_C])

    const withoutVersion = {
      info: Object.fromEntries([
        [basenameB, { signatures: [NIXOS_SIG] }],
        [basenameA, { signatures: [OTHER_SIG] }],
      ]),
      storeDir: '/nix/store',
    }
    const outputWithoutVersion = path.join(workDir, 'format2-no-version.nul')
    const resWithoutVersion = runClosure(['filter', '--output', outputWithoutVersion], {
      input: JSON.stringify(withoutVersion),
    })
    expect(resWithoutVersion.status).toBe(0)
    expect(readNulPaths(outputWithoutVersion)).toEqual([STORE_A])
  })

  it('writes filtered paths to stdout when --output is omitted', () => {
    const payload = Object.fromEntries([
      [STORE_B, { signatures: [] }],
      [STORE_A, { signatures: [NIXOS_SIG] }],
    ])
    const lineResult = runClosure(['filter'], { input: JSON.stringify(payload) })
    expect(lineResult.status).toBe(0)
    expect(lineResult.stdout).toBe(`${STORE_B}\n`)
    expect(lineResult.stderr).toContain('uploading 1 of 2 closure store paths')

    const nullResult = runClosure(['filter', '--null'], { input: JSON.stringify(payload) })
    expect(nullResult.status).toBe(0)
    expect(nullResult.stdout).toBe(`${STORE_B}\0`)
  })

  it('returns empty output and logs closure count when all paths are signed by cache.nixos.org-1:', () => {
    const basenameA = STORE_A.slice('/nix/store/'.length)
    const basenameB = STORE_B.slice('/nix/store/'.length)
    const cases = [
      {
        expectedMessage: '1 closure store path is already signed by cache.nixos.org-1:; skipping upload.',
        name: 'single format 1 array entry',
        payload: [{ path: STORE_A, signatures: [NIXOS_SIG] }],
      },
      {
        expectedMessage: 'all 2 closure store paths are already signed by cache.nixos.org-1:; skipping upload.',
        name: 'format 1 object',
        payload: {
          [STORE_A]: { signatures: [NIXOS_SIG] },
          [STORE_B]: { signatures: [CUSTOM_SIG, NIXOS_SIG] },
        },
      },
      {
        expectedMessage: 'all 2 closure store paths are already signed by cache.nixos.org-1:; skipping upload.',
        name: 'format 2 object',
        payload: {
          info: {
            [basenameA]: { signatures: [NIXOS_SIG] },
            [basenameB]: { signatures: [NIXOS_SIG] },
          },
          storeDir: '/nix/store',
          version: 2,
        },
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const outputFile = path.join(workDir, `all-nixos-${index}.nul`)
      const result = runClosure(['filter', '--output', outputFile], {
        input: JSON.stringify(testCase.payload),
      })

      expect(result.status, testCase.name).toBe(0)
      expect(statSync(outputFile).size, testCase.name).toBe(0)
      expect(result.stdout, testCase.name).toContain(testCase.expectedMessage)
    }
  })

  it('fails closed on malformed JSON, missing or null entries, and invalid store paths', () => {
    const invalidInputs = [
      '{not-json',
      'null',
      '42',
      '"hello"',
      '[]',
      '{}',
      JSON.stringify({ info: {}, storeDir: '/nix/store', version: 2 }),
      JSON.stringify([null]),
      JSON.stringify([{ signatures: [] }]),
      JSON.stringify([{ path: STORE_A, signatures: [], valid: false }]),
      JSON.stringify({ [STORE_A]: null }),
      JSON.stringify({ info: { 'abc-pkg': null }, storeDir: '/nix/store', version: 2 }),
      JSON.stringify({ storeDir: '/nix/store', version: 2 }),
      JSON.stringify({ info: [], storeDir: '/nix/store', version: 2 }),
      JSON.stringify([{ path: '/tmp/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-alpha', signatures: [] }]),
      JSON.stringify([{ path: 'relative-path', signatures: [] }]),
      JSON.stringify([{ path: '/nix/store', signatures: [] }]),
      JSON.stringify([{ path: '/nix/store/', signatures: [] }]),
      JSON.stringify([{ path: '/nix/store/a/b', signatures: [] }]),
      JSON.stringify([{ path: '/nix/store/..', signatures: [] }]),
      JSON.stringify([{ path: '/nix/store/foo\nbar', signatures: [] }]),
      JSON.stringify({ info: { 'abc-pkg': { signatures: [] } }, storeDir: '/tmp/store', version: 2 }),
      JSON.stringify({ info: { 'a/b': { signatures: [] } }, storeDir: '/nix/store', version: 2 }),
      JSON.stringify({ info: { '..': { signatures: [] } }, storeDir: '/nix/store', version: 2 }),
      JSON.stringify({ info: { 'abc-pkg': { signatures: [] } }, storeDir: '/nix/store', version: 3 }),
      JSON.stringify({ info: { 'abc-pkg': { signatures: [] } }, storeDir: '/nix/store', version: true }),
      JSON.stringify([{ path: STORE_A, signatures: null }]),
      JSON.stringify([{ path: STORE_A, signatures: 'cache.nixos.org-1:abc' }]),
      JSON.stringify([{ path: STORE_A, signatures: [123] }]),
      JSON.stringify({ [STORE_A]: { path: STORE_B, signatures: [] } }),
      JSON.stringify({ [STORE_A]: { signatures: [], storeDir: '/tmp/store' } }),
    ]

    const script = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("closure_mod", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      'cases = json.load(sys.stdin)',
      'for raw_input in cases:',
      '    try:',
      '        mod.filter_closure_json(raw_input)',
      '    except ValueError as exc:',
      '        assert str(exc), f"empty ValueError message for {raw_input!r}"',
      '    else:',
      '        raise AssertionError(f"expected ValueError for {raw_input!r}")',
    ].join('\n')

    const result = spawnSync('python3', ['-c', script, CLOSURE_SCRIPT], {
      encoding: 'utf-8',
      input: JSON.stringify(invalidInputs),
    })

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })

  it('exits 1 with ::error:: and empty stdout on invalid CLI filter input', () => {
    const cliInvalidInputs = [
      '{not-json',
      JSON.stringify({ [STORE_A]: null }),
      JSON.stringify([{ path: '/tmp/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-alpha', signatures: [] }]),
    ]

    for (const rawInput of cliInvalidInputs) {
      const result = runClosure(['filter'], { input: rawInput })
      expect(result.status, rawInput).toBe(1)
      expect(result.stderr, rawInput).toContain('::error::')
      expect(result.stdout, rawInput).toBe('')
    }
  })

  it('copies paths in batches with --no-recursive and preserves unusual characters', () => {
    const copyDir = mkdtempSync(path.join(workDir, 'copy-batch-'))
    const logPath = path.join(copyDir, 'calls.json')
    const mockNix = createMockNix(copyDir, logPath)
    const targetUrl = 'http://127.0.0.1:12345?compression=zstd'

    const specialPath = "/nix/store/ffffffffffffffffffffffffffffffff-weird name $HOME * 'q' + = ?"
    const paths = [STORE_A, STORE_B, STORE_C, STORE_D, specialPath]
    const pathsFile = path.join(copyDir, 'paths.nul')
    writeNulPaths(pathsFile, paths)

    const result = runClosure(
      ['copy', '--paths-file', pathsFile, '--to', targetUrl, '--batch-size', '2', '--nix-bin', mockNix],
      {
        env: {
          CF_ACCESS_CLIENT_ID: 'secret-client-id',
          CF_ACCESS_CLIENT_SECRET: 'secret-client-secret',
        },
      },
    )

    expect(result.status).toBe(0)
    const calls = readMockNixCalls(logPath)
    expect(calls).toEqual([
      {
        argv: ['copy', '--no-recursive', '--to', targetUrl, '--', STORE_A, STORE_B],
        hasClientId: false,
        hasClientSecret: false,
      },
      {
        argv: ['copy', '--no-recursive', '--to', targetUrl, '--', STORE_C, STORE_D],
        hasClientId: false,
        hasClientSecret: false,
      },
      {
        argv: ['copy', '--no-recursive', '--to', targetUrl, '--', specialPath],
        hasClientId: false,
        hasClientSecret: false,
      },
    ])
  })

  it('defaults to batches of 200 store paths', () => {
    const copyDir = mkdtempSync(path.join(workDir, 'copy-default-batch-'))
    const logPath = path.join(copyDir, 'calls.json')
    const mockNix = createMockNix(copyDir, logPath)
    const targetUrl = 'http://127.0.0.1:12345?compression=zstd'

    const paths = Array.from({ length: 405 }, (_, index) => {
      const id = String(index).padStart(32, '0')
      return `/nix/store/${id}-pkg-${index}`
    })
    const pathsFile = path.join(copyDir, 'paths-405.nul')
    writeNulPaths(pathsFile, paths)

    const result = runClosure(['copy', '--paths-file', pathsFile, '--to', targetUrl, '--nix-bin', mockNix])

    expect(result.status).toBe(0)
    const calls = readMockNixCalls(logPath)
    expect(calls).toEqual([
      {
        argv: ['copy', '--no-recursive', '--to', targetUrl, '--', ...paths.slice(0, 200)],
        hasClientId: false,
        hasClientSecret: false,
      },
      {
        argv: ['copy', '--no-recursive', '--to', targetUrl, '--', ...paths.slice(200, 400)],
        hasClientId: false,
        hasClientSecret: false,
      },
      {
        argv: ['copy', '--no-recursive', '--to', targetUrl, '--', ...paths.slice(400)],
        hasClientId: false,
        hasClientSecret: false,
      },
    ])
  })

  it('exits 0 without invoking nix when paths file is empty', () => {
    const copyDir = mkdtempSync(path.join(workDir, 'copy-empty-'))
    const logPath = path.join(copyDir, 'calls.json')
    const mockNix = createMockNix(copyDir, logPath)
    const pathsFile = path.join(copyDir, 'empty.nul')
    writeFileSync(pathsFile, '', 'utf-8')

    const result = runClosure([
      'copy',
      '--paths-file',
      pathsFile,
      '--to',
      'http://127.0.0.1:12345?compression=zstd',
      '--nix-bin',
      mockNix,
    ])

    expect(result.status).toBe(0)
    expect(readMockNixCalls(logPath)).toEqual([])
  })

  it('aborts remaining batches and propagates exit code when nix copy fails', () => {
    const copyDir = mkdtempSync(path.join(workDir, 'copy-fail-'))
    const logPath = path.join(copyDir, 'calls.json')
    const mockNix = createMockNix(copyDir, logPath, 2)
    const pathsFile = path.join(copyDir, 'paths.nul')
    writeNulPaths(pathsFile, [STORE_A, STORE_B, STORE_C, STORE_D, STORE_E])

    const result = runClosure([
      'copy',
      '--paths-file',
      pathsFile,
      '--to',
      'http://127.0.0.1:12345?compression=zstd',
      '--batch-size',
      '2',
      '--nix-bin',
      mockNix,
    ])

    expect(result.status).toBe(42)
    expect(result.stderr).toContain('::error::')
    expect(readMockNixCalls(logPath)).toHaveLength(2)
  })
})
