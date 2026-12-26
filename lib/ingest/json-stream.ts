/**
 * Reads the objects of one array out of a large JSON response, one at a time, without ever holding the
 * whole document: some job boards are a single 50 MB response and the host has 512 MB for everything.
 * `key` names a top-level property holding the array ("jobs"); null means the document is the array.
 * Works on bytes: in UTF-8 the structural characters never occur inside a multi-byte character.
 * Throws when the document is cut short or isn't JSON, so a broken response never looks like a short list.
 */
export async function* jsonArrayItems(body: AsyncIterable<Uint8Array>, key: string | null): AsyncGenerator<unknown> {
  const QUOTE = 34, BACKSLASH = 92, COMMA = 44, OPEN_ARR = 91, CLOSE_ARR = 93, OPEN_OBJ = 123, CLOSE_OBJ = 125;
  const itemDepth = key === null ? 1 : 2; // depth just inside the array we want
  let depth = 0, inString = false, escaped = false, inTarget = false, started = false, ended = false;
  let name: Uint8Array[] = []; // the last string seen at depth 1: the property name when an array opens
  let item: Uint8Array[] | null = null; // pieces of the element being read
  const text = (parts: Uint8Array[]) => Buffer.concat(parts).toString("utf8");

  for await (const chunk of body) {
    let itemFrom = 0, nameFrom = 0; // where the current element / string continues in this chunk
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === BACKSLASH) escaped = true;
        else if (c === QUOTE) {
          inString = false;
          if (depth === 1 && key !== null) name.push(chunk.slice(nameFrom, i));
        }
        continue;
      }
      if (c <= 32) continue;
      if (ended) throw new Error("unexpected data after the JSON document");
      if (!started) {
        if (c !== OPEN_ARR && c !== OPEN_OBJ) throw new Error("response is not JSON");
        started = true;
      }
      if (c === QUOTE) {
        inString = true;
        if (depth === 1 && key !== null) { name = []; nameFrom = i + 1; }
      } else if (c === OPEN_OBJ || c === OPEN_ARR) {
        if (inTarget && depth === itemDepth && !item) { item = []; itemFrom = i; }
        if (c === OPEN_ARR && depth === itemDepth - 1 && (key === null || text(name) === key)) inTarget = true;
        depth++;
      } else if (c === CLOSE_OBJ || c === CLOSE_ARR) {
        depth--;
        if (item && depth === itemDepth) {
          item.push(chunk.subarray(itemFrom, i + 1));
          const raw = text(item);
          item = null;
          yield JSON.parse(raw);
        } else if (inTarget && depth < itemDepth) inTarget = false;
        if (depth === 0) ended = true;
      } else if (c === COMMA && depth === 1) name = [];
    }
    // Copy what carries over, so a small leftover doesn't keep the whole network chunk alive.
    if (item) item.push(chunk.slice(itemFrom));
    if (inString && depth === 1 && key !== null) name.push(chunk.slice(nameFrom));
  }
  if (!ended) throw new Error("response ended before the JSON document did");
}
