/**
 * Sample securities seeded by `seedDefaultSecurities` (server/seed.ts):
 * LuSE stocks, GRZ government securities and international ETFs.
 * Extracted verbatim from seed.ts (Rule 2 LOC limit); values and order are
 * unchanged.
 */

export const defaultSecurities = [
  // LuSE Stocks
  {
    symbol: "ZCCM",
    name: "ZCCM Investments Holdings PLC",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Mining",
    currentPrice: "72.50",
  },
  {
    symbol: "ZANACO",
    name: "Zambia National Commercial Bank PLC",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Banking",
    currentPrice: "4.25",
  },
  {
    symbol: "ZTRL",
    name: "Zambia Tobacco Retailers Ltd",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Consumer",
    currentPrice: "12.80",
  },
  {
    symbol: "SHOPRITE",
    name: "Shoprite Holdings Zambia",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Retail",
    currentPrice: "185.00",
  },
  {
    symbol: "CELTEL",
    name: "Airtel Networks Zambia PLC",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Telecom",
    currentPrice: "2.15",
  },
  {
    symbol: "LAFARGE",
    name: "Lafarge Zambia PLC",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Materials",
    currentPrice: "28.50",
  },
  {
    symbol: "COPPERBELT",
    name: "Copperbelt Energy Corporation",
    type: "stock",
    exchange: "luse",
    currency: "ZMW",
    sector: "Utilities",
    currentPrice: "8.90",
  },

  // GRZ Government Securities (sample)
  {
    symbol: "GRZ-BOND-5Y-2028",
    name: "GRZ Bond 5Y 17.85% 2028",
    type: "bond",
    exchange: "boz",
    currency: "ZMW",
    currentPrice: "100.00",
  },
  {
    symbol: "GRZ-TBILL-91D",
    name: "GRZ 91-Day Treasury Bill",
    type: "tbill",
    exchange: "boz",
    currency: "ZMW",
    currentPrice: "97.85",
  },
  {
    symbol: "GRZ-TBILL-182D",
    name: "GRZ 182-Day Treasury Bill",
    type: "tbill",
    exchange: "boz",
    currency: "ZMW",
    currentPrice: "95.50",
  },

  // International ETFs
  {
    symbol: "VTI",
    name: "Vanguard Total Stock Market ETF",
    type: "etf",
    exchange: "nyse",
    currency: "USD",
    sector: "Blended",
    currentPrice: "245.32",
    isOffshore: true,
  },
  {
    symbol: "VXUS",
    name: "Vanguard Total Intl Stock ETF",
    type: "etf",
    exchange: "nyse",
    currency: "USD",
    sector: "International",
    currentPrice: "56.12",
    isOffshore: true,
  },
  {
    symbol: "BND",
    name: "Vanguard Total Bond Market ETF",
    type: "etf",
    exchange: "nyse",
    currency: "USD",
    sector: "Fixed Income",
    currentPrice: "72.45",
    isOffshore: true,
  },
];
