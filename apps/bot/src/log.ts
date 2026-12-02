// Structured JSON logs with a closed set of fields. Never logged: message text, names,
// usernames, the token, request URLs (they hold the token) or error messages from outside.

export interface LogFields {
  user_id?: number;
  action?: string;
  method?: string;
  status?: number;
  code?: string;
  count?: number;
}

type Sink = (line: string) => void;
let sink: Sink = (line) => process.stdout.write(`${line}\n`);

export function setLogSink(s: Sink): void {
  sink = s;
}

export function log(event: string, f: LogFields = {}): void {
  sink(JSON.stringify({ ts: new Date().toISOString(), event, ...f }));
}
