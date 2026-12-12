// Streaming multipart/form-data parser without dependencies (RFC 7578, with the HTML-spec quirks of browsers).
// It reads an async-iterable of Buffers (an http request), keeps only a small tail in memory, and hands the file
// body to a sink chunk by chunk, awaiting the sink: so a slow disk slows down the client (backpressure).
// The module is independent of the core: errors carry an HTTP status in `status`, the caller maps them.

export class MultipartError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'MultipartError';
    this.status = status;
    this.code = code;
  }
}

const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');
const BOUNDARY_RE = /^[0-9A-Za-z'()+_,\-./:=? ]{1,70}$/;
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/** The boundary from a Content-Type header, or null if the type is not multipart/form-data or the boundary is invalid. */
export function boundaryOf(contentType) {
  const text = String(contentType ?? '');
  if (text.split(';')[0].trim().toLowerCase() !== 'multipart/form-data') return null;
  const m = /;\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(text);
  const boundary = m ? (m[1] ?? m[2]) : '';
  if (!BOUNDARY_RE.test(boundary) || boundary.endsWith(' ')) return null;
  return boundary;
}

/** Parameters of a header value like `form-data; name="a"; filename="b"`: { type, params } with lower-case parameter names. */
export function parseParams(value) {
  const params = Object.create(null);
  let i = String(value).indexOf(';');
  const type = (i < 0 ? String(value) : String(value).slice(0, i)).trim().toLowerCase();
  if (i < 0) return { type, params };
  const s = String(value);
  while (i >= 0 && i < s.length) {
    i++; // skip ';'
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    const eq = s.indexOf('=', i);
    const semi = s.indexOf(';', i);
    if (eq < 0 || (semi >= 0 && semi < eq)) { i = semi; continue; } // a parameter without a value: skip
    const key = s.slice(i, eq).trim().toLowerCase();
    i = eq + 1;
    let val;
    if (s[i] === '"') {
      // Browsers do not escape with a backslash (a Windows path keeps its backslashes): the value ends at the next quote.
      const end = s.indexOf('"', i + 1);
      if (end < 0) { val = s.slice(i + 1); i = s.length; } else { val = s.slice(i + 1, end); i = s.indexOf(';', end); }
    } else {
      const end = s.indexOf(';', i);
      val = (end < 0 ? s.slice(i) : s.slice(i, end)).trim();
      i = end;
    }
    if (key && !(key in params)) params[key] = val;
  }
  return { type, params };
}

/** RFC 5987 value `UTF-8''%E2%82%AC.txt`; null if it cannot be decoded. */
function decodeExtValue(value) {
  const m = /^([A-Za-z0-9-]+)'[^']*'(.*)$/.exec(value);
  if (!m) return null;
  const charset = m[1].toLowerCase();
  if (charset !== 'utf-8' && charset !== 'iso-8859-1') return null;
  try {
    const bytes = Buffer.from(m[2].replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return charset === 'utf-8' ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('latin1');
  } catch {
    return null;
  }
}

/**
 * A safe display name from a client-supplied file name: no directories, no control or bidi-override characters,
 * at most 200 characters. The name is only metadata (the file lives on disk under a generated id).
 */
export function sanitizeFilename(raw) {
  let name = String(raw ?? '');
  name = name.slice(name.search(/[^/\\]*$/)); // the last path component
  name = name.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩﻿]/g, '').trim();
  const chars = [...name];
  if (chars.length > 200) name = chars.slice(0, 200).join('');
  if (!name || name === '.' || name === '..') return 'file';
  return name;
}

function parsePartHeaders(text) {
  const headers = Object.create(null);
  for (const line of text.split('\r\n')) {
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 1 || /^[ \t]/.test(line)) throw new MultipartError(400, 'Invalid multipart part header', 'bad_multipart');
    headers[line.slice(0, colon).trim().toLowerCase()] ??= line.slice(colon + 1).trim();
  }
  const disposition = headers['content-disposition'];
  if (!disposition) throw new MultipartError(400, 'A multipart part has no Content-Disposition', 'bad_multipart');
  const { type, params } = parseParams(disposition);
  if (type !== 'form-data' || params.name === undefined) throw new MultipartError(400, 'Invalid Content-Disposition of a multipart part', 'bad_multipart');
  const unquote = (v) => v.replace(/%22/g, '"').replace(/%0[DdAa]/g, ''); // what browsers do for quotes and line breaks
  let filename = null;
  if (params['filename*'] !== undefined) filename = decodeExtValue(params['filename*']);
  if (filename === null && params.filename !== undefined) filename = unquote(params.filename);
  const mime = parseParams(headers['content-type'] ?? '').type;
  // A browser form with no file chosen sends filename="": that is "no file", not a nameless file.
  if (filename === '') filename = null;
  return {
    name: unquote(params.name),
    filename: filename === null ? null : sanitizeFilename(filename),
    contentType: MIME_RE.test(mime) ? mime : 'application/octet-stream',
  };
}

