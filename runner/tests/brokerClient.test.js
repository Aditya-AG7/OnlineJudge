const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  PROTOCOL_VERSION,
  MAX_FRAME_PAYLOAD_BYTES,
  MAX_OUTPUT_DECODED_BYTES,
  MAX_MEMORY_OVERRIDE_BYTES,
  BROKER_JOB_ID_REGEX,
  BrokerClientError,
  BrokerProtocolError,
  BrokerTimeoutError,
  BrokerUncertainCompletionError,
  encodeFrame,
  FrameParser,
  encodeBase64,
  decodeBase64Strict,
  parseStrictJsonObject,
  validateAndNormalizeResponse,
  BrokerClient,
} = require('../src/brokerClient');

const SAMPLE_JOB_ID = 'job-11111111-2222-4333-8444-555555555555';

function makeEndpoint(label) {
  const id = `${label}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  if (process.platform === 'win32') {
    return { socketPath: `\\\\.\\pipe\\oj-broker-${id}`, cleanup: () => { } };
  }
  const socketPath = path.join(os.tmpdir(), `oj-${id}.sock`);
  return {
    socketPath,
    cleanup: () => {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Ignore missing socket
      }
    },
  };
}

async function startMockServer(handler) {
  const endpoint = makeEndpoint('mock');
  endpoint.cleanup();
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    handler(socket);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint.socketPath, resolve);
  });

  return {
    socketPath: endpoint.socketPath,
    close: async () => {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise((resolve) => server.close(() => resolve()));
      endpoint.cleanup();
    },
  };
}

test('FrameParser rejects zero-length and oversized frames before allocating payload buffers', () => {
  const zeroParser = new FrameParser();
  assert.throws(
    () => zeroParser.feed(Buffer.from([0, 0, 0, 0])),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_ZERO_LENGTH_FRAME'
  );
  assert.equal(zeroParser.payloadBuf, null);

  const overParser = new FrameParser();
  const overHeader = Buffer.alloc(4);
  overHeader.writeUInt32BE(MAX_FRAME_PAYLOAD_BYTES + 1, 0);
  assert.throws(
    () => overParser.feed(overHeader),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OVERSIZED_FRAME'
  );
  assert.equal(overParser.payloadBuf, null);

  assert.throws(
    () => encodeFrame(Buffer.alloc(0)),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_ZERO_LENGTH_FRAME'
  );
  assert.throws(
    () => encodeFrame(Buffer.alloc(MAX_FRAME_PAYLOAD_BYTES + 1, 0x41)),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OVERSIZED_FRAME'
  );
});

test('FrameParser handles 1-byte fragmented headers/payloads and coalesced frames', () => {
  const f1 = encodeFrame('{"a":1}');
  const f2 = encodeFrame('{"b":2}');
  const f3 = encodeFrame('{"c":3}');
  const combined = Buffer.concat([f1, f2, f3]);

  const fragParser = new FrameParser();
  const fragOut = [];
  for (let i = 0; i < combined.length; i += 1) {
    const frames = fragParser.feed(combined.subarray(i, i + 1));
    fragOut.push(...frames.map((b) => b.toString('utf8')));
  }
  assert.deepEqual(fragOut, ['{"a":1}', '{"b":2}', '{"c":3}']);
  assert.equal(fragParser.hasPartialFrame(), false);

  const coalescedParser = new FrameParser();
  const coalescedOut = coalescedParser.feed(combined).map((b) => b.toString('utf8'));
  assert.deepEqual(coalescedOut, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

test('Strict JSON, UTF-8, Base64, nesting depth 4, safe integer, and response schema validation', () => {
  assert.throws(
    () => parseStrictJsonObject(Buffer.from('{"a":1,"a":2}', 'utf8')),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_DUPLICATE_JSON_KEY'
  );

  assert.throws(
    () => parseStrictJsonObject(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_UTF8'
  );

  assert.throws(
    () => parseStrictJsonObject(Buffer.from('{"a":1}{}', 'utf8')),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_TRAILING_DATA'
  );

  assert.throws(
    () => parseStrictJsonObject(Buffer.from('[1,2]', 'utf8')),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_FIELD_TYPE'
  );
  assert.throws(
    () => parseStrictJsonObject(Buffer.from('123', 'utf8')),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_NOT_JSON_OBJECT'
  );

  // Depth 4 (root=1 -> d2 -> d3 -> d4) succeeds; depth 5 rejected
  parseStrictJsonObject(Buffer.from('{"a":{"b":{"c":{}}}}', 'utf8'));
  assert.throws(
    () => parseStrictJsonObject(Buffer.from('{"a":{"b":{"c":{"d":{}}}}}', 'utf8')),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_EXCESSIVE_NESTING'
  );

  // Unsafe integer > MAX_SAFE_INTEGER rejected at JSON parse time
  assert.throws(
    () => parseStrictJsonObject(Buffer.from('{"seq":9007199254740992}', 'utf8')),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OUT_OF_RANGE_INTEGER'
  );

  // Noncanonical Base64
  assert.throws(
    () => decodeBase64Strict('AB==', 1024),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_BASE64'
  );
  assert.throws(
    () => decodeBase64Strict('AAB=', 1024),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_BASE64'
  );

  // Binary round-trip
  const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.deepEqual(decodeBase64Strict(encodeBase64(binary), 1024), binary);

  // Request-specific output limit (< 2 MiB) enforced on response
  assert.throws(
    () =>
      validateAndNormalizeResponse(
        {
          protocol_version: PROTOCOL_VERSION,
          op: 'run_phase',
          request_id: 'r1',
          session_id: 's1',
          seq: 1,
          ok: true,
          job_id: SAMPLE_JOB_ID,
          phase: 'execute',
          phase_index: 0,
          state: 'PHASE_DONE',
          status: 'Success',
          exit_code: 0,
          signal: null,
          stdout_base64: encodeBase64(Buffer.alloc(100, 0x41)),
          stderr_base64: encodeBase64(Buffer.alloc(100, 0x42)),
          output_bytes: 200,
          output_truncated: false,
          timed_out: false,
          oom_killed: false,
          duration_ms: 1,
          memory_peak_bytes: 1024,
        },
        { requestedMaxOutputBytes: 150 }
      ),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OVERSIZED_PAYLOAD_FIELD'
  );

  // Mutual consistency: exit_code and signal cannot both be non-null
  assert.throws(
    () =>
      validateAndNormalizeResponse({
        protocol_version: PROTOCOL_VERSION,
        op: 'run_phase',
        request_id: 'r1',
        session_id: 's1',
        seq: 1,
        ok: true,
        job_id: SAMPLE_JOB_ID,
        phase: 'execute',
        phase_index: 0,
        state: 'PHASE_DONE',
        status: 'RuntimeError',
        exit_code: 1,
        signal: 'SIGKILL',
        stdout_base64: '',
        stderr_base64: '',
        output_bytes: 0,
        output_truncated: false,
        timed_out: false,
        oom_killed: false,
        duration_ms: 1,
        memory_peak_bytes: 0,
      }),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_FIELD_TYPE'
  );

  // Disallowed signal name and error code rejected
  assert.throws(
    () =>
      validateAndNormalizeResponse({
        protocol_version: PROTOCOL_VERSION,
        op: 'run_phase',
        request_id: 'r1',
        session_id: 's1',
        seq: 1,
        ok: true,
        job_id: SAMPLE_JOB_ID,
        phase: 'execute',
        phase_index: 0,
        state: 'PHASE_DONE',
        status: 'RuntimeError',
        exit_code: null,
        signal: 'SIGFAKE',
        stdout_base64: '',
        stderr_base64: '',
        output_bytes: 0,
        output_truncated: false,
        timed_out: false,
        oom_killed: false,
        duration_ms: 1,
        memory_peak_bytes: 0,
      }),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_FIELD_TYPE'
  );

  assert.throws(
    () =>
      validateAndNormalizeResponse({
        protocol_version: PROTOCOL_VERSION,
        op: 'get_status',
        request_id: 'r1',
        session_id: 's1',
        seq: 1,
        ok: false,
        error: { code: 'UNLISTED_ERROR', message: 'nope' },
      }),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_IDENTIFIER'
  );

  // Combined > 2 MiB rejected
  assert.throws(
    () =>
      validateAndNormalizeResponse({
        protocol_version: PROTOCOL_VERSION,
        op: 'run_phase',
        request_id: 'r1',
        session_id: 's1',
        seq: 1,
        ok: true,
        job_id: SAMPLE_JOB_ID,
        phase: 'execute',
        phase_index: 0,
        state: 'PHASE_DONE',
        status: 'Success',
        exit_code: 0,
        signal: null,
        stdout_base64: encodeBase64(Buffer.alloc(MAX_OUTPUT_DECODED_BYTES / 2 + 1, 0x41)),
        stderr_base64: encodeBase64(Buffer.alloc(MAX_OUTPUT_DECODED_BYTES / 2, 0x42)),
        output_bytes: MAX_OUTPUT_DECODED_BYTES,
        output_truncated: false,
        timed_out: false,
        oom_killed: false,
        duration_ms: 1,
        memory_peak_bytes: 1024,
      }),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OVERSIZED_PAYLOAD_FIELD'
  );
});

test('BrokerClient rejects begin_job job_id, run_phase limits, ceiling breaches, rlimit_as_mb, and shutdown before sending', async () => {
  let receivedCount = 0;
  const server = await startMockServer((sock) => {
    sock.on('data', () => {
      receivedCount += 1;
    });
  });

  const client = new BrokerClient({ socketPath: server.socketPath, sessionId: 'sess-1', handshake: false });
  try {
    await client.connect();

    // Caller-supplied begin_job identity rejected via beginJob() and raw sendRequest()
    await assert.rejects(
      () =>
        client.beginJob({
          jobId: SAMPLE_JOB_ID,
          language: 'python',
          sourceCode: 'print(1)',
        }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_UNKNOWN_FIELD'
    );

    await assert.rejects(
      () =>
        client.sendRequest({
          op: 'begin_job',
          job_id: SAMPLE_JOB_ID,
          language: 'python',
          source_base64: encodeBase64('print(1)'),
        }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_UNKNOWN_FIELD'
    );

    // Phase-level limits rejected via runPhase() and raw sendRequest()
    await assert.rejects(
      () =>
        client.runPhase({
          jobId: SAMPLE_JOB_ID,
          phase: 'execute',
          phaseIndex: 0,
          limits: { deadline_ms: 1000 },
        }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_UNKNOWN_FIELD'
    );

    await assert.rejects(
      () =>
        client.sendRequest({
          op: 'run_phase',
          job_id: SAMPLE_JOB_ID,
          phase: 'execute',
          phase_index: 0,
          limits: { memory_bytes: 134217728 },
        }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_UNKNOWN_FIELD'
    );

    // Values above Azure-small wire ceiling (301,989,888 bytes) rejected
    await assert.rejects(
      () =>
        client.beginJob({
          language: 'python',
          sourceCode: 'print(1)',
          limits: { memory_bytes: MAX_MEMORY_OVERRIDE_BYTES + 1 },
        }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OUT_OF_RANGE_INTEGER'
    );

    await assert.rejects(
      () =>
        client.beginJob({
          language: 'python',
          sourceCode: 'print(1)',
          limits: { rlimit_as_mb: 256 },
        }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_UNKNOWN_FIELD'
    );

    await assert.rejects(
      () => client.sendRequest({ op: 'shutdown' }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_UNSUPPORTED_OPERATION'
    );

    // 65-char request_id / session_id rejected
    await assert.rejects(
      () => client.sendRequest({ op: 'get_status' }, { requestId: 'r'.repeat(65) }),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_IDENTIFIER'
    );

    assert.equal(receivedCount, 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test('BrokerClient handles fragmented frames, truncated EOF, and unmatched error responses on mutating requests', async () => {
  const server = await startMockServer((sock) => {
    const parser = new FrameParser();
    sock.on('data', (chunk) => {
      for (const frame of parser.feed(chunk)) {
        const req = JSON.parse(frame.toString('utf8'));
        if (req.op === 'get_status') {
          const resp = {
            protocol_version: 1,
            op: 'get_status',
            request_id: req.request_id,
            session_id: req.session_id,
            seq: req.seq,
            ok: true,
            state: 'IDLE',
            ready: false,
            cleanup_failed: false,
            active_job_id: null,
            execution_owner_connected: false,
            control_connections: 1,
            last_mutating_seq: 0,
          };
          const wire = encodeFrame(JSON.stringify(resp));
          let offset = 0;
          const sendNext = () => {
            if (offset >= wire.length) return;
            sock.write(wire.subarray(offset, offset + 7));
            offset += 7;
            setTimeout(sendNext, 2);
          };
          sendNext();
        }
      }
    });
  });

  const client = new BrokerClient({ socketPath: server.socketPath, sessionId: 'sess-frag', handshake: false });
  try {
    await client.connect();
    const status = await client.getStatus();
    assert.equal(status.state, 'IDLE');
    assert.equal(status.ready, false);
    assert.equal(status.seq, 1);
  } finally {
    await client.close();
    await server.close();
  }

  // Truncated response EOF on get_status
  const eofServer = await startMockServer((sock) => {
    sock.on('data', () => {
      sock.write(Buffer.from([0x00, 0x00, 0x00, 0x40, 0x7b]));
      sock.end();
    });
  });
  const eofClient = new BrokerClient({ socketPath: eofServer.socketPath, sessionId: 'sess-eof', handshake: false });
  try {
    await eofClient.connect();
    await assert.rejects(
      () => eofClient.getStatus(),
      (err) => err instanceof BrokerProtocolError && err.code === 'ERR_TRUNCATED_FRAME'
    );
  } finally {
    await eofClient.close();
    await eofServer.close();
  }

  // Unmatched error response for mutating begin_job must be treated as UncertainCompletion, never non-execution proof
  const mismatchServer = await startMockServer((sock) => {
    const parser = new FrameParser();
    sock.on('data', (chunk) => {
      for (const frame of parser.feed(chunk)) {
        const req = JSON.parse(frame.toString('utf8'));
        sock.write(
          encodeFrame(
            JSON.stringify({
              protocol_version: 1,
              op: req.op,
              request_id: 'wrong-req-id',
              session_id: req.session_id,
              seq: 0,
              ok: false,
              error: { code: 'ERR_INVALID_JSON', message: 'unmatched error' },
            })
          )
        );
      }
    });
  });
  const mismatchClient = new BrokerClient({ socketPath: mismatchServer.socketPath, sessionId: 'sess-mm', handshake: false });
  try {
    await mismatchClient.connect();
    await assert.rejects(
      () =>
        mismatchClient.beginJob({
          language: 'python',
          sourceCode: 'print(1)',
        }),
      (err) =>
        err instanceof BrokerUncertainCompletionError &&
        err.uncertain === true &&
        err.retryable === false &&
        err.mutating === true &&
        err.cause instanceof BrokerProtocolError &&
        err.cause.code === 'ERR_CORRELATION_MISMATCH'
    );
  } finally {
    await mismatchClient.close();
    await mismatchServer.close();
  }
});

test('BrokerClient enforces response/incomplete-frame timeouts and never auto-retries mutating requests', async () => {
  let beginRequestsSeen = 0;
  const silentServer = await startMockServer((sock) => {
    const parser = new FrameParser();
    sock.on('data', (chunk) => {
      for (const f of parser.feed(chunk)) {
        const req = JSON.parse(f.toString('utf8'));
        if (req.op === 'begin_job') {
          beginRequestsSeen += 1;
        }
      }
    });
  });

  const client = new BrokerClient({
    socketPath: silentServer.socketPath,
    sessionId: 'sess-timeout',
    handshake: false,
    responseTimeoutMs: 60,
  });

  try {
    await client.connect();
    await assert.rejects(
      () => client.getStatus(),
      (err) => err instanceof BrokerTimeoutError && err.code === 'ERR_RESPONSE_TIMEOUT'
    );
  } finally {
    await client.close();
  }

  const mutatingClient = new BrokerClient({
    socketPath: silentServer.socketPath,
    sessionId: 'sess-uncertain',
    handshake: false,
    responseTimeoutMs: 60,
  });

  try {
    await mutatingClient.connect();
    await assert.rejects(
      () =>
        mutatingClient.beginJob({
          language: 'python',
          sourceCode: 'print(1)',
        }),
      (err) =>
        err instanceof BrokerUncertainCompletionError &&
        err.uncertain === true &&
        err.retryable === false &&
        err.mutating === true &&
        err.op === 'begin_job' &&
        err.seq === 1
    );
    assert.equal(beginRequestsSeen, 1);
  } finally {
    await mutatingClient.close();
    await silentServer.close();
  }

  const partialServer = await startMockServer((sock) => {
    sock.on('data', () => {
      sock.write(Buffer.from([0x00, 0x00]));
    });
  });
  const partialClient = new BrokerClient({
    socketPath: partialServer.socketPath,
    sessionId: 'sess-partial',
    handshake: false,
    incompleteFrameTimeoutMs: 60,
    responseTimeoutMs: 2000,
  });
  try {
    await partialClient.connect();
    await assert.rejects(
      () => partialClient.getStatus(),
      (err) => err instanceof BrokerTimeoutError && err.code === 'ERR_INCOMPLETE_FRAME_TIMEOUT'
    );
  } finally {
    await partialClient.close();
    await partialServer.close();
  }

  const badEndpoint = makeEndpoint('missing');
  badEndpoint.cleanup();
  const badClient = new BrokerClient({
    socketPath: badEndpoint.socketPath,
    sessionId: 'sess-missing',
    handshake: false,
    connectTimeoutMs: 100,
  });
  await assert.rejects(
    () => badClient.connect(),
    (err) => err instanceof BrokerClientError && err.code === 'ERR_CONNECT_FAILED'
  );
  await badClient.close();
});

test('BrokerClient Phase 11.1.7C.1 strict parser bounds, UTF-8 byte lengths, response matching, and connection isolation', async () => {
  // Caller-supplied sessionId on execution handshake, missing sessionId when handshake disabled,
  // and control channel without broker-issued sessionId are all rejected.
  assert.throws(
    () => new BrokerClient({ socketPath: makeEndpoint('nosess').socketPath, channel: 'execution', sessionId: 'forbid' }),
    (err) => err instanceof BrokerClientError && err.code === 'ERR_INVALID_ARGUMENT'
  );
  assert.throws(
    () => new BrokerClient({ socketPath: makeEndpoint('nosess2').socketPath, handshake: false }),
    (err) => err instanceof BrokerClientError && err.code === 'ERR_INVALID_ARGUMENT'
  );
  assert.throws(
    () => new BrokerClient({ socketPath: makeEndpoint('noctrl').socketPath, channel: 'control' }),
    (err) => err instanceof BrokerClientError && err.code === 'ERR_INVALID_ARGUMENT'
  );

  // Direct parseStrictJsonObject entry-point limits: >4 MiB, arrays, >64B key, >128 nodes, lone surrogates, no echo
  assert.throws(
    () => parseStrictJsonObject(' '.repeat(MAX_FRAME_PAYLOAD_BYTES + 1)),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OVERSIZED_FRAME'
  );
  assert.throws(
    () => parseStrictJsonObject('[1,2]'),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_FIELD_TYPE'
  );
  assert.throws(
    () => parseStrictJsonObject(JSON.stringify({ nested: [1] })),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_FIELD_TYPE'
  );
  const key65 = 'S'.repeat(65);
  assert.throws(
    () => parseStrictJsonObject(`{"${key65}":1}`),
    (err) =>
      err instanceof BrokerProtocolError &&
      err.code === 'ERR_INVALID_IDENTIFIER' &&
      !err.message.includes(key65)
  );
  const tooManyPairs = Array.from({ length: 128 }, (_, i) => `"k${i}":1`).join(',');
  assert.throws(
    () => parseStrictJsonObject(`{${tooManyPairs}}`),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_EXCESSIVE_NESTING'
  );
  assert.throws(
    () => parseStrictJsonObject('{"a":"bad\\uD800pair"}'),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_UTF8'
  );
  assert.throws(
    () => parseStrictJsonObject('{"SECRET_KEY_TOKEN": UNTRUSTED_PARSER_TEXT}'),
    (err) =>
      err instanceof BrokerProtocolError &&
      err.code === 'ERR_INVALID_JSON' &&
      !err.message.includes('SECRET_KEY_TOKEN') &&
      !err.message.includes('UNTRUSTED_PARSER_TEXT')
  );

  // UTF-8 multi-byte length enforcement: 129 emojis = 258 UTF-16 code units <= 512, but 516 UTF-8 bytes > 512
  const mbTooLong = '\u{1F600}'.repeat(129);
  assert.equal(mbTooLong.length, 258);
  assert.equal(Buffer.byteLength(mbTooLong, 'utf8'), 516);
  assert.throws(
    () =>
      validateAndNormalizeResponse(
        {
          protocol_version: PROTOCOL_VERSION,
          op: 'get_status',
          request_id: 'r1',
          session_id: 's1',
          seq: 1,
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: mbTooLong },
        },
        null
      ),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_OVERSIZED_PAYLOAD_FIELD'
  );

  // Unpaired surrogate in response string rejected
  assert.throws(
    () =>
      validateAndNormalizeResponse(
        {
          protocol_version: PROTOCOL_VERSION,
          op: 'get_status',
          request_id: 'r1',
          session_id: 's1',
          seq: 1,
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'bad\uD800surrogate' },
        },
        null
      ),
    (err) => err instanceof BrokerProtocolError && err.code === 'ERR_INVALID_UTF8'
  );

  // Semantic response matching (requires_compile mismatch / run_phase job_id, phase, phase_index mismatch) -> uncertain completion + blocks retry/resume
  const badMatchServer = await startMockServer((sock) => {
    const parser = new FrameParser();
    sock.on('data', (chunk) => {
      for (const frame of parser.feed(chunk)) {
        const req = JSON.parse(frame.toString('utf8'));
        if (req.op === 'begin_job') {
          sock.write(
            encodeFrame(
              JSON.stringify({
                protocol_version: 1,
                op: 'begin_job',
                request_id: req.request_id,
                session_id: req.session_id,
                seq: req.seq,
                ok: true,
                job_id: SAMPLE_JOB_ID,
                state: 'JOB_ADMITTED',
                requires_compile: true, // mismatch for python
              })
            )
          );
        } else if (req.op === 'run_phase') {
          sock.write(
            encodeFrame(
              JSON.stringify({
                protocol_version: 1,
                op: 'run_phase',
                request_id: req.request_id,
                session_id: req.session_id,
                seq: req.seq,
                ok: true,
                job_id: 'job-aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee', // wrong job_id
                phase: req.phase,
                phase_index: req.phase_index,
                state: 'PHASE_DONE',
                status: 'Success',
                exit_code: 0,
                signal: null,
                stdout_base64: '',
                stderr_base64: '',
                output_bytes: 0,
                output_truncated: false,
                timed_out: false,
                oom_killed: false,
                duration_ms: 1,
                memory_peak_bytes: 0,
              })
            )
          );
        }
      }
    });
  });

  const c1 = new BrokerClient({ socketPath: badMatchServer.socketPath, sessionId: 'sess-c1', handshake: false });
  const c2 = new BrokerClient({ socketPath: badMatchServer.socketPath, sessionId: 'sess-c2', handshake: false });
  try {
    try {
      await c1.connect();
      await assert.rejects(
        () => c1.beginJob({ language: 'python', sourceCode: 'print(1)' }),
        (err) =>
          err instanceof BrokerUncertainCompletionError &&
          err.cause instanceof BrokerProtocolError &&
          err.cause.code === 'ERR_CORRELATION_MISMATCH'
      );
      // Uncertain active job must block auto-resume on subsequent mutating requests until close()
      await assert.rejects(
        () => c1.beginJob({ language: 'python', sourceCode: 'print(2)' }),
        (err) => err instanceof BrokerClientError && err.code === 'ERR_UNCERTAIN_ACTIVE_JOB'
      );
    } finally {
      await c1.close();
    }

    try {
      await c2.connect();
      await assert.rejects(
        () =>
          c2.runPhase({
            jobId: SAMPLE_JOB_ID,
            phase: 'execute',
            phaseIndex: 0,
          }),
        (err) =>
          err instanceof BrokerUncertainCompletionError &&
          err.cause instanceof BrokerProtocolError &&
          err.cause.code === 'ERR_CORRELATION_MISMATCH'
      );
    } finally {
      await c2.close();
    }
  } finally {
    await badMatchServer.close();
  }

  // Concurrent connect() is serialized/rejected and stale socket close does not clobber newer socket
  const slowAcceptServer = await startMockServer((sock) => {
    const parser = new FrameParser();
    sock.on('data', (chunk) => {
      for (const frame of parser.feed(chunk)) {
        const req = JSON.parse(frame.toString('utf8'));
        sock.write(
          encodeFrame(
            JSON.stringify({
              protocol_version: 1,
              op: 'get_status',
              request_id: req.request_id,
              session_id: req.session_id,
              seq: req.seq,
              ok: true,
              state: 'IDLE',
              ready: false,
              cleanup_failed: false,
              active_job_id: null,
              execution_owner_connected: false,
              control_connections: 1,
              last_mutating_seq: 0,
            })
          )
        );
      }
    });
  });

  const isoClient = new BrokerClient({ socketPath: slowAcceptServer.socketPath, sessionId: 'sess-iso', handshake: false });
  try {
    const p1 = isoClient.connect();
    await assert.rejects(
      () => isoClient.connect(),
      (err) => err instanceof BrokerClientError && err.code === 'ERR_CONNECT_IN_PROGRESS'
    );
    await p1;
    const status = await isoClient.getStatus();
    assert.equal(status.state, 'IDLE');
  } finally {
    await isoClient.close();
    await slowAcceptServer.close();
  }
});

if (process.platform === 'linux') {
  test('C++ broker and Node.js BrokerClient wire-format interoperability over Unix domain socket', async () => {
    const brokerBin = path.resolve(__dirname, '../broker/build/release/broker_test');
    assert.equal(
      fs.existsSync(brokerBin),
      true,
      `Expected compiled C++ broker_test binary at ${brokerBin}`
    );

    const endpoint = makeEndpoint('cpp-interop');
    endpoint.cleanup();
    const sessionId = 'sess-interop-1';

    const proc = spawn(brokerBin, ['--interop-server', endpoint.socketPath, sessionId], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    proc.stderr.on('data', (d) => {
      stderrBuf += d.toString('utf8');
    });

    try {
      await new Promise((resolve, reject) => {
        let stdoutBuf = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for C++ interop server readiness. stderr=${stderrBuf}`));
        }, 5000);
        proc.stdout.on('data', (d) => {
          stdoutBuf += d.toString('utf8');
          if (stdoutBuf.includes(`READY ${endpoint.socketPath}`)) {
            clearTimeout(timer);
            resolve();
          }
        });
        proc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`C++ interop server exited prematurely (${code}): ${stderrBuf}`));
        });
      });

      const client = new BrokerClient({
        socketPath: endpoint.socketPath,
        sessionId,
        handshake: false,
        connectTimeoutMs: 2000,
        responseTimeoutMs: 2000,
      });

      try {
        await client.connect();

        const status0 = await client.getStatus({ queryRequestId: 'q-0' });
        assert.equal(status0.ok, true);
        assert.equal(status0.state, 'IDLE');
        assert.equal(status0.ready, false);
        assert.equal(status0.last_mutating_seq, 0);

        const beginResp = await client.beginJob({
          language: 'cpp',
          sourceCode: '#include <iostream>\nint main(){return 0;}\n',
          limits: { deadline_ms: 4000, memory_bytes: 134217728 },
        });
        assert.equal(beginResp.ok, true);
        assert.equal(beginResp.state, 'JOB_ADMITTED');
        assert.equal(beginResp.requires_compile, true);
        assert.match(beginResp.job_id, BROKER_JOB_ID_REGEX);

        const brokerJobId = beginResp.job_id;

        const compileResp = await client.runPhase({
          jobId: brokerJobId,
          phase: 'compile',
          maxOutputBytes: 65536,
        });
        assert.equal(compileResp.ok, true);
        assert.equal(compileResp.state, 'COMPILED');
        assert.equal(compileResp.artifact_verified, true);
        assert.equal(compileResp.status, 'Success');

        const binaryStdin = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x0a]);
        const execResp = await client.runPhase({
          jobId: brokerJobId,
          phase: 'execute',
          phaseIndex: 0,
          stdin: binaryStdin,
          maxOutputBytes: 65536,
        });
        assert.equal(execResp.ok, true);
        assert.equal(execResp.state, 'PHASE_DONE');
        assert.equal(execResp.phase_index, 0);
        assert.deepEqual(execResp.stdout, binaryStdin);
        assert.equal(execResp.stderr.toString('utf8'), 'ok');

        // Foreign valid UUIDv4 job_id rejected by C++ broker
        const foreignResp = await client.runPhase({
          jobId: 'job-aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee',
          phase: 'execute',
          phaseIndex: 1,
          stdin: '',
        });
        assert.equal(foreignResp.ok, false);
        assert.equal(foreignResp.error.code, 'ERR_STALE_JOB');

        // Out-of-order phase index rejected by C++ broker
        const errResp = await client.runPhase({
          jobId: brokerJobId,
          phase: 'execute',
          phaseIndex: 5,
          stdin: '',
        });
        assert.equal(errResp.ok, false);
        assert.equal(errResp.error.code, 'ERR_NON_SEQUENTIAL_PHASE_INDEX');

        const finishResp = await client.finishJob({ jobId: brokerJobId });
        assert.equal(finishResp.ok, true);
        assert.equal(finishResp.state, 'IDLE');
        assert.equal(finishResp.cleaned_up, true);

        // Second job exercises broker-generated ID + cancel_job
        const begin2 = await client.beginJob({
          language: 'python',
          sourceCode: 'print(42)',
        });
        assert.equal(begin2.ok, true);
        assert.equal(begin2.requires_compile, false);
        assert.match(begin2.job_id, BROKER_JOB_ID_REGEX);
        assert.notEqual(begin2.job_id, brokerJobId);

        const cancelResp = await client.cancelJob({
          jobId: begin2.job_id,
          reason: 'interop_cancel_test',
        });
        assert.equal(cancelResp.ok, true);
        assert.equal(cancelResp.state, 'IDLE');
        assert.equal(cancelResp.cancelled, true);
      } finally {
        await client.close();
      }

      const exitCode =
        proc.exitCode !== null || proc.signalCode !== null
          ? proc.exitCode
          : await new Promise((resolve) => proc.once('exit', resolve));
      assert.equal(exitCode, 0, `C++ interop server stderr: ${stderrBuf}`);
    } finally {
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
      }
      endpoint.cleanup();
    }
  });

  test('Native C++ broker azure-small resource and language definitions match JavaScript configuration parity', () => {
    const { execFileSync } = require('node:child_process');
    const limitsBin = path.resolve(__dirname, '../broker/build/release/test_limits');
    assert.equal(
      fs.existsSync(limitsBin),
      true,
      `Expected compiled C++ test_limits binary at ${limitsBin}`
    );

    const nativeJson = JSON.parse(execFileSync(limitsBin, ['--dump-parity-json'], { encoding: 'utf8' }));
    const {
      AZURE_SMALL_AGGREGATE_CGROUP_LIMITS,
      AZURE_SMALL_SERVICE_CGROUP_LIMITS,
      AZURE_SMALL_COMPILE_LIMITS,
      AZURE_SMALL_EXECUTION_LIMITS,
    } = require('../src/resourceLimits');
    const { getLanguageConfig } = require('../src/languages');

    assert.deepEqual(nativeJson.aggregate, AZURE_SMALL_AGGREGATE_CGROUP_LIMITS);
    assert.deepEqual(nativeJson.slice, AZURE_SMALL_SERVICE_CGROUP_LIMITS);
    assert.deepEqual(nativeJson.compile, AZURE_SMALL_COMPILE_LIMITS);

    for (const lang of ['c', 'cpp', 'python', 'javascript', 'java']) {
      const jsLang = getLanguageConfig(lang, { resourceProfile: 'azure-small' });
      const cppLang = nativeJson.languages[lang];
      assert.ok(cppLang, `Missing native language ${lang}`);
      assert.equal(cppLang.sourceFilename, jsLang.sourceFilename);
      assert.equal(cppLang.requiresCompile, jsLang.requiresCompile);
      assert.equal(cppLang.executeBuildMode, jsLang.executeBuildMode);
      assert.deepEqual(cppLang.limits, AZURE_SMALL_EXECUTION_LIMITS[lang]);
      assert.deepEqual(cppLang.compileCommand, jsLang.compileCommand || []);
      assert.deepEqual(cppLang.executeCommand, jsLang.executeCommand);
    }
  });

  test('Node.js BrokerClient performs authenticated hello handshake and all 5 operations with C++ BrokerServer', async () => {
    const { spawn } = require('node:child_process');
    const srvBin = path.resolve(__dirname, '../broker/build/release/test_server');
    assert.equal(fs.existsSync(srvBin), true, `Expected compiled C++ test_server binary at ${srvBin}`);

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-c4-interop-'));
    const expectedSock = path.join(tmpBase, 'sock', 'broker.sock');
    const proc = spawn(srvBin, ['--serve-interop', tmpBase], { stdio: ['pipe', 'pipe', 'pipe'] });

    let stdoutBuf = '';
    let stderrBuf = '';
    proc.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for C++ BrokerServer interop readiness. stderr=${stderrBuf}`));
        }, 5000);
        proc.stdout.on('data', (d) => {
          stdoutBuf += d.toString('utf8');
          if (stdoutBuf.includes(`READY ${expectedSock}`)) {
            clearTimeout(timer);
            resolve();
          }
        });
        proc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`C++ BrokerServer interop exited prematurely (${code}): ${stderrBuf}`));
        });
      });

      const execClient = new BrokerClient({
        socketPath: expectedSock,
        channel: 'execution',
        connectTimeoutMs: 2000,
        handshakeTimeoutMs: 2000,
        responseTimeoutMs: 2000,
      });
      let ctrlClient = null;
      try {
        await execClient.connect();
        assert.ok(typeof execClient.sessionId === 'string' && execClient.sessionId.length >= 16);

        ctrlClient = new BrokerClient({
          socketPath: expectedSock,
          channel: 'control',
          sessionId: execClient.sessionId,
          connectTimeoutMs: 2000,
          handshakeTimeoutMs: 2000,
          responseTimeoutMs: 2000,
        });
        await ctrlClient.connect();

        const st = await ctrlClient.getStatus();
        assert.equal(st.ok, true);
        assert.equal(st.ready, true);
        assert.equal(st.state, 'IDLE');
        assert.equal(st.execution_owner_connected, true);

        const bj = await execClient.beginJob({
          language: 'cpp',
          sourceCode: 'int main(){return 0;}',
          limits: { deadline_ms: 4000, memory_bytes: 134217728 },
        });
        assert.equal(bj.ok, true);
        assert.equal(bj.requires_compile, true);

        const comp = await execClient.runPhase({ jobId: bj.job_id, phase: 'compile', maxOutputBytes: 65536 });
        assert.equal(comp.ok, true);
        assert.equal(comp.status, 'Success');
        assert.equal(comp.artifact_verified, true);

        const binIn = Buffer.from([0x00, 0x11, 0xfe, 0xff, 0x41]);
        const ex0 = await execClient.runPhase({
          jobId: bj.job_id,
          phase: 'execute',
          phaseIndex: 0,
          stdin: binIn,
          maxOutputBytes: 65536,
        });
        assert.equal(ex0.ok, true);
        assert.equal(ex0.status, 'Success');
        assert.deepEqual(ex0.stdout, Buffer.concat([Buffer.from([0x00, 0xff, 0xfe]), binIn]));

        const fin = await execClient.finishJob({ jobId: bj.job_id });
        assert.equal(fin.ok, true);
        assert.equal(fin.cleaned_up, true);

        // Cancel test on second job
        const bj2 = await execClient.beginJob({ language: 'python', sourceCode: 'print(1)' });
        assert.equal(bj2.ok, true);
        const can = await ctrlClient.cancelJob({ jobId: bj2.job_id, reason: 'c4_interop_cancel' });
        assert.equal(can.ok, true);
        assert.equal(can.cancelled, true);
      } finally {
        if (ctrlClient) await ctrlClient.close();
        await execClient.close();
      }
      proc.stdin.end();
      const exitCode =
        proc.exitCode !== null || proc.signalCode !== null
          ? proc.exitCode
          : await new Promise((resolve) => proc.once('exit', resolve));
      assert.equal(exitCode, 0, `C++ BrokerServer interop stderr: ${stderrBuf}`);
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
}

test('Phase 11.1.7C.4.1: BrokerClient holds connected=false across handshake, rejects concurrent connect & early sendRequest, and clears state on handshake failure', async (t) => {
  const { ALLOWED_ERROR_CODES } = require('../src/brokerClient');
  assert.equal(ALLOWED_ERROR_CODES.has('ERR_PHASE_IN_PROGRESS'), true);
  assert.equal(ALLOWED_ERROR_CODES.has('ERR_INVALID_TRANSITION'), true);

  const endpoint = makeEndpoint('hs');
  const sockPath = endpoint.socketPath;
  let mode = 'hold_then_reject';
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
      if (req.op === 'hello') {
        if (mode === 'hold_then_reject') {
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.end(encodeFrame(JSON.stringify({ protocol_version: 1, op: 'hello', ok: false })));
            }
          }, 80);
        } else {
          socket.write(
            encodeFrame(
              JSON.stringify({
                protocol_version: 1,
                op: 'hello',
                channel: 'execution',
                ok: true,
                session_id: 'sess-c41-verified-001',
              })
            )
          );
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    endpoint.cleanup();
  });

  const client = new BrokerClient({
    socketPath: sockPath,
    channel: 'execution',
    handshake: true,
    handshakeTimeoutMs: 1000,
  });

  const p1 = client.connect();
  // Immediately after connect() starts (and even after socket connect before hello completes),
  // client must NOT be connected and must reject both concurrent connect() and sendRequest().
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.connected, false);
  await assert.rejects(() => client.connect(), (err) => err.code === 'ERR_CONNECT_IN_PROGRESS');
  await assert.rejects(() => client.sendRequest({ op: 'get_status' }), (err) => err.code === 'ERR_NOT_CONNECTED');

  await assert.rejects(() => p1);
  assert.equal(client.connected, false);
  assert.equal(client.sessionId, null);

  // Reconnect cleanly when handshake succeeds
  mode = 'accept';
  await client.connect();
  assert.equal(client.connected, true);
  assert.equal(client.sessionId, 'sess-c41-verified-001');
  await client.close();
});
