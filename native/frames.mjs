// Chrome Native Messaging: native-endian uint32 length + UTF-8 JSON.
// Use the same framing on the private socket, with one request per connection.
export const requestLimit = 1024 * 1024;
export const replyLimit = 16 * 1024 * 1024;
export const timeout = 60_000;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isObject(value) {
  return value !== null && typeof value === "object";
}

/**
 * @param {unknown} message
 * @param {number} limit
 */
export function frame(message, limit) {
  const json = JSON.stringify(message);
  const size = Buffer.byteLength(json);
  if (size > limit) throw Error(`pi-browse message exceeds ${limit} bytes`);
  const data = Buffer.allocUnsafe(4 + size);
  new Uint32Array(data.buffer, data.byteOffset, 1)[0] = size;
  data.write(json, 4);
  return data;
}

/**
 * @param {AsyncIterable<Buffer>} stream
 * @param {number} limit
 * @returns {AsyncGenerator<unknown, void, void>}
 */
export async function* frames(stream, limit) {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const length = new Uint32Array(1);
  const header = Buffer.from(length.buffer);
  let target = header;
  let used = 0;
  for await (const chunk of stream) {
    let offset = 0;
    while (offset < chunk.length) {
      const n = chunk.copy(target, used, offset);
      offset += n;
      used += n;
      if (used !== target.length) continue;
      if (target === header) {
        if (!length[0] || length[0] > limit) throw Error("Invalid pi-browse frame length");
        target = Buffer.allocUnsafe(length[0]);
      } else {
        yield JSON.parse(utf8.decode(target));
        target = header;
      }
      used = 0;
    }
  }
  if (used || target !== header) throw Error("Truncated pi-browse frame");
}
