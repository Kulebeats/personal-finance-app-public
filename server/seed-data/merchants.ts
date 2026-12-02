/**
 * Default Zambian merchants seeded for a household by `seedDefaultMerchants`
 * (server/seed.ts). Extracted verbatim from seed.ts (Rule 2 LOC limit);
 * names, counts, logo URLs and order are unchanged.
 */

// Helper to get Google favicon URL (more reliable)
const favicon = (domain: string) =>
  `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;

// Zambian merchants organized by category with logo URLs
export const zambianMerchants = [
  // Supermarkets & Groceries
  {
    name: "Pick n Pay",
    transactionCount: 45,
    logoUrl: favicon("picknpay.co.za"),
  },
  {
    name: "Shoprite",
    transactionCount: 38,
    logoUrl: favicon("shoprite.co.za"),
  },
  {
    name: "Game Stores",
    transactionCount: 12,
    logoUrl: favicon("game.co.za"),
  },
  { name: "Spar", transactionCount: 28, logoUrl: favicon("spar.co.za") },
  {
    name: "Choppies",
    transactionCount: 22,
    logoUrl: favicon("choppies.co.bw"),
  },
  { name: "Melissa Supermarket", transactionCount: 15, logoUrl: null },
  {
    name: "Food Lovers Market",
    transactionCount: 8,
    logoUrl: favicon("foodloversmarket.co.za"),
  },
  { name: "Freshpikt", transactionCount: 6, logoUrl: null },

  // Fast Food & Restaurants
  {
    name: "Hungry Lion",
    transactionCount: 35,
    logoUrl: favicon("hungrylion.co.za"),
  },
  {
    name: "Debonairs Pizza",
    transactionCount: 18,
    logoUrl: favicon("debonairspizza.co.za"),
  },
  { name: "Steers", transactionCount: 14, logoUrl: favicon("steers.co.za") },
  { name: "Nando's", transactionCount: 10, logoUrl: favicon("nandos.com") },
  { name: "KFC", transactionCount: 25, logoUrl: favicon("kfc.com") },
  {
    name: "Ocean Basket",
    transactionCount: 5,
    logoUrl: favicon("oceanbasket.com"),
  },
  {
    name: "Mugg & Bean",
    transactionCount: 8,
    logoUrl: favicon("muggandbean.co.za"),
  },
  { name: "Wimpy", transactionCount: 12, logoUrl: favicon("wimpy.co.za") },
  { name: "Rhapsody's", transactionCount: 4, logoUrl: null },
  { name: "Marlin Restaurant", transactionCount: 3, logoUrl: null },

  // Fuel Stations
  {
    name: "Puma Energy",
    transactionCount: 42,
    logoUrl: favicon("pumaenergy.com"),
  },
  {
    name: "Total Energies",
    transactionCount: 35,
    logoUrl: favicon("totalenergies.com"),
  },
  { name: "Engen", transactionCount: 28, logoUrl: favicon("engen.co.za") },
  { name: "Kobil", transactionCount: 15, logoUrl: favicon("kobil.co.ke") },
  {
    name: "Mount Meru",
    transactionCount: 10,
    logoUrl: favicon("mountmerupetroleum.com"),
  },

  // Banks & Financial
  { name: "Zanaco", transactionCount: 20, logoUrl: favicon("zanaco.co.zm") },
  {
    name: "Stanbic Bank",
    transactionCount: 18,
    logoUrl: favicon("stanbicbank.co.zm"),
  },
  { name: "FNB Zambia", transactionCount: 15, logoUrl: favicon("fnb.co.za") },
  {
    name: "Standard Chartered",
    transactionCount: 12,
    logoUrl: favicon("sc.com"),
  },
  { name: "Absa Bank", transactionCount: 10, logoUrl: favicon("absa.co.za") },
  {
    name: "Atlas Mara",
    transactionCount: 8,
    logoUrl: favicon("atlasmara.com"),
  },
  { name: "Indo Zambia Bank", transactionCount: 5, logoUrl: null },

  // Telecom & Internet
  { name: "MTN Zambia", transactionCount: 30, logoUrl: favicon("mtn.com") },
  {
    name: "Airtel Zambia",
    transactionCount: 28,
    logoUrl: favicon("airtel.com"),
  },
  { name: "Zamtel", transactionCount: 15, logoUrl: favicon("zamtel.co.zm") },
  {
    name: "Liquid Telecom",
    transactionCount: 6,
    logoUrl: favicon("liquidtelecom.com"),
  },
  { name: "Hai Zambia", transactionCount: 4, logoUrl: null },

  // Utilities
  { name: "ZESCO", transactionCount: 24, logoUrl: favicon("zesco.co.zm") },
  { name: "Lusaka Water", transactionCount: 12, logoUrl: null },
  { name: "DSTV Zambia", transactionCount: 12, logoUrl: favicon("dstv.com") },
  {
    name: "GOtv Zambia",
    transactionCount: 8,
    logoUrl: favicon("gotvafrica.com"),
  },

  // Pharmacies & Health
  {
    name: "Link Pharmacy",
    transactionCount: 15,
    logoUrl: favicon("linkpharmacy.co.zm"),
  },
  { name: "Health Mart Pharmacy", transactionCount: 10, logoUrl: null },
  { name: "Clicks", transactionCount: 8, logoUrl: favicon("clicks.co.za") },
  {
    name: "Dis-Chem",
    transactionCount: 6,
    logoUrl: favicon("dischem.co.za"),
  },
  { name: "CFB Hospital", transactionCount: 4, logoUrl: null },
  { name: "Levy Mwanawasa Hospital", transactionCount: 3, logoUrl: null },
  { name: "Medland Hospital", transactionCount: 2, logoUrl: null },

  // Retail & Shopping
  {
    name: "Pep Stores",
    transactionCount: 18,
    logoUrl: favicon("pepstores.com"),
  },
  { name: "Jet Stores", transactionCount: 12, logoUrl: favicon("jet.co.za") },
  {
    name: "Mr Price",
    transactionCount: 10,
    logoUrl: favicon("mrpricegroup.com"),
  },
  { name: "Edgars", transactionCount: 8, logoUrl: favicon("edgars.co.za") },
  {
    name: "Woolworths",
    transactionCount: 6,
    logoUrl: favicon("woolworths.co.za"),
  },
  {
    name: "Truworths",
    transactionCount: 5,
    logoUrl: favicon("truworths.co.za"),
  },
  {
    name: "Ackermans",
    transactionCount: 14,
    logoUrl: favicon("ackermans.co.za"),
  },

  // Electronics & Tech
  {
    name: "Incredible Connection",
    transactionCount: 4,
    logoUrl: favicon("incredible.co.za"),
  },
  {
    name: "Matrix Warehouse",
    transactionCount: 3,
    logoUrl: favicon("matrixwarehouse.co.za"),
  },
  { name: "Yalu Zambia", transactionCount: 5, logoUrl: null },

  // Hardware & Home
  {
    name: "Build It",
    transactionCount: 8,
    logoUrl: favicon("buildit.co.za"),
  },
  {
    name: "Builders Warehouse",
    transactionCount: 6,
    logoUrl: favicon("builders.co.za"),
  },
  {
    name: "Cashbuild",
    transactionCount: 5,
    logoUrl: favicon("cashbuild.co.za"),
  },

  // Education
  { name: "UNZA", transactionCount: 4, logoUrl: favicon("unza.zm") },
  { name: "CBU", transactionCount: 3, logoUrl: favicon("cbu.ac.zm") },
  { name: "Evelyn Hone College", transactionCount: 2, logoUrl: null },

  // Transport
  { name: "Ulendo Taxi", transactionCount: 20, logoUrl: null },
  {
    name: "Yango Zambia",
    transactionCount: 15,
    logoUrl: favicon("yango.com"),
  },
  {
    name: "Proflight Zambia",
    transactionCount: 3,
    logoUrl: favicon("proflight-zambia.com"),
  },

  // Subscriptions & Digital
  { name: "Netflix", transactionCount: 12, logoUrl: favicon("netflix.com") },
  { name: "Spotify", transactionCount: 12, logoUrl: favicon("spotify.com") },
  { name: "Apple", transactionCount: 8, logoUrl: favicon("apple.com") },
  { name: "Google", transactionCount: 6, logoUrl: favicon("google.com") },
  { name: "Amazon", transactionCount: 4, logoUrl: favicon("amazon.com") },
];
