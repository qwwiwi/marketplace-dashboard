// «Подключения и API» (docs/api/cli-login.md): the code of a device
// login typed right here, the prompt for the seller's own AI agent,
// connected CLIs and agents with «Отключить», the journal of API events.
// A separate route linked from «Настройки» and the side menu of a wide screen.
import type { Metadata } from 'next';

import { listApiEvents, listApiKeys, listApprovedDevices, listConnections } from '@mpdash/queries';
import { brand } from '@mpdash/queries/brand';

import { ErrorNotice } from '@/components/metric.tsx';
import { agentPrompt } from '@/lib/agent-prompt.ts';
import { db } from '@/lib/db.ts';
import { publicUrls } from '@/lib/env.ts';
import { mskDateTime } from '@/lib/format.ts';
import { cancelNotice, eventTitle, eventWho, journalParams, statusClass, surfaceLabel } from '@/lib/journal-view.ts';
import { requireAllowed } from '@/lib/session.ts';

import { cancelApproved, revokeDevice } from './actions.ts';
import { ConnectCode } from './connect-code.tsx';
import { CopyButton } from './copy-button.tsx';

export const metadata: Metadata = { title: 'Подключения и API' };

const STATUS = {
  active: { text: 'подключено', cls: 'good' },
  expired: { text: 'срок истёк', cls: 'warn' },
  revoked: { text: 'отключено', cls: 'bad' },
} as const;

const PAGE = 30;

