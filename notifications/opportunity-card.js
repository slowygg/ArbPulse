import sharp from 'sharp';

const WIDTH = 1200;
const HEIGHT = 800;

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function compact(value, max = 30) {
  const text = String(value ?? '—').trim() || '—';
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function number(value, digits = 2) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  return new Intl.NumberFormat('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(numeric);
}

function rub(value, { signed = false } = {}) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  const sign = signed && numeric > 0 ? '+' : '';
  return `${sign}${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(numeric))} ₽`;
}

function percent(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? `+${number(numeric * 100)}%` : '—';
}

function dateLabel(value, now) {
  const timestamp = Number.isFinite(Number(value)) ? Number(value) : Date.parse(value);
  const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date(now);
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  }).format(date).replace(' г.', '').toUpperCase() + ' МСК';
}

function sportLabel(item) {
  return compact(item.sport ?? item.sportName ?? item.league ?? 'ESPORTS', 24).toUpperCase();
}

export function opportunityCardSvg(item, { now = Date.now(), alertType = 'VERIFIED_ARBITRAGE' } = {}) {
  if (alertType === 'TEST_CANDIDATE') return testOpportunityCardSvg(item, { now });
  const home = escapeXml(compact(item.homeTeam, 25));
  const away = escapeXml(compact(item.awayTeam, 25));
  const bookmakerName = escapeXml(compact(item.bookmaker?.name ?? 'BOOKMAKER', 20).toUpperCase());
  const bookmakerOutcome = escapeXml(compact(item.bookmaker?.outcome, 28));
  const polymarketOutcome = escapeXml(compact(item.polymarket?.outcome, 28));
  const polyPrice = Number(item.vwap ?? item.polymarket?.vwap ?? item.maxConsumedPrice ?? item.polymarket?.maxPrice);
  const polyOdds = polyPrice > 0 ? 1 / polyPrice : null;
  const deployed = item.deployedRub ?? item.maxExecutableRub;
  const bookmakerStake = item.bookmakerStakeRub ?? item.bookmaker?.stakeRub;
  const polymarketStake = item.polymarketCostUsdc ?? item.polymarket?.stakeUsdc;
  const status = item.sourceMode === 'mock' ? 'DEMO · PAPER MODE' : 'LIVE SIGNAL · PAPER MODE';
  const id = escapeXml(compact(item.id ?? 'ARB', 30));

  return Buffer.from(`
  <svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#061311"/>
        <stop offset="0.5" stop-color="#071c18"/>
        <stop offset="1" stop-color="#07121f"/>
      </linearGradient>
      <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
        <stop stop-color="#45f19b"/>
        <stop offset="1" stop-color="#46b7ff"/>
      </linearGradient>
      <linearGradient id="panel" x1="0" y1="0" x2="1" y2="1">
        <stop stop-color="#102923" stop-opacity="0.96"/>
        <stop offset="1" stop-color="#0b1c27" stop-opacity="0.96"/>
      </linearGradient>
      <radialGradient id="glow">
        <stop stop-color="#2cff88" stop-opacity="0.26"/>
        <stop offset="1" stop-color="#2cff88" stop-opacity="0"/>
      </radialGradient>
      <filter id="shadow" x="-30%" y="-30%" width="160%" height="160%">
        <feDropShadow dx="0" dy="16" stdDeviation="20" flood-color="#000" flood-opacity="0.35"/>
      </filter>
      <style>
        text { font-family: "Segoe UI", Arial, sans-serif; fill: #f2fff8; }
        .muted { fill: #83a69a; }
        .label { font-size: 18px; font-weight: 700; letter-spacing: 1.6px; }
        .tiny { font-size: 15px; font-weight: 650; letter-spacing: 1.1px; }
        .value { font-size: 28px; font-weight: 800; }
      </style>
    </defs>
    <rect width="1200" height="800" fill="url(#bg)"/>
    <circle cx="1020" cy="80" r="360" fill="url(#glow)"/>
    <circle cx="100" cy="760" r="300" fill="url(#glow)" opacity="0.55"/>
    <path d="M780 -40 L1240 420 M920 -40 L1240 280 M-80 690 L370 810" stroke="#45f19b" stroke-opacity="0.1" stroke-width="34"/>
    <g opacity="0.08" stroke="#7fffc1" fill="none">
      <path d="M0 150 H1200 M0 310 H1200 M0 470 H1200 M0 630 H1200"/>
      <path d="M220 0 V800 M460 0 V800 M700 0 V800 M940 0 V800"/>
    </g>

    <g transform="translate(58 48)">
      <rect width="54" height="54" rx="15" fill="url(#accent)"/>
      <text x="27" y="38" text-anchor="middle" font-size="31" font-weight="900" fill="#061512">A</text>
      <text x="72" y="36" font-size="30" font-weight="900" letter-spacing="3">ARBPULSE</text>
    </g>
    <g transform="translate(790 52)">
      <rect width="350" height="48" rx="24" fill="#0c2c24" stroke="#34e88f" stroke-opacity="0.45"/>
      <circle cx="28" cy="24" r="7" fill="#44f59a"/>
      <text x="48" y="31" font-size="17" font-weight="800" fill="#69f5af" letter-spacing="1">${escapeXml(status)}</text>
    </g>

    <g transform="translate(58 158)">
      <text class="label muted" x="0" y="0">РАСЧЁТНАЯ ПРИБЫЛЬ</text>
      <text x="0" y="92" font-size="76" font-weight="900" fill="#45f19b">${escapeXml(rub(item.potentialProfitRub, { signed: true }))}</text>
      <text class="tiny muted" x="3" y="140">ОБЪЁМ СДЕЛКИ</text>
      <text x="3" y="174" font-size="28" font-weight="800">${escapeXml(rub(deployed))}</text>
      <g transform="translate(0 220)">
        <rect width="320" height="108" rx="18" fill="#091a18" stroke="#39dc89" stroke-opacity="0.34"/>
        <text class="tiny muted" x="24" y="34">EXECUTABLE EDGE</text>
        <text x="24" y="81" font-size="43" font-weight="900" fill="#45f19b">${escapeXml(percent(item.executableEdge))}</text>
      </g>
    </g>

    <g transform="translate(425 145)" filter="url(#shadow)">
      <rect width="715" height="162" rx="22" fill="url(#panel)" stroke="#3c735f" stroke-opacity="0.5"/>
      <text class="tiny" x="30" y="38" fill="#6bd9b1">${escapeXml(sportLabel(item))} · MATCH WINNER</text>
      <text x="30" y="100" font-size="42" font-weight="900">${home}</text>
      <text x="30" y="142" font-size="31" font-weight="700" fill="#9cc4b6">vs ${away}</text>
    </g>

    <g transform="translate(425 327)" filter="url(#shadow)">
      <rect width="715" height="145" rx="20" fill="#0e2923" stroke="#46ef9a" stroke-opacity="0.48"/>
      <rect width="7" height="101" x="0" y="22" rx="4" fill="#45f19b"/>
      <text class="tiny muted" x="30" y="36">${bookmakerName}</text>
      <text class="value" x="30" y="79">${bookmakerOutcome}</text>
      <text x="30" y="113" font-size="20" font-weight="700" fill="#a7c9bd">КОЭФ. ${escapeXml(number(item.bookmaker?.odds))}</text>
      <text x="680" y="79" text-anchor="end" font-size="30" font-weight="850">${escapeXml(rub(bookmakerStake))}</text>
    </g>

    <g transform="translate(425 489)" filter="url(#shadow)">
      <rect width="715" height="145" rx="20" fill="#0c2230" stroke="#4bb9ff" stroke-opacity="0.48"/>
      <rect width="7" height="101" x="0" y="22" rx="4" fill="#49baff"/>
      <text class="tiny muted" x="30" y="36">POLYMARKET</text>
      <text class="value" x="30" y="79">${polymarketOutcome}</text>
      <text x="30" y="113" font-size="20" font-weight="700" fill="#a5bfd0">${escapeXml(polyPrice > 0 ? `${number(polyPrice * 100, 1)}¢ · КОЭФ. ${number(polyOdds)}` : 'ЛУЧШАЯ ДОСТУПНАЯ ЦЕНА')}</text>
      <text x="680" y="79" text-anchor="end" font-size="30" font-weight="850">${escapeXml(Number.isFinite(Number(polymarketStake)) ? `$${number(polymarketStake)}` : '—')}</text>
    </g>

    <line x1="58" y1="706" x2="1140" y2="706" stroke="#5a8878" stroke-opacity="0.26"/>
    <text class="tiny muted" x="58" y="752">${id} · ПЕРЕД СТАВКОЙ ОБЯЗАТЕЛЬНА ПОВТОРНАЯ ПРОВЕРКА</text>
    <text class="tiny" x="1140" y="752" text-anchor="end" fill="#9ec8b9">${escapeXml(dateLabel(item.observedTimestamps?.bookmaker ?? now, now))}</text>
  </svg>`);
}

