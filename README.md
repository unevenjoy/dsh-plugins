# dsh-plugins

Каталог личных бандлов DeepSeek Harness и **индекс плагинов** (`index.json`, формат 1) для
вкладки **Plugins → Discover**.

## Как это работает

Индекс — это один JSON-файл, который DSH читает по https и показывает в Discover как каталог
плагинов с иконками, описаниями и версиями. Источник добавляет только пользователь:
**Plugins → Discover → Add index source** и URL вида
`https://unevenjoy.github.io/dsh-plugins/index.json` (GitHub Pages) либо
`https://raw.githubusercontent.com/unevenjoy/dsh-plugins/main/index.json`.

Каждая запись ссылается на **конкретный коммит** этого репозитория и каталог пакета внутри него:

```json
{ "source": { "type": "git", "url": "https://github.com/unevenjoy/dsh-plugins",
              "commit": "<40-hex>", "path": "packages/dsh-local-preset" } }
```

## Состав

| Каталог | Пакет | Что делает |
|---|---|---|
| `packages/dsh-local-preset` | `@local/dsh-local-preset` | Компактный пресет для локальных моделей + синхронизация окна LM Studio |
| `packages/dsh-sandbox-shell-env` | `dsh-sandbox-shell-env` | Оверлей окружения для shell-вызовов в песочнице + навык Nix devshell |
| `packages/dsh-open-in-codium` | `@local/open-in-codium` | Открытие файла/папки в VSCodium из правой панели |
| `packages/dsh-web-search-tavily` | `dsh-web-search-tavily` | Провайдер `web_search` на Tavily (+ своя страница настроек) |

`@local/...` — просто имя пакета, npm-скоуп для этого не нужен: установка идёт из Git.

Пакеты здесь — копии рабочих каталогов из `deepseek-harness/default-workspace`. Правки
делаются там, сюда переносятся; единственное отличие — `packages/dsh-web-search-tavily`
дополнительно содержит `dsh.bundle` и `cordis.patch.yml`, то есть оформлен как бандл.

## Пересобрать индекс после изменения плагина

```bash
# 1. перенести изменения из рабочего каталога в packages/<dir>
# 2. поднять version в packages/<dir>/package.json
git add -A && git commit -m "preset 1.2.0"
node scripts/build-index.mjs            # перечитывает коммиты, пишет index.json
git add index.json && git commit -m "index: пересборка"
git push
```

`scripts/build-index.mjs` берёт имя/версию из `package.json`, заголовок/описание/иконку — из
`catalog.json`, а `commit` и `publishTimestamp` — из Git (`git log -1 -- packages/<dir>`). Он же
проверяет результат валидатором `@deepseek-ai/dsh-plugin-market-index` из установленного DSH;
внутри `app.asar` он читается только рантаймом Desktop:

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" node scripts/build-index.mjs
```

Для GitHub Pages: Settings → Pages → Source «Deploy from a branch», ветка `main`, каталог `/`.
Тогда индекс — `https://unevenjoy.github.io/dsh-plugins/index.json`, а иконки резолвятся
относительно него (`icons/*.svg`).

## Что важно знать перед установкой из индекса

- **Ставится копия, а не ссылка.** `pnpm` вытянет пакет из коммита в `node_modules` профиля,
  поэтому правки в рабочем каталоге на установленную копию больше не влияют. Для разработки
  удобнее `link:` через **Plugins → Add plugin → локальный каталог**; индекс — для переноса на
  другую машину или раздачи.
- **Обновления из индекса** работают только у git-установок (`update: 'git'`): новая версия
  подхватывается, пока запись указывает на тот же репозиторий и каталог.
- **Tavily: конфликт с ручным патчем.** Пока в `~/.dsh/profiles/desktop/cordis.patch.yml` есть
  блок `insert` с `web-search-tavily` (путь к `lib/index.js`), установка бандла из индекса
  добавит **второй** такой же ряд (`web-search-tavily`), и провайдер зарегистрируется дважды.
  Перед установкой из индекса удалите этот блок и строки `- id: web` из патча профиля.
- **`engines.dsh`** объявлен в каждом пакете и равен `^0.4.0-rc.1`: Discover и установка
  отклоняют пакет на более старой или следующей мажорной версии DSH вместо тихой загрузки
  несовместимого кода.
- **Индекс — сторонние данные.** DSH проверяет формат, но не заявления: заголовки, иконки и
  источник берутся из индекса, а устанавливаемый манифест решает, что реально встанет.

## Лицензия

MIT для пакетов, у которых лицензия не указана иначе.
