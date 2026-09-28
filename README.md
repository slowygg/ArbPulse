# ArbPulse

Локальный терминал для поиска вилок между линией букмекеров из API-Sport.ru и рынками Polymarket. Поддерживаемые дисциплины: CS2 и Dota 2. Поддерживаемые букмекеры: BetBoom, MelBet, PARI и Marathon.

По умолчанию приложение работает в безопасном `PAPER MODE`: поиск, расчёты, журнал и уведомления доступны, а автоматическое размещение реальных ставок выключено.

## Источники данных

- **API-Sport.ru** — события и коэффициенты букмекеров через REST и WebSocket.
- **Polymarket** — рынки и стаканы через публичные Gamma/CLOB API и WebSocket.

Других внешних bookmaker-провайдеров в production pipeline нет. Общие интерфейсы коннекторов, сопоставление событий, проверка ориентации участников, контроль свежести, VWAP и preflight остаются частью ядра.

Поток данных устроен так:

```text
API-Sport (BetBoom / MelBet / PARI / Marathon) ─┐
                                                ├─ event match ─ market match ─ orientation proof ─ arbitrage/VWAP ─ PAPER opportunity
Polymarket (Gamma / CLOB order books) ──────────┘
```

### Текущий blocker ориентации API-Sport

Публичные материалы API-Sport описывают `homeTeam`/`awayTeam` и исходы `w1`/`w2`, но не дают явной гарантии, что для esports `w1 = homeTeam`, а `w2 = awayTeam`. Поэтому такие позиционные коэффициенты остаются `UNVERIFIED_MAPPING` и не становятся исполнимыми. Явные participant/team ID, имя участника или явно именованные `home`/`away` исходы могут безопасно подтвердить ориентацию. Сходство цен и порядок массива доказательством не считаются.

## Запуск

Требуется Node.js 24 или новее.

```powershell
npm install
Copy-Item .env.example .env
npm start
```

После запуска интерфейс доступен по адресу `http://localhost:8787`.

Минимальная настройка источника букмекеров в локальном `.env`:

```dotenv
API_SPORT_API_KEY=
ARBPULSE_API_SPORT_BOOKMAKERS=betboom,melbet,pari,marathon
ARBPULSE_PAPER_MODE=true
ARBPULSE_LIVE_TRADING_ENABLED=false
ARBPULSE_AUTO_EXECUTION=false
```

Секреты хранятся только в локальном `.env`, который не должен попадать в Git. Не отправляйте API-ключи, Telegram-токены или приватный ключ Polymarket в чат, логи и снимки экрана.

## Безопасность исполнения

- `PAPER MODE` включён по умолчанию.
- Букмекерская нога не размещается автоматически: интерфейс открывает страницу букмекера, а пользователь подтверждает ставку самостоятельно.
- Polymarket trading требует отдельной локальной конфигурации и одновременно `ARBPULSE_PAPER_MODE=false` и `ARBPULSE_LIVE_TRADING_ENABLED=true`.
- Позиционные коэффициенты W1/W2 не становятся исполнимыми, пока ориентация участников не подтверждена безопасным механизмом сопоставления.
- События с устаревшими, заблокированными или недостаточно ликвидными котировками отбрасываются существующими проверками.

## Telegram

Для уведомлений заполните локально:

```dotenv
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
ARBPULSE_ALERTS_ENABLED=true
ARBPULSE_ALERT_BOOKMAKERS=
ARBPULSE_ALERT_DISCIPLINES=
```

Допустимые фильтры букмекеров: `BetBoom`, `MelBet`, `PARI`, `Marathon`. Допустимые дисциплины: `cs2`, `dota2`. Пустое значение означает «все».

## Проверки

```powershell
node --test
npm run check:runtime
npm run check:api-sport
# Только после осознанного получения активной подписки:
npm run check:api-sport-live
```

- `node --test` запускает полный набор тестов без реальных ставок.
- `check:runtime` проверяет локальный HTTP/WebSocket runtime и принимает только loopback-адрес.
- `check:api-sport` выполняет read-only диагностику доступа к API-Sport и не выводит ключ.
- `check:api-sport-live` — будущая read-only проверка реального payload. Она требует локальный `API_SPORT_API_KEY`, жёстко ограничена двумя REST-запросами, не запускает trading и выводит только redacted структурные сведения. Не запускайте её без необходимости: запросы расходуют квоту.

## Диагностика

Интерфейс и `/api/health` показывают только два внешних источника: API-Sport и Polymarket. Состояние подключения само по себе не означает наличие свежих коэффициентов или прибыльной вилки; для этого используются отдельные показатели воронки, свежести и исполнимости.

## Автозапуск Windows

```powershell
npm run autostart:install
npm run autostart:remove
```

Автозапуск не меняет `PAPER MODE` и не включает реальные операции.