export async function renderOpportunityCard(item, options) {
  return sharp(opportunityCardSvg(item, options)).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
}

function testOpportunityCardSvg(item, { now }) {
  const home = escapeXml(compact(item.homeTeam, 28));
  const away = escapeXml(compact(item.awayTeam, 28));
  const book = escapeXml(compact(item.bookmaker?.name ?? 'BOOKMAKER', 18).toUpperCase());
  const bookOutcome = escapeXml(compact(item.bookmaker?.outcome, 22));
  const polyOutcome = escapeXml(compact(item.polymarket?.outcome, 22));
  const price = Number(item.bestAsk ?? item.vwap);
  const rawRoi = Number(item.rawArbRoiPct);
  const reason = escapeXml(compact(item.status ?? item.blockReason ?? 'UNVERIFIED', 32));
  const phase = escapeXml(String(item.phase ?? 'UNKNOWN').toUpperCase());
  const discipline = escapeXml(String(item.discipline ?? item.sport ?? 'ESPORTS').toUpperCase());
  return Buffer.from(`
  <svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
    <defs><linearGradient id="testbg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#0b1016"/><stop offset="1" stop-color="#18130a"/></linearGradient><style>text{font-family:"Segoe UI",Arial,sans-serif;fill:#f8f4eb}.muted{fill:#a89c86}.label{font-size:18px;font-weight:800;letter-spacing:1.4px}.value{font-size:30px;font-weight:850}</style></defs>
    <rect width="1200" height="800" fill="url(#testbg)"/><rect x="38" y="38" width="1124" height="724" rx="28" fill="#10151c" stroke="#e8b65d" stroke-opacity=".55"/>
    <rect x="70" y="70" width="52" height="52" rx="14" fill="#e8b65d"/><text x="96" y="106" text-anchor="middle" font-size="30" font-weight="900" fill="#171006">A</text>
    <text x="142" y="105" font-size="30" font-weight="900" letter-spacing="3">ARBPULSE</text><text x="1090" y="105" text-anchor="end" font-size="22" font-weight="850" fill="#e8b65d">TEST CANDIDATE</text>
    <text x="70" y="172" class="label muted">${discipline} · ${phase}</text><text x="70" y="230" font-size="38" font-weight="900">${home}</text><text x="70" y="270" font-size="25" class="muted">VS ${away}</text>
    <g transform="translate(70 315)"><rect width="500" height="170" rx="20" fill="#171d24" stroke="#e8b65d" stroke-opacity=".35"/><text x="28" y="40" class="label muted">${book}</text><text x="28" y="86" class="value">${bookOutcome} @ ${escapeXml(number(item.bookmaker?.odds, 2))}</text><text x="28" y="132" font-size="24" font-weight="750">${escapeXml(rub(item.bookmakerStakeRub))}</text></g>
    <g transform="translate(590 315)"><rect width="500" height="170" rx="20" fill="#121c27" stroke="#64a8d8" stroke-opacity=".35"/><text x="28" y="40" class="label muted">POLYMARKET</text><text x="28" y="86" class="value">${polyOutcome} @ ${escapeXml(Number.isFinite(price) ? number(price, 3) : 'N/A')}</text><text x="28" y="132" font-size="24" font-weight="750">${escapeXml(Number.isFinite(Number(item.polymarketCostUsdc)) ? `$${number(item.polymarketCostUsdc, 2)}` : 'N/A')}</text></g>
    <g transform="translate(70 520)"><rect width="330" height="116" rx="18" fill="#251e11" stroke="#e8b65d"/><text x="24" y="36" class="label muted">RAW ROI</text><text x="24" y="87" font-size="44" font-weight="900" fill="#f3c66f">${escapeXml(Number.isFinite(rawRoi) ? `${rawRoi >= 0 ? '+' : ''}${number(rawRoi, 2)}%` : 'N/A')}</text></g>
    <text x="430" y="557" class="label muted">LIQUIDITY</text><text x="430" y="603" font-size="31" font-weight="850">${escapeXml(Number.isFinite(Number(item.availableLiquidityUsdc)) ? `$${number(item.availableLiquidityUsdc, 2)}` : 'N/A')}</text>
    <text x="1090" y="557" text-anchor="end" class="label" fill="#e8b65d">⚠ ${reason}</text><text x="1090" y="603" text-anchor="end" font-size="30" font-weight="900" fill="#e8b65d">NOT ACTIONABLE</text>
    <line x1="70" y1="680" x2="1090" y2="680" stroke="#4b4335"/><text x="70" y="722" class="label muted">PAPER MODE · ${escapeXml(compact(item.id ?? 'ARB', 28))}</text><text x="1090" y="722" text-anchor="end" class="label muted">${escapeXml(dateLabel(item.observedTimestamps?.bookmaker ?? now, now))}</text>
  </svg>`);
}
