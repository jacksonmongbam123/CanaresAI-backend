import zlib from 'node:zlib';

/**
 * Extracts text from a PDF without calling out to an AI model.
 *
 * Most PDFs a business deals with — invoices, tenders, exported reports —
 * already contain their text; sending them to a model to be read is slow,
 * costs quota, and fails the whole upload when the quota runs out. This
 * reads the text directly and leaves the model for the files that genuinely
 * need it: scans and photographs, which hold no text at all.
 *
 * Deliberately dependency-free. It handles uncompressed and Flate-compressed
 * content streams and the four text-showing operators. It does not attempt
 * custom font encodings or cross-reference streams, so the caller must treat
 * a thin result as "no text" and fall back.
 */

/** Pulls every stream payload out of the file, inflating where needed. */
function readStreams(buffer) {
  const streams = [];
  const marker = Buffer.from('stream');
  const endMarker = Buffer.from('endstream');

  let from = 0;
  for (;;) {
    const start = buffer.indexOf(marker, from);
    if (start === -1) break;

    // "endstream" also contains "stream"; skip those matches.
    if (start >= 3 && buffer.slice(start - 3, start + 6).toString('latin1') === 'endstream') {
      from = start + 6;
      continue;
    }

    const end = buffer.indexOf(endMarker, start);
    if (end === -1) break;

    // The dictionary preceding the stream says how it is encoded.
    const dictFrom = Math.max(0, start - 600);
    const dict = buffer.slice(dictFrom, start).toString('latin1');

    let body = buffer.slice(start + marker.length, end);
    // Step over the EOL that must follow the stream keyword.
    if (body[0] === 0x0d && body[1] === 0x0a) body = body.slice(2);
    else if (body[0] === 0x0a || body[0] === 0x0d) body = body.slice(1);

    if (/\/FlateDecode/.test(dict)) {
      try {
        body = zlib.inflateSync(body);
      } catch {
        try {
          body = zlib.inflateRawSync(body);
        } catch {
          from = end + endMarker.length;
          continue; // Encrypted or damaged; nothing readable here.
        }
      }
    } else if (/\/(DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode|RunLengthDecode|LZWDecode)/.test(dict)) {
      from = end + endMarker.length;
      continue; // An image, not text.
    }

    streams.push(body);
    from = end + endMarker.length;
  }

  return streams;
}

/** Turns a PDF literal string's escapes into the characters they stand for. */
function decodeLiteral(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i += 1;
    switch (next) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case '(': out += '('; break;
      case ')': out += ')'; break;
      case '\\': out += '\\'; break;
      case '\n': break; // A line continuation inside the string.
      default:
        if (next >= '0' && next <= '7') {
          let oct = next;
          while (oct.length < 3 && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
            oct += raw[i + 1];
            i += 1;
          }
          out += String.fromCharCode(parseInt(oct, 8));
        } else {
          out += next;
        }
    }
  }
  return out;
}

function decodeHex(raw) {
  const hex = raw.replace(/[^0-9a-fA-F]/g, '');
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

/**
 * Walks one content stream and collects what it draws. Line breaks come from
 * the positioning operators, which is what makes the result readable rather
 * than one long run of words.
 */
function textFromContent(content) {
  const text = content.toString('latin1');
  if (!/\bBT\b/.test(text)) return '';

  let out = '';
  let i = 0;

  const flushLine = () => {
    if (out && !out.endsWith('\n')) out += '\n';
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '(') {
      // Read to the matching ')', honouring escapes and nesting.
      let depth = 1;
      let j = i + 1;
      let raw = '';
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (c === '\\') {
          raw += c + (text[j + 1] ?? '');
          j += 2;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
        raw += c;
        j += 1;
      }
      out += decodeLiteral(raw);
      i = j + 1;
      continue;
    }

    if (ch === '<' && text[i + 1] !== '<') {
      const close = text.indexOf('>', i);
      if (close === -1) break;
      out += decodeHex(text.slice(i + 1, close));
      i = close + 1;
      continue;
    }

    // Positioning and line operators end the current line.
    if (/[A-Za-z*'"]/.test(ch)) {
      let op = '';
      let j = i;
      while (j < text.length && /[A-Za-z0-9*'"]/.test(text[j])) {
        op += text[j];
        j += 1;
      }
      if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'ET' || op === "'" || op === '"') {
        flushLine();
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return out;
}

/** Collapses the runs of blank space that PDF layout leaves behind. */
function tidy(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

/**
 * Returns the text found in a PDF, or an empty string when there is none to
 * find — a scan, an encrypted file, or a layout this reader cannot follow.
 * An empty result is the caller's signal to fall back to the model.
 */
export function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return '';
  if (buffer.slice(0, 5).toString('latin1') !== '%PDF-') return '';

  let collected = '';
  for (const stream of readStreams(buffer)) {
    collected += textFromContent(stream);
    if (collected.length > 2_000_000) break; // A runaway file is not worth reading.
  }

  return tidy(collected);
}

/**
 * Whether the extracted text is substantial enough to use. A few stray
 * characters from a scanned page's stamp are worse than nothing, because
 * they would stop the model being asked.
 */
export function hasUsableText(text, { minChars = 40 } = {}) {
  const t = String(text || '').trim();
  if (t.length < minChars) return false;
  // Guard against a page of punctuation or control characters.
  const letters = (t.match(/[\p{L}\p{N}]/gu) ?? []).length;
  return letters >= minChars / 2;
}
