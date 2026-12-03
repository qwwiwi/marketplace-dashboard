// Names of devices (client_name of /oauth/device/code) end up in the journal every allowed user
// reads: a pasted credential is replaced as a whole, an ordinary name stays as it is.
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { cleanClientName, generateApiKey } from '@mpdash/queries';

const NEUTRAL = 'mpdash CLI';
const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString('base64url');
/** Fixed bytes, so a failure repeats. */
const bytes = (seed: string): Buffer => createHash('sha256').update(seed).digest();
const JWT = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'x', exp: 1 })}.${bytes('sig').toString('base64url')}`;
const KEY = `mpd_${'a1B2c3D4e5F'.repeat(4).slice(0, 43)}`;

describe('cleanClientName', () => {
  it.each([
    ['our key', KEY],
    ['our key, cut', KEY.slice(0, 16)],
    ['our key inside a name', `MacBook ${KEY} Anna`],
    ['our key, upper case prefix', KEY.replace('mpd_', 'MPD_')],
    ['our key with a zero-width space', `${KEY.slice(0, 6)}​${KEY.slice(6)}`],
    ['our key with a line break', `${KEY.slice(0, 5)}\n${KEY.slice(5)}`],
    ['our key in full-width letters', KEY.replace('mpd', 'ｍｐｄ')],
    ['our key behind 90 characters', `${'Anna '.repeat(18)}${KEY}`],
    ['JWT', JWT],
    ['JWT header alone', JWT.slice(0, 30)],
    ['Bearer value', 'Bearer abc123'],
    ['Authorization header', 'authorization: bearer s3cret'],
    ['named secret', 'api_key=hunter2'],
    ['hex token', bytes('hex').toString('hex')],
    ['UUID key (Ozon)', '0f8fad5b-d9cb-469f-a165-70867728950e'],
    ['vendor key', `sk-ant-api03-${bytes('vendor').toString('base64url')}`],
    ['bot token', `1234567890:${bytes('bot').toString('base64url').slice(0, 35)}`],
    ['base64 with padding', bytes('b64').toString('base64')],
  ])('%s: replaced by the neutral name', (_kind, name) => {
    expect(cleanClientName(name)).toBe(NEUTRAL);
  });

  it('random tokens of 32 bytes and a fresh key are always caught', () => {
    for (let i = 0; i < 5000; i += 1) {
      const t = bytes(`t${i}`).toString('base64url');
      expect(cleanClientName(t), t).toBe(NEUTRAL);
    }
    expect(cleanClientName(generateApiKey())).toBe(NEUTRAL);
  });

  it.each([
    'MacBook Anna',
    'claude-code 2.1',
    'mpdash CLI – test-mac',
    'mpdash CLI – MacBook-Pro-Anna.local',
    'MacBook-Pro-16-Anna-Ivanova-Office-2',
    'DESKTOP-7F3K2LQ',
    'mpdash CLI – 3f2a9c1b7d4e',
    'ip-172-31-22-14.eu-central-1.compute.internal',
    'agent-worker-7d9f8b6c5d-x2k4p',
    'Ноутбук бухгалтера, 2 этаж',
    'bearer',
    'Token dashboard',
    'demo agent',
  ])('«%s» stays', (name) => {
    expect(cleanClientName(name)).toBe(name);
  });
});