/**
 * Parses a multipart body.
 *   stream     async iterable of Buffers (http.IncomingMessage)
 *   boundary   from boundaryOf()
 *   onFile     async (info: {fieldName, filename, contentType}) => sink; sink = { write(buf), end(), abort?() }
 *              (throw from onFile to refuse the file)
 *   maxFileSize, maxFiles (default 1), maxFields (20), maxFieldSize (64 KiB), maxHeaderSize (8 KiB)
 * Returns { fields, file } where file is { fieldName, filename, contentType, size } or null.
 * On any failure the open sink gets abort() and a MultipartError (or the original error) is thrown.
 */
export async function parseMultipart(stream, opts) {
  const { boundary, onFile, maxFileSize } = opts;
  const maxFiles = opts.maxFiles ?? 1;
  const maxFields = opts.maxFields ?? 20;
  const maxFieldSize = opts.maxFieldSize ?? 64 * 1024;
  const maxHeaderSize = opts.maxHeaderSize ?? 8 * 1024;
  const maxTotal = maxFileSize * maxFiles + maxFields * maxFieldSize + 64 * 1024;
  const delim = Buffer.from(`\r\n--${boundary}`);
  const hold = delim.length - 1;

  const fields = Object.create(null);
  let file = null;
  let fileCount = 0;
  let fieldCount = 0;
  let state = 'preamble'; // preamble, after, headers, body, done
  let buf = CRLF; // a virtual CRLF in front: the first delimiter is then recognized like any other
  let part = null; // { sink, size } for a file or { chunks, size, name } for a field
  let total = 0;

  const bad = (message = 'Invalid multipart body') => new MultipartError(400, message, 'bad_multipart');

  async function emit(data) {
    if (!data.length) return;
    part.size += data.length;
    if (part.sink) {
      if (part.size > maxFileSize) throw new MultipartError(413, 'The file is too large', 'too_large');
      await part.sink.write(data);
    } else {
      if (part.size > maxFieldSize) throw new MultipartError(413, 'A form field is too large', 'field_too_large');
      part.chunks.push(data);
    }
  }

  async function finishPart() {
    if (part.sink) {
      await part.sink.end();
      file.size = part.size;
    } else {
      fields[part.name] = Buffer.concat(part.chunks).toString('utf8');
    }
    part = null;
  }

  async function step() {
    for (;;) {
      if (state === 'preamble') {
        const i = buf.indexOf(delim);
        if (i < 0) { buf = buf.subarray(Math.max(0, buf.length - hold)); return; }
        buf = buf.subarray(i + delim.length);
        state = 'after';
      } else if (state === 'after') {
        if (buf.length < 2) return;
        if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; buf = Buffer.alloc(0); return; }
        let k = 0;
        while (k < buf.length && (buf[k] === 0x20 || buf[k] === 0x09)) k++; // transport padding
        if (k > 64) throw bad();
        if (buf.length < k + 2) return;
        if (buf[k] !== 0x0d || buf[k + 1] !== 0x0a) throw bad();
        buf = buf.subarray(k + 2);
        state = 'headers';
      } else if (state === 'headers') {
        let end = buf.indexOf(HEADER_END);
        let headerText;
        if (buf.length >= 2 && buf[0] === 0x0d && buf[1] === 0x0a) throw bad('A multipart part has no headers');
        if (end < 0) {
          if (buf.length > maxHeaderSize) throw new MultipartError(431, 'Multipart part headers are too large', 'bad_multipart');
          return;
        }
        if (end > maxHeaderSize) throw new MultipartError(431, 'Multipart part headers are too large', 'bad_multipart');
        headerText = buf.subarray(0, end).toString('utf8');
        buf = buf.subarray(end + HEADER_END.length);
        const info = parsePartHeaders(headerText);
        if (info.filename !== null) {
          if (++fileCount > maxFiles) throw new MultipartError(400, maxFiles === 1 ? 'Only one file per request is allowed' : 'Too many files', 'too_many_files');
          file = { fieldName: info.name, filename: info.filename, contentType: info.contentType, size: 0 };
          const sink = await onFile({ fieldName: info.name, filename: info.filename, contentType: info.contentType });
          part = { sink, size: 0 };
        } else {
          if (++fieldCount > maxFields) throw new MultipartError(400, 'Too many form fields', 'too_many_fields');
          part = { chunks: [], size: 0, name: info.name };
        }
        state = 'body';
      } else if (state === 'body') {
        const i = buf.indexOf(delim);
        if (i >= 0) {
          await emit(buf.subarray(0, i));
          buf = buf.subarray(i + delim.length);
          await finishPart();
          state = 'after';
        } else {
          const safe = buf.length - hold;
          if (safe > 0) { await emit(buf.subarray(0, safe)); buf = buf.subarray(safe); }
          return;
        }
      } else {
        buf = Buffer.alloc(0); // done: the epilogue is discarded
        return;
      }
    }
  }

  try {
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > maxTotal) throw new MultipartError(413, 'The request is too large', 'too_large');
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      await step();
    }
    if (state !== 'done') throw bad('The multipart body ended unexpectedly');
  } catch (err) {
    if (part?.sink) { try { await part.sink.abort?.(err); } catch { /* the original error matters more */ } }
    if (err instanceof MultipartError) throw err;
    if (err?.code === 'ERR_STREAM_PREMATURE_CLOSE' || err?.code === 'ECONNRESET' || err?.code === 'ERR_STREAM_DESTROYED') throw bad('The request was aborted');
    throw err;
  }
  return { fields, file };
}
