// Incremental splitter of a top-level JSON array into the texts of its elements.
// A WB statistics page (supplier/orders, supplier/sales) holds up to 80 000 rows and has no
// page size parameter; parsed at once with its raw copy, Zod copy and SQL parameters it takes
// more than the V8 heap of the worker. The splitter lets the
// client hand the rows over in small batches while the body is still being read.

export class JsonArraySplitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonArraySplitError';
  }
}

const WS = new Set([' ', '\t', '\n', '\r']);

/**
 * Feed text chunks with push(); each call returns the elements completed so far (JSON text of
 * one element each, not parsed). end() checks that the array was closed. Memory held between
 * calls: the unfinished element only.
 */
export class JsonArraySplitter {
  /** 0 before '[', 1 inside the array between elements, 2 inside an element, 3 after ']'. */
  private state = 0;
  private depth = 0;
  private inString = false;
  private escape = false;
  /** The element is a scalar (number, true, false, null): it ends at ',' ']' or whitespace. */
  private scalar = false;
  private pending = '';
  private expectValue = true;
  // At least one element was opened (a ']' right after ',' is a trailing comma).
  private seen = false;

  push(chunk: string): string[] {
    const out: string[] = [];
    let start = this.state === 2 ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk.charAt(i);
      if (this.state === 2) {
        if (this.inString) {
          if (this.escape) this.escape = false;
          else if (ch === '\\') this.escape = true;
          else if (ch === '"') {
            this.inString = false;
            if (this.depth === 0) this.finish(out, chunk, start, i + 1);
          }
          continue;
        }
        if (this.scalar) {
          if (ch === ',' || ch === ']' || WS.has(ch)) {
            this.finish(out, chunk, start, i);
            i -= 1; // the delimiter is handled in state 1
          }
          continue;
        }
        if (ch === '"') this.inString = true;
        else if (ch === '{' || ch === '[') this.depth += 1;
        else if (ch === '}' || ch === ']') {
          this.depth -= 1;
          if (this.depth === 0) this.finish(out, chunk, start, i + 1);
        }
        continue;
      }
      if (WS.has(ch)) continue;
      if (this.state === 0) {
        if (ch !== '[') throw new JsonArraySplitError('not an array');
        this.state = 1;
        continue;
      }
      if (this.state === 3) throw new JsonArraySplitError('text after the array');
      // state 1: between elements
      if (ch === ']') {
        if (this.expectValue && this.seen) throw new JsonArraySplitError('trailing comma');
        this.state = 3;
        continue;
      }
      if (ch === ',') {
        if (this.expectValue) throw new JsonArraySplitError('missing element');
        this.expectValue = true;
        continue;
      }
      if (!this.expectValue) throw new JsonArraySplitError('missing comma');
      this.state = 2;
      this.expectValue = false;
      this.seen = true;
      start = i;
      this.depth = 0;
      this.scalar = false;
      if (ch === '"') this.inString = true;
      else if (ch === '{' || ch === '[') this.depth = 1;
      else this.scalar = true;
    }
    if (this.state === 2 && start >= 0) this.pending += chunk.slice(start);
    return out;
  }

  /** Call when the body is complete: throws unless the array was closed. */
  end(): void {
    if (this.state === 3) return;
    throw new JsonArraySplitError(this.state === 0 ? 'empty body' : 'array not closed');
  }

  private finish(out: string[], chunk: string, start: number, endExclusive: number): void {
    out.push(this.pending + chunk.slice(Math.max(start, 0), endExclusive));
    this.pending = '';
    this.state = 1;
    this.scalar = false;
    this.depth = 0;
  }
}
