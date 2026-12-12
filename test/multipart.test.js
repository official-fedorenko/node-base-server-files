import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundaryOf, parseParams, sanitizeFilename, parseMultipart, MultipartError } from '../lib/multipart.js';

const B = 'XyZ-boundary-123';

/** A multipart body from parts: { name, filename?, type?, body, headers? } (body is a string or a Buffer). */
function build(parts, { boundary = B, preamble = '', epilogue = '' } = {}) {
  const out = [Buffer.from(preamble)];
  for (const p of parts) {
    const disp = `form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}`;
    out.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disp}\r\n${p.type ? `Content-Type: ${p.type}\r\n` : ''}${p.headers ?? ''}\r\n`));
    out.push(Buffer.isBuffer(p.body) ? p.body : Buffer.from(p.body));
    out.push(Buffer.from('\r\n'));
  }
  out.push(Buffer.from(`--${boundary}--\r\n${epilogue}`));
  return Buffer.concat(out);
}

/** An async iterable that yields the buffer in chunks of the given size. */
async function* chunks(buf, size) {
  for (let i = 0; i < buf.length; i += size) {
    yield buf.subarray(i, i + size);
    await new Promise((r) => setImmediate(r)); // chunks arrive at different times, as on a network
  }
}

function memorySink() {
  const sink = { parts: [], got: [], aborted: false, ended: false };
  sink.write = async (b) => { await new Promise((r) => setImmediate(r)); sink.got.push(Buffer.from(b)); };
  sink.end = async () => { sink.ended = true; };
  sink.abort = async () => { sink.aborted = true; };
  sink.data = () => Buffer.concat(sink.got);
  return sink;
}

async function parse(buf, size, opts = {}) {
  const sink = memorySink();
  const infos = [];
  const result = await parseMultipart(chunks(buf, size), {
    boundary: B, maxFileSize: 1024 * 1024,
    onFile: async (info) => { infos.push(info); return sink; },
    ...opts,
  });
  return { result, sink, infos };
}

test('boundaryOf: valid, quoted and invalid headers', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary=abc'), 'abc');
  assert.equal(boundaryOf('Multipart/Form-Data; charset=utf-8; boundary="a b-c"'), 'a b-c');
  assert.equal(boundaryOf('multipart/form-data'), null);
  assert.equal(boundaryOf('multipart/form-data; boundary='), null);
  assert.equal(boundaryOf('multipart/mixed; boundary=abc'), null);
  assert.equal(boundaryOf('multipart/form-data; boundary=' + 'a'.repeat(71)), null);
  assert.equal(boundaryOf('multipart/form-data; boundary="trailing "'), null);
  assert.equal(boundaryOf('multipart/form-data; boundary=a<b'), null);
  assert.equal(boundaryOf(undefined), null);
});

test('parseParams: quoted values keep backslashes and semicolons', () => {
  const { type, params } = parseParams('Form-Data; name="f"; filename="C:\\dir\\a;b.txt"; x=1');
  assert.equal(type, 'form-data');
  assert.equal(params.name, 'f');
  assert.equal(params.filename, 'C:\\dir\\a;b.txt');
  assert.equal(params.x, '1');
});

test('sanitizeFilename: no directories, no control or bidi characters, bounded length', () => {
  assert.equal(sanitizeFilename('C:\\Users\\me\\report.pdf'), 'report.pdf');
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('a\u0000b\r\nc.txt'), 'abc.txt');
  assert.equal(sanitizeFilename('evil\u202Egpj.exe'), 'evilgpj.exe');
  assert.equal(sanitizeFilename('..'), 'file');
  assert.equal(sanitizeFilename('   '), 'file');
  assert.equal(sanitizeFilename('dir/'), 'file');
  assert.equal([...sanitizeFilename('я'.repeat(500))].length, 200);
  assert.equal(sanitizeFilename('файл №1.txt'), 'файл №1.txt');
});

for (const size of [1, 2, 3, 7, 64, 100000]) {
  test(`one file and a field, chunks of ${size} byte(s)`, async () => {
    const content = Buffer.from('hello\r\nworld\r\n--not-the-boundary\r\n--' + B.slice(0, 5) + '\r\nend');
    const body = build([{ name: 'note', body: 'тест' }, { name: 'file', filename: 'a.txt', type: 'text/plain', body: content }], { preamble: 'ignored preamble\r\n', epilogue: 'epilogue' });
    const { result, sink, infos } = await parse(body, size);
    assert.deepEqual({ ...result.fields }, { note: 'тест' });
    assert.deepEqual(result.file, { fieldName: 'file', filename: 'a.txt', contentType: 'text/plain', size: content.length });
    assert.deepEqual(infos, [{ fieldName: 'file', filename: 'a.txt', contentType: 'text/plain' }]);
    assert.ok(sink.data().equals(content));
    assert.equal(sink.ended, true);
    assert.equal(sink.aborted, false);
  });
}

test('binary content with every byte value and CRLF runs survives', async () => {
  const bytes = Buffer.alloc(70000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
  bytes.write('\r\n\r\n--\r\n-', 100);
  const { sink } = await parse(build([{ name: 'file', filename: 'b.bin', body: bytes }]), 997);
  assert.ok(sink.data().equals(bytes));
});

test('an empty file and a body that ends right after the delimiter line', async () => {
  const { result, sink } = await parse(build([{ name: 'file', filename: 'empty.txt', body: '' }]), 5);
  assert.equal(result.file.size, 0);
  assert.equal(sink.data().length, 0);
});

test('no file part: file is null; filename="" counts as no file', async () => {
  const none = await parse(build([{ name: 'a', body: '1' }]), 4);
  assert.equal(none.result.file, null);
  const blank = await parse(build([{ name: 'file', filename: '', type: 'application/octet-stream', body: '' }]), 4);
  assert.equal(blank.result.file, null);
  assert.equal(blank.infos.length, 0);
});

test('filename* wins over filename; %22 and %0D%0A are handled; the path is stripped', async () => {
  const raw = Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="file"; filename="fallback.txt"; filename*=UTF-8''%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82%20%E2%82%AC.txt\r\n\r\nx\r\n--${B}--\r\n`);
  assert.equal((await parse(raw, 9)).result.file.filename, 'привет €.txt');
  const quoted = build([{ name: 'file', filename: 'a%22b%0D%0A.txt', body: 'x' }]);
  assert.equal((await parse(quoted, 9)).result.file.filename, 'a"b.txt');
  const path = build([{ name: 'file', filename: 'C:\\temp\\..\\secret.txt', body: 'x' }]);
  assert.equal((await parse(path, 9)).result.file.filename, 'secret.txt');
});

