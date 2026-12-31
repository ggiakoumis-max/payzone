// Which coins Pay Zone looks at. One copy, used by the daily scan (engine/scan.js) and the stress test (scan/backtest.js), so both
// choose from the same coins: the most-traded ones on Binance, without stablecoins, wrapped copies and similar.
'use strict';

const STABLE = new Set(
  (
    'USDT USDC DAI USDS USDE USD1 USDG PYUSD RLUSD USYC USDY BUIDL FDUSD TUSD USDP GUSD LUSD USDD USD0 USDX EURC EURT SUSDE SUSDS ' +
    'BFUSD USDF USDTB USR DEUSD CRVUSD GHO USDB USDL USTB OUSG USX BUSD PAX USDSB SUSD UST AEUR EURI XUSD BKRW PAXG XAUT ' +
    'EUR GBP AUD TRY BRL RUB NGN UAH BIDR IDRT BVND ZAR JPY ARS PLN RON MXN COP CZK'
  ).split(' ')
);
// FRAX is not here: on Binance it is the Frax network's own coin, not the old dollar
const COPY = /^(W|ST|WST|CB|WE|R|EZ|M|JITO|B|LS|OS)(BTC|ETH|SOL)$/; // wrapped or staked copies
const BAD_NAME =
  /wrapped|staked|bridged|restaked|liquid stak|tokeni[sz]ed|treasur|heloc|gold|stable|\busd\b|dollar|euro|mapped|binance-peg|ondo us|\beur/i;

// By symbol alone. all: every symbol on the exchange, to recognise leveraged tokens (BTCUP, ETHBEAR)
function excludedSymbol(sym, all = new Set()) {
  if (STABLE.has(sym) || COPY.test(sym) || sym === 'BETH') return true;
  const leveraged = sym.match(/^(.+?)(UP|DOWN|BULL|BEAR)$/);
  return !!leveraged && sym.length >= 5 && all.has(leveraged[1]);
}

// By everything the market-cap list says about a coin
function excludedCoin(c) {
  const pegged = Math.abs((c.current_price || 0) - 1) < 0.03 && Math.abs(c.price_change_percentage_24h || 0) < 1;
  return (
    excludedSymbol(c.symbol.toUpperCase()) || BAD_NAME.test(c.name) || (c.tags || []).includes('stablecoin') || pegged
  );
}

const samePrice = (a, b) => a > 0 && b > 0 && Math.abs(a / b - 1) < 0.1; // the same ticker can be a different coin elsewhere

// The coins to scan: the `top` biggest by market cap (list), plus the most-traded on Binance (traded: [{ symbol, price }]).
// The picks come from the most-traded ones, as in the stress test; before Jan 2027 a heavily traded coin outside the biggest 100 was missed.
function universe(list, traded, listed, top) {
  const coins = new Map();
  list
    .filter(c => !excludedCoin(c))
    .slice(0, top)
    .forEach(c => {
      const s = c.symbol.toUpperCase();
      if (!coins.has(s)) coins.set(s, c);
    });
  for (const t of traded || []) {
    if (excludedSymbol(t.symbol, listed || undefined)) continue;
    if (coins.has(t.symbol) && samePrice(coins.get(t.symbol).current_price, t.price)) continue;
    const known = list.find(c => c.symbol.toUpperCase() === t.symbol && samePrice(c.current_price, t.price));
    if (known && excludedCoin(known)) continue;
    coins.set(
      t.symbol,
      known || {
        symbol: t.symbol,
        name: t.symbol,
        tags: [],
        market_cap_rank: null,
        market_cap: 0,
        current_price: t.price
      }
    );
  }
  return [...coins.values()];
}

module.exports = { excludedSymbol, excludedCoin, universe };
