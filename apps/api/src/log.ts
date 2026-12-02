// Structured JSON logs with a closed set of fields (docs/architecture.md 9). Never logged:
// keys, Authorization or Cookie headers, query strings, database errors (they may hold values
// or connection details) – only codes.

export interface LogFields {
  method?: string;
  route?: string;
  status?: number;
  ms?: number;
  auth?: 'key' | 'session' | 'none';
  key_id?: string;
  params?: Record<string, unknown>;
  code?: string;
  listen?: string;
}

type Sink = (line: string) => void;
let sink: Sink = (line) => process.stdout.write(`${line}\n`);

export function setLogSink(s: Sink): void {
  sink = s;
}

export function log(event: string, f: LogFields = {}): void {
  sink(JSON.stringify({ ts: new Date().toISOString(), event, ...f }));
}
