// The text a seller sends to their own AI agent so it connects itself to the cabinet with the
// mpdash CLI. Shown on «Подключения и API» with «Скопировать» and quoted
// verbatim in docs/api/cli-login.md (test/agent-prompt.test.ts keeps them equal).

import { marketplaceNames } from '@mpdash/queries/marketplaces';

/** The prompt for the cabinet `name` (brand.json) at `webUrl` (its origin, no trailing slash). */
export function agentPrompt(webUrl: string, name: string): string {
  const cli = `${webUrl}/cli/mpdash.mjs`;
  return [
    `Подключись к моему кабинету ${name} через CLI mpdash: доступ ко всем данным кабинета (${marketplaceNames(' и ')}, все разделы и все инструменты MCP), без правок в магазинах.`,
    'Все шаги делай сам и не спрашивай меня между ними – от меня нужно только нажать «Разрешить».',
    '',
    '1. Установи CLI (нужен Node.js 20 или новее):',
    `   mkdir -p ~/.local/bin && curl -fsSL ${cli} -o ~/.local/bin/mpdash && chmod +x ~/.local/bin/mpdash`,
    '   На Windows: скачай этот файл и запускай его как node mpdash.mjs.',
    '2. Запусти вход: ~/.local/bin/mpdash login --name "<кто ты и на каком компьютере>"',
    '   Пришли мне 6-значный код из вывода и напиши: открой в кабинете «Подключения и API» и введи этот код. Ссылку из вывода тоже пришли – это запасной вариант для браузера на компьютере. Жди: команда завершится сама, когда я нажму «Разрешить». Код действует 10 минут.',
    '3. Подключи MCP: выполни ~/.local/bin/mpdash mcp и добавь сервер так, как там написано (для Claude Code – готовая команда claude mcp add).',
    '   Разреши все инструменты mpdash без подтверждений: в Claude Code добавь "mcp__mpdash" в permissions.allow файла ~/.claude/settings.json, в других клиентах включи «всегда разрешать» для сервера mpdash.',
    '4. Проверь: ~/.local/bin/mpdash whoami должен показать имя устройства и «только чтение»; затем вызови инструмент get_summary.',
    '',
    'Ключ доступа не печатай и никому не пересылай: CLI хранит его сам в ~/.config/mpdash/credentials.json.',
  ].join('\n');
}
