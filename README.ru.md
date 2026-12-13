# ArbPulse — первый рабочий прототип

Локальный LIVE-терминал для поиска вилок между букмекерским источником и Polymarket. Это безопасный **paper-mode** каркас: BetBoom остаётся mock-источником, а Polymarket по умолчанию подключается к публичным Gamma/CLOB market data. Реальные ордера не используются.

## Запуск

Требуется Node.js 22.5+ (используется встроенный `node:sqlite`).

```powershell
Copy-Item .env.example .env
node app/main.js
```

Откройте `http://localhost:8787`. Проверки:

```powershell
node --test
Invoke-RestMethod http://localhost:8787/api/health
```

Если Node установлен вместе с npm, также работают `npm start` и `npm test`.

## Что реализовано

- универсальные `BookmakerConnector` и `PolymarketMarketDataConnector`; Polymarket по умолчанию использует публичные Gamma/CLOB market data без ключей;
- нормализация команд, событий и рынков перед сопоставлением;
- расчёт теоретического и исполнимого edge с VWAP, лимитами, округлением, комиссиями, ликвидностью и свежестью;
- официальный Polymarket market WebSocket с `PING/PONG`, полными `book`-снимками и применением `price_change` к локальному стакану;
- real-time обновления интерфейса через WebSocket (`/ws/opportunities`);
- SQLite-хранилище возможностей и execution-планов;
- жизненный цикл возможностей `NEW → ACTIVE / UPDATED → DISAPPEARED` с lifetime, peak/average edge, максимальным исполнимым объёмом и временем в состоянии `EXECUTABLE`;
- двухфазный `prepare → confirm` с TTL 500 мс, повторной проверкой и симуляцией partial fill;
- терминальный интерфейс, фильтры, настройка банка, рисковые лимиты и история paper P&L.

## Важная оговорка о валюте

Расчёт делает выплаты сопоставимыми в RUB: один Polymarket share выплачивает 1 USDC и конвертируется по настраиваемому курсу `ARBPULSE_USDC_RUB_RATE`. В production этот курс и комиссии должны поступать из фактических платёжных контуров; не следует использовать mock-значения для реального исполнения.

## Границы прототипа

Polymarket Trading, букмекерские API-учётные данные и браузерная/Telegram-нотификация намеренно не включены. `LIVE_TRADING_ENABLED` по умолчанию выключен, а backend не принимает или хранит секреты. Для офлайн-демо задайте `ARBPULSE_POLYMARKET_MODE=mock`; только этот режим использует mock-стаканы.

## Безопасность и лицензия

Это локальный исследовательский прототип. Не открывайте сервер в интернет; результаты симуляции не доказывают реальную прибыльность. См. [SECURITY.md](SECURITY.md) и [LICENSE](LICENSE).
