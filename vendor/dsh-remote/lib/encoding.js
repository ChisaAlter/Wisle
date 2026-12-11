/**
 * Lazy text encoding helpers backed by `iconv-lite`.
 * UTF-8 paths never load `iconv-lite` into memory.
 */

let iconvPromise = null
async function loadIconv() {
  if (!iconvPromise) iconvPromise = import('iconv-lite').then((m) => m.default || m)
  return iconvPromise
}

function resolveNonUtf8(enc) {
  return enc && !/^utf-?8$/i.test(String(enc)) ? String(enc).toLowerCase() : null
}

/**
 * Decode a Buffer into a string, loading `iconv-lite` only for non-UTF-8 encodings.
 * @param {Buffer} buf
 * @param {string | undefined | null} enc
 * @returns {Promise<string>}
 */
export async function decodeBuf(buf, enc) {
  const e = resolveNonUtf8(enc)
  if (!e) return buf.toString('utf8')
  const iconv = await loadIconv()
  return iconv.decode(buf, e)
}

/**
 * Encode a string into a Buffer, loading `iconv-lite` only for non-UTF-8 encodings.
 * @param {unknown} s
 * @param {string | undefined | null} enc
 * @returns {Promise<Buffer>}
 */
export async function encodeText(s, enc) {
  const e = resolveNonUtf8(enc)
  if (!e) return Buffer.from(String(s), 'utf8')
  const iconv = await loadIconv()
  return iconv.encode(String(s), e)
}
