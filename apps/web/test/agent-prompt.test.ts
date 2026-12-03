// The agent prompt of «Подключения и API» and its copy in docs/api/cli-login.md are the same text,
// it installs the CLI from the cabinet itself and never carries a key; journal labels.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { agentPrompt } from '../src/lib/agent-prompt.ts';
import { cancelNotice, eventTitle, eventWho, journalParams, statusClass, surfaceLabel } from '../src/lib/journal-view.ts';

const DOC = join(import.meta.dirname, '..', '..', '..', 'docs', 'api', 'cli-login.md');

describe('agent prompt', () => {
  it('docs/api/cli-login.md quotes the prompt of the cabinet verbatim', () => {
    const doc = readFileSync(DOC, 'utf8');
    expect(doc).toContain(`\`\`\`text\n${agentPrompt('https://mpdash.example.com', 'Marketplace Dashboard')}\n\`\`\``);
  });

  it('installs from the given cabinet, runs login, mcp and whoami, has no key and stays short', () => {
    const p = agentPrompt('https://cabinet.example', 'Лавка');
    expect(p).toContain('к моему кабинету Лавка через CLI mpdash');
    expect(p).toContain('curl -fsSL https://cabinet.example/cli/mpdash.mjs');
    for (const step of ['mpdash login', 'mpdash mcp', 'mpdash whoami', '«Разрешить»']) expect(p).toContain(step);
    expect(p).not.toMatch(/mpd_[0-9A-Za-z]/);
    expect(p.split('\n').length).toBeLessThanOrEqual(15);
  });

  it('sends the owner the 6-digit code to type on «Подключения и API», the link only as a fallback', () => {
    const login = agentPrompt('https://cabinet.example', 'Лавка').split('\n').find((l) => l.includes('6-значный код')) ?? '';
    expect(login).toContain('открой в кабинете «Подключения и API» и введи этот код');
    expect(login).toMatch(/ссылк.*запасн/i);
    expect(login.indexOf('6-значный код')).toBeLessThan(login.search(/ссылк/i));
  });

});

describe('journal view', () => {
  it('titles, surfaces, status colours, who', () => {
    expect(eventTitle({ kind: 'request', endpoint: 'tools/call get_summary' })).toBe('tools/call get_summary');
    expect(eventTitle({ kind: 'device.approved', endpoint: '/device' })).toBe('Подключение разрешено');
    // Dropped journal rows are shown as a gap, not as a request.
    expect(eventTitle({ kind: 'request', endpoint: null, detail: 'journal_dropped:17' })).toBe('Не записано в журнал запросов этого устройства: 17 (очередь записи была переполнена)');
    expect(eventTitle({ kind: 'request', endpoint: null, detail: 'journal_dropped:x' })).toBe('запрос');
    expect(surfaceLabel('mcp')).toBe('MCP');
    expect(statusClass(200, null)).toBe('good');
    expect(statusClass(200, 'tool_error')).toBe('warn');
    expect(statusClass(401, null)).toBe('bad');
    expect(statusClass(429, null)).toBe('warn');
    expect(statusClass(null, null)).toBe('');
    expect(eventWho({ clientName: null, actor: 'owner@test.invalid' })).toBe('owner@test.invalid');
  });

  it('query of the journal: a uuid and a positive id only', () => {
    expect(journalParams({ device: '0E9B2A4C-1111-4111-8111-111111111111', before: '42' })).toEqual({ device: '0e9b2a4c-1111-4111-8111-111111111111', before: '42' });
    expect(journalParams({ device: "x' or 1=1", before: '-1' })).toEqual({ device: null, before: null });
    expect(journalParams({ device: ['a', 'b'], before: ['0'] })).toEqual({ device: null, before: null });
  });

  it('«Отменить» says what happened – cancelled, too late (use «Отключить»), busy; anything else shows nothing', () => {
    expect(cancelNotice({ cancel: 'cancelled' })).toMatchObject({ error: false });
    expect(cancelNotice({ cancel: 'gone' })?.text).toContain('«Отключить»');
    expect(cancelNotice({ cancel: 'busy' })?.text).toContain('через минуту');
    expect(cancelNotice({ cancel: 'forbidden' })).toMatchObject({ error: true });
    expect(cancelNotice({ cancel: '<script>' })).toBeNull();
    expect(cancelNotice({})).toBeNull();
    expect(eventTitle({ kind: 'device.denied', endpoint: '/connections', detail: 'cancelled' })).toBe('Разрешение отменено до выдачи ключа');
  });
});