test('the part content type is validated', async () => {
  assert.equal((await parse(build([{ name: 'file', filename: 'a', type: 'Image/PNG; x=y', body: 'x' }]), 50)).result.file.contentType, 'image/png');
  assert.equal((await parse(build([{ name: 'file', filename: 'a', type: 'not a type', body: 'x' }]), 50)).result.file.contentType, 'application/octet-stream');
  assert.equal((await parse(build([{ name: 'file', filename: 'a', body: 'x' }]), 50)).result.file.contentType, 'application/octet-stream');
});

const fails = async (promise, status, code) => {
  await assert.rejects(promise, (err) => err instanceof MultipartError && err.status === status && (code === undefined || err.code === code), `expected ${status} ${code ?? ''}`);
};

test('a second file is refused and the first sink is aborted', async () => {
  const body = build([{ name: 'file', filename: 'a', body: 'one' }, { name: 'file', filename: 'b', body: 'two' }]);
  const sink = memorySink();
  await fails(parseMultipart(chunks(body, 16), { boundary: B, maxFileSize: 100, onFile: async () => sink }), 400, 'too_many_files');
  assert.equal(sink.ended, true); // the first file was complete
});

test('a file over the limit gives 413 and aborts the sink', async () => {
  const body = build([{ name: 'file', filename: 'a', body: Buffer.alloc(5000, 1) }]);
  const sink = memorySink();
  await fails(parseMultipart(chunks(body, 300), { boundary: B, maxFileSize: 1000, onFile: async () => sink }), 413, 'too_large');
  assert.equal(sink.aborted, true);
  assert.ok(sink.data().length <= 1000, 'nothing beyond the limit reaches the sink');
});

