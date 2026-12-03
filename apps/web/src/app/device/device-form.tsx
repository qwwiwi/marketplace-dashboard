'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useEffect } from 'react';

import { marketplaceShortNames } from '@mpdash/queries/marketplaces';

import { haptic } from '@/lib/haptics.ts';

import { deviceStep, type DeviceState } from './actions.ts';

const MSK = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const at = (iso: string): string => `${MSK.format(new Date(iso))} МСК`;
/** The heading of the form as a card of «Подключения и API». */
const TITLE_ID = 'connect-code-h';

/**
 * The three steps of a device login. On /device it is the whole page. With `onAgain` it is a card
 * of «Подключения и API» (the mini-app, no browser): the same action, a second-level heading, the
 * device list of that page rendered again after the decision, and a way back to an empty field.
 */
export function DeviceForm({ initialCode, email, onAgain }: { initialCode: string; email: string; onAgain?: () => void }) {
  const router = useRouter();
  const inline = onAgain !== undefined;
  const [state, action, pending] = useActionState<DeviceState, FormData>(deviceStep, { step: 'enter', code: initialCode, error: null });
  useEffect(() => {
    if (state.step === 'done') {
      haptic(state.outcome === 'approved' ? 'success' : 'warning');
      if (inline) router.refresh();
    } else if (state.error) haptic('error');
  }, [state, inline, router]);
  useEffect(() => {
    // «Разрешить» sits far below the top of the card: on a phone the shorter result of a decision
    // lands above the screen. Not on the first render (/connections#journal keeps its place), and
    // not for an error of the confirm step, which is shown by its buttons.
    const first = state.step === 'enter' && !state.error;
    const byButtons = state.step === 'confirm' && state.error !== null;
    if (inline && !first && !byButtons) document.getElementById(TITLE_ID)?.scrollIntoView({ block: 'nearest' });
  }, [state, inline]);

  const Title = inline ? 'h2' : 'h1';
  const titleId = inline ? TITLE_ID : undefined;
  const again = inline ? (
    <button type="button" className="btn secondary" onClick={onAgain} data-haptic="light">
      Ввести другой код
    </button>
  ) : null;

  if (state.step === 'done') {
    return state.outcome === 'approved' ? (
      <div className="form" role="status">
        <Title id={titleId}>Доступ разрешён</Title>
        <p>
          Устройство, которое назвалось «{state.clientName}», получит доступ к аналитике только на чтение. Вернитесь в терминал или к агенту – вход завершится сам за
          несколько секунд.
        </p>
        <p className="small muted">
          {inline ? (
            'Устройство – в списке «Подключённые устройства» ниже: там же можно отменить вход или отключить его.'
          ) : (
            <>
              Отключить устройство и посмотреть его запросы – в разделе <a href="/connections">Подключения и API</a>.
            </>
          )}
        </p>
        {again}
      </div>
    ) : (
      <div className="form" role="status">
        <Title id={titleId}>Запрос отклонён</Title>
        <p>Устройство, которое назвалось «{state.clientName}», не получит доступ. Если вход запускали вы, начните его заново.</p>
        {again}
      </div>
    );
  }

  if (state.step === 'confirm') {
    const d = state.device;
    const otherIp = !state.sameAddress;
    return (
      <form action={action} className="form">
        <Title id={titleId}>Разрешить доступ устройству?</Title>
        <input type="hidden" name="id" value={d.id} />
        <input type="hidden" name="nonce" value={state.nonce} />
        <div className="code-compare">
          <p className="small muted">Код этого запроса</p>
          <p className="code-big" aria-label={`Код ${d.code}`}>
            {d.code}
          </p>
          <p className="small">Сверьте с кодом в своём терминале или у своего агента. Не совпадает или вы его не видите – нажмите «Отклонить».</p>
        </div>
        <dl className="facts">
          <dt>Устройство</dt>
          <dd>
            назвалось: «{d.clientName}» <span className="small muted">(название задаёт само устройство, ему нельзя верить)</span>
          </dd>
          <dt>Доступ</dt>
          <dd>{`только чтение аналитики ${marketplaceShortNames(' и ')} (REST API и MCP), на 90 дней`}</dd>
          <dt>Запрос</dt>
          <dd>
            {at(d.createdAt)}, с адреса {d.requestIp ?? 'неизвестно'}
          </dd>
          <dt>Код действует до</dt>
          <dd>{at(d.expiresAt)}</dd>
          <dt>Учётная запись</dt>
          <dd>{email}</dd>
        </dl>
        <div className="notice">
          {otherIp ? (
            <p>
              Запрос пришёл не с вашего адреса: {d.requestIp ?? 'неизвестно'} (ваш – {state.yourIp}). Если вы не запускали вход сами и не просили об этом своего агента –
              нажмите «Отклонить»: кто-то хочет получить доступ к вашим данным.
            </p>
          ) : (
            <p>Совпадение адреса ничего не доказывает: ссылку с кодом мог прислать кто угодно. Разрешайте, только если вход запустили вы сами.</p>
          )}
          <label className="check">
            <input type="checkbox" name="ack" required /> Я запустил этот вход сам (или попросил своего агента), код совпадает
          </label>
        </div>
        {state.error ? (
          <p className="err-msg" role="alert">
            {state.error}
          </p>
        ) : null}
        <p className="small muted">Разрешайте, только если вы сами только что запустили вход или попросили об этом своего агента. Никому не пересылайте код.</p>
        <div className="actions">
          <button type="submit" name="op" value="deny" className="btn secondary" disabled={pending} formNoValidate data-haptic="light">
            Отклонить
          </button>
          <button type="submit" name="op" value="approve" className="btn" disabled={pending} data-haptic="light">
            Разрешить
          </button>
        </div>
      </form>
    );
  }

  return (
    <form action={action} className="form">
      <Title id={titleId}>{inline ? 'Подключить по коду' : 'Подключить устройство'}</Title>
      <p className="muted">
        {inline ? 'Вставьте 6-значный код, который прислал ваш AI-агент или показал терминал.' : 'Введите 6-значный код, который показал терминал или ваш AI-агент.'}
      </p>
      <input type="hidden" name="op" value="lookup" />
      <label className="field">
        {inline ? 'Код подключения' : 'Код'}
        <input
          type="text"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={11}
          required
          defaultValue={state.code}
          placeholder="123 456"
          className="code-input"
        />
      </label>
      {state.error ? (
        <p className="err-msg" role="alert">
          {state.error}
        </p>
      ) : null}
      <button type="submit" className="btn" disabled={pending} data-haptic="light">
        Продолжить
      </button>
    </form>
  );
}
