// /api/docs – the reference rendered on the server from the OpenAPI document: no scripts, no
// third-party assets, CSP with the hash of the only inline style. Shown only to a
// signed-in allowed user or with an API key.
import { createHash } from 'node:crypto';

import { z } from 'zod';

const Param = z.object({
  name: z.string(),
  in: z.string(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
});
const Op = z.object({
  summary: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  parameters: z.array(Param).optional(),
});
const Doc = z.object({
  info: z.object({ title: z.string(), version: z.string(), description: z.string().optional() }),
  paths: z.record(z.string(), z.object({ get: Op.optional() })),
});

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function typeOf(schema: Record<string, unknown> | undefined): string {
  if (!schema) return '';
  const e = schema.enum;
  if (Array.isArray(e)) return e.map(String).join(' | ');
  const t = schema.type;
  let s = Array.isArray(t) ? t.map(String).join(' | ') : typeof t === 'string' ? t : 'value';
  if (t === 'array' && typeof schema.items === 'object' && schema.items !== null) {
    const items = schema.items as Record<string, unknown>;
    s = `list of ${typeOf(items)}`;
  }
  const bounds: string[] = [];
  if (typeof schema.minimum === 'number') bounds.push(`≥ ${schema.minimum}`);
  if (typeof schema.maximum === 'number') bounds.push(`≤ ${schema.maximum}`);
  return bounds.length ? `${s} (${bounds.join(', ')})` : s;
}

/** Default value as separate code words (a JSON array in one code element cannot wrap). */
function defaults(v: unknown): string {
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => `<code>${esc(typeof x === 'string' ? x : JSON.stringify(x))}</code>`).join(', ');
}

const CSS = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1b1f24; --muted: #57606a; --line: #d0d7de; --code: #f3f4f6; --accent: #0b5cad; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --fg: #e6edf3; --muted: #9da7b3; --line: #30363d; --code: #161b22; --accent: #58a6ff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 960px; margin: 0 auto; padding: 24px 16px 48px; }
h1 { font-size: 1.6rem; margin: 0 0 8px; }
h2 { font-size: 1.15rem; margin: 32px 0 8px; border-top: 1px solid var(--line); padding-top: 24px; }
p, li { color: var(--fg); }
.muted { color: var(--muted); }
code { background: var(--code); padding: 1px 5px; border-radius: 4px; font-size: .9em; }
.path, pre { display: block; padding: 8px 10px; white-space: pre; overflow-x: auto; background: var(--code); border-radius: 4px; }
.path { font-size: 1rem; }
pre code { padding: 0; }
.method { font-weight: 700; color: var(--accent); margin-right: 6px; }
.table { width: 100%; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: .92rem; }
th, td { text-align: left; vertical-align: top; padding: 6px 8px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; }
td:first-child { white-space: nowrap; }
a { color: var(--accent); }
`;

export function docsPage(openapi: unknown, publicUrl = 'https://YOUR_DOMAIN'): { html: string; csp: string } {
  const d = Doc.parse(openapi);
  const parts: string[] = [];
  for (const [path, item] of Object.entries(d.paths)) {
    const op = item.get;
    if (!op) continue;
    const rows = (op.parameters ?? [])
      .map(
        (p) =>
          `<tr><td><code>${esc(p.name)}</code></td><td>${esc(p.in)}${p.required ? ', required' : ''}</td>` +
          `<td>${esc(typeOf(p.schema))}${p.schema && 'default' in p.schema ? `, default ${defaults(p.schema.default)}` : ''}</td>` +
          `<td>${esc(p.description ?? '')}</td></tr>`,
      )
      .join('');
    parts.push(
      `<section><h2>${esc(op.summary ?? path)}</h2>` +
        `<code class="path"><span class="method">GET</span>${esc(path)}</code>` +
        `<p>${esc(op.description ?? '')}</p>` +
        (rows
          ? `<div class="table"><table><thead><tr><th>Parameter</th><th>In</th><th>Type</th><th>Description</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : '<p class="muted">No parameters.</p>') +
        '</section>',
    );
  }
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${esc(d.info.title)}</title><style>${CSS}</style></head><body><main>` +
    `<h1>${esc(d.info.title)}</h1><p class="muted">Version ${esc(d.info.version)} · OpenAPI 3.1: <a href="/api/v1/openapi.json">/api/v1/openapi.json</a></p>` +
    `<p>${esc(d.info.description ?? '')}</p>` +
    `<p>Request:</p><pre><code>curl -H "Authorization: Bearer $MPDASH_API_KEY" \\\n  "${esc(publicUrl)}/api/v1/summary?period=week"</code></pre>` +
    `${parts.join('')}</main></body></html>`;
  const hash = createHash('sha256').update(CSS, 'utf8').digest('base64');
  const csp = `default-src 'none'; style-src 'sha256-${hash}'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  return { html, csp };
}