test('a field over the limit, too many fields, oversized headers', async () => {
  await fails(parse(build([{ name: 'a', body: 'x'.repeat(100) }]), 50, { maxFieldSize: 10 }), 413, 'field_too_large');
  await fails(parse(build([{ name: 'a', body: '1' }, { name: 'b', body: '2' }, { name: 'c', body: '3' }]), 50, { maxFields: 2 }), 400, 'too_many_fields');
  await fails(parse(build([{ name: 'file', filename: 'a', body: 'x', headers: `X-Big: ${'h'.repeat(9000)}\r\n` }]), 500), 431);
});

test('malformed bodies are 400', async () => {
  const good = build([{ name: 'file', filename: 'a', body: 'content' }]);
  await fails(parse(good.subarray(0, good.length - 12), 8), 400, 'bad_multipart'); // truncated: no closing delimiter
  await fails(parse(Buffer.alloc(0), 8), 400);
  await fails(parse(Buffer.from('just some text'), 4), 400);
  await fails(parse(Buffer.from(`--${B}\r\nContent-Type: text/plain\r\n\r\nx\r\n--${B}--\r\n`), 6), 400); // no Content-Disposition
  await fails(parse(Buffer.from(`--${B}\r\nContent-Disposition: attachment; name="a"\r\n\r\nx\r\n--${B}--\r\n`), 6), 400);
  await fails(parse(Buffer.from(`--${B}\r\n\r\nx\r\n--${B}--\r\n`), 6), 400); // a part with no headers
  await fails(parse(Buffer.from(`--${B}garbage\r\nContent-Disposition: form-data; name="a"\r\n\r\nx\r\n--${B}--\r\n`), 6), 400);
  await fails(parse(Buffer.from(`--${B}\r\n bad-fold: x\r\n\r\n`), 6), 400);
});

test('the sink is aborted when the input stream fails', async () => {
  const body = build([{ name: 'file', filename: 'a', body: 'x'.repeat(2000) }]);
  const sink = memorySink();
  async function* broken() {
    yield body.subarray(0, 600);
    throw Object.assign(new Error('closed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  }
  await fails(parseMultipart(broken(), { boundary: B, maxFileSize: 1e6, onFile: async () => sink }), 400);
  assert.equal(sink.aborted, true);
});

test('errors from the sink pass through unchanged; a refusing onFile stops the parse', async () => {
  const body = build([{ name: 'file', filename: 'a', body: 'abc' }]);
  const boom = new Error('disk full');
  await assert.rejects(parseMultipart(chunks(body, 10), { boundary: B, maxFileSize: 1e6, onFile: async () => ({ write: async () => { throw boom; }, end: async () => {}, abort: async () => {} }) }), (e) => e === boom);
  const refuse = new Error('refused');
  await assert.rejects(parseMultipart(chunks(body, 10), { boundary: B, maxFileSize: 1e6, onFile: async () => { throw refuse; } }), (e) => e === refuse);
});

test('backpressure: the parser waits for each write', async () => {
  const body = build([{ name: 'file', filename: 'a', body: Buffer.alloc(5000, 7) }]);
  let inFlight = 0;
  let overlap = false;
  const sink = {
    write: async () => { if (++inFlight > 1) overlap = true; await new Promise((r) => setTimeout(r, 1)); inFlight--; },
    end: async () => {},
  };
  await parseMultipart(chunks(body, 400), { boundary: B, maxFileSize: 1e6, onFile: async () => sink });
  assert.equal(overlap, false);
});