export default async function ConnectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const viewer = await requireAllowed();
  const sp = await searchParams;
  const q = journalParams(sp);
  const notice = cancelNotice(sp);
  let data: [
    Awaited<ReturnType<typeof listConnections>>,
    Awaited<ReturnType<typeof listApiKeys>>,
    Awaited<ReturnType<typeof listApiEvents>>,
    Awaited<ReturnType<typeof listApprovedDevices>>,
  ];
  try {
    data = await Promise.all([
      listConnections(db()),
      listApiKeys(db(), { manualOnly: true }),
      listApiEvents(db(), { keyId: q.device, before: q.before, limit: PAGE }),
      listApprovedDevices(db()),
    ]);
  } catch {
    return <ErrorNotice />;
  }
  const [conns, keys, journal, approved] = data;
  const urls = publicUrls();
  const prompt = agentPrompt(urls.web, brand.name);
  const manualKeys = keys.filter((k) => !conns.some((c) => c.id === k.id));
  const pageLink = (before: string | null): string => {
    const p = new URLSearchParams();
    if (q.device) p.set('device', q.device);
    if (before) p.set('before', before);
    const s = p.toString();
    return `/connections${s ? `?${s}` : ''}#journal`;
  };

  return (
    <>
      <div className="page-head">
        <h1>Подключения и API</h1>
        <span className="sub">
          CLI и AI-агенты подключаются по ссылке и коду, доступ – только чтение. Ключи REST вручную – <a href="/keys">Ключи API</a>, документация – <a href="/api/docs">/api/docs</a>
        </span>
      </div>

      <section className="card connect-code" aria-labelledby="connect-code-h">
        <ConnectCode email={viewer.email} />
      </section>

      <section className="card" aria-labelledby="agent-h">
        <h2 id="agent-h">Подключить своего агента</h2>
        <p className="small muted">
          Скопируйте текст и отправьте своему AI-агенту. Он установит CLI и пришлёт 6-значный код – введите его выше, в поле «Код подключения». После вашего «Разрешить» агент подключит MCP. Ключ он получит сам – копировать его не нужно.
        </p>
        <pre className="prompt" id="agent-prompt">
          {prompt}
        </pre>
        <CopyButton text={prompt} target="agent-prompt" />
        <p className="small muted">
          Сами в терминале: скачайте <a href="/cli/mpdash.mjs">mpdash.mjs</a> и выполните <code>mpdash login</code>. MCP: <code>{urls.mcp}</code>
        </p>
      </section>

      <section className="card" aria-labelledby="devices-h">
        <h2 id="devices-h">Подключённые устройства</h2>
        {notice ? (
          <p className={notice.error ? 'notice error' : 'notice'} role="status">
            {notice.text}
          </p>
        ) : null}
        {conns.length === 0 && approved.length === 0 ? <p className="muted">Пока ни одного. Подключите агента текстом выше.</p> : null}
        <ul className="conn-list">
          {approved.map((a) => (
            <li key={a.id} className="conn" data-approved-id={a.id}>
              <div className="conn-head">
                <b className="conn-name">{a.clientName}</b>
                <span className="badge warn">разрешено, ключ ещё не выдан</span>
              </div>
              <dl className="facts">
                <dt>Разрешил</dt>
                <dd>
                  {a.decidedBy ?? '–'}
                  {a.decidedAt ? `, ${mskDateTime(a.decidedAt.toISOString())}` : ''}
                </dd>
                <dt>Адрес устройства</dt>
                <dd>{a.requestIp ?? '–'}</dd>
              </dl>
              <p className="small muted">Устройство получит ключ при следующем запросе. Если вход разрешён по ошибке – отмените его сейчас.</p>
              <div className="conn-actions">
                <form action={cancelApproved}>
                  <input type="hidden" name="id" value={a.id} />
                  <button type="submit" className="btn danger" data-haptic="warning">
                    Отменить
                  </button>
                </form>
              </div>
            </li>
          ))}
          {conns.map((c) => (
            <li key={c.id} className="conn" data-key-id={c.id}>
              <div className="conn-head">
                <b className="conn-name">{c.name}</b>
                <span className={`badge ${STATUS[c.status].cls}`}>{STATUS[c.status].text}</span>
              </div>
              <dl className="facts">
                <dt>Подключено</dt>
                <dd>
                  {mskDateTime(c.createdAt.toISOString())}, разрешил {c.createdBy}
                </dd>
                <dt>Последний запрос</dt>
                <dd>{c.lastUsedAt ? mskDateTime(c.lastUsedAt.toISOString()) : 'ещё не было'}</dd>
                <dt>Доступ</dt>
                <dd>только чтение ({c.scope})</dd>
                <dt>{c.status === 'revoked' ? 'Отключено' : 'Действует до'}</dt>
                <dd>{mskDateTime((c.revokedAt ?? c.expiresAt).toISOString())}</dd>
              </dl>
              <div className="conn-actions">
                <a href={`/connections?device=${c.id}#journal`} className="btn secondary">
                  Журнал
                </a>
                {c.status === 'active' ? (
                  <form action={revokeDevice}>
                    <input type="hidden" name="id" value={c.id} />
                    <button type="submit" className="btn danger" data-haptic="warning">
                      Отключить
                    </button>
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="card" id="journal" aria-labelledby="journal-h">
        <div className="card-head">
          <h2 id="journal-h">Журнал запросов</h2>
          <span className="small muted">последние сверху, хранится 90 дней</span>
        </div>
        <form className="form-row" method="get" action="/connections#journal">
          <label className="field">
            Устройство или ключ
            <select name="device" defaultValue={q.device ?? ''}>
              <option value="">Все</option>
              {conns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              {manualKeys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name} (ключ API)
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="btn secondary">
            Показать
          </button>
        </form>
        {journal.events.length === 0 ? <p className="muted">Событий нет.</p> : null}
        <ol className="events">
          {journal.events.map((e) => (
            <li key={e.id} className="event" data-kind={e.kind}>
              <div className="event-main">
                <span className="event-title">{eventTitle(e)}</span>
                {e.status !== null ? <span className={`badge ${statusClass(e.status, e.detail)}`}>{e.detail === 'tool_error' ? `${e.status}, ошибка инструмента` : e.status}</span> : null}
              </div>
              <div className="event-meta small muted">
                <span>{mskDateTime(e.at.toISOString())}</span>
                <span>{eventWho(e)}</span>
                <span>{surfaceLabel(e.surface)}</span>
                {e.latencyMs !== null ? <span>{e.latencyMs} мс</span> : null}
                {e.ip ? <span>{e.ip}</span> : null}
              </div>
            </li>
          ))}
        </ol>
        <div className="pager">
          {q.before ? (
            <a href={pageLink(null)} className="btn secondary">
              К последним
            </a>
          ) : null}
          {journal.next ? (
            <a href={pageLink(journal.next)} className="btn secondary">
              Ранее
            </a>
          ) : null}
        </div>
      </section>
    </>
  );
}
