/**
 * Marketplace / locale normalization for seller accounts.
 *
 * The shared ebay_messaging database identifies an account's regional site by
 * `platforms.domain` (`ebay.fr`) and `platforms.marketplace` (`EBAY_FR`). eBay
 * REST wants `X-EBAY-C-MARKETPLACE-ID`, the Trading API wants a numeric site
 * id, and headers want a `Content-Language`. Values in the DB are `EBAY_UK` for
 * the UK site, while eBay's marketplace code is `EBAY_GB`.
 */

/** Marketplace code the DB may hold, mapped to what eBay actually expects. */
const MARKETPLACE_ALIASES: Readonly<Record<string, string>> = {
  EBAY_UK: 'EBAY_GB',
};

/** `Content-Language` per platform language code. */
const CONTENT_LANGUAGE_BY_LANG: Readonly<Record<string, string>> = {
  en: 'en-GB',
  fr: 'fr-FR',
  de: 'de-DE',
  it: 'it-IT',
  es: 'es-ES',
  nl: 'nl-NL',
  pl: 'pl-PL',
};

/** Trading API numeric site ids per marketplace code (eBay GlobalIdList). */
const TRADING_SITE_IDS: Readonly<Record<string, string>> = {
  EBAY_AT: '16',
  EBAY_AU: '15',
  EBAY_BE: '23',
  EBAY_CA: '2',
  EBAY_CH: '193',
  EBAY_DE: '77',
  EBAY_ES: '186',
  EBAY_FR: '71',
  EBAY_GB: '3',
  EBAY_HK: '201',
  EBAY_IE: '205',
  EBAY_IN: '203',
  EBAY_IT: '101',
  EBAY_MY: '207',
  EBAY_NL: '146',
  EBAY_PH: '211',
  EBAY_PL: '212',
  EBAY_SG: '216',
  EBAY_US: '0',
};

const DEFAULT_TRADING_SITE_ID = '0';
const DEFAULT_CONTENT_LANGUAGE = 'en-US';

/** Normalize the marketplace code stored in the DB to eBay's own value. */
export const normalizeMarketplaceId = (marketplace: string | null | undefined): string => {
  const code = (marketplace ?? '').trim().toUpperCase();
  if (code === '') {
    return 'EBAY_US';
  }
  return MARKETPLACE_ALIASES[code] ?? code;
};

/** `Content-Language` header value for a platform language code (`fr` → `fr-FR`). */
export const contentLanguageFor = (lang: string | null | undefined): string => {
  const code = (lang ?? '').trim().toLowerCase();
  return CONTENT_LANGUAGE_BY_LANG[code] ?? DEFAULT_CONTENT_LANGUAGE;
};

/** Numeric Trading API site id for a normalized marketplace code. */
export const tradingSiteIdFor = (marketplaceId: string): string =>
  TRADING_SITE_IDS[marketplaceId] ?? DEFAULT_TRADING_SITE_ID;

/** Conservative locale guess for eBay API refinement parameters. */
export const localeForContentLanguage = (contentLanguage: string): string => {
  const [language, region] = contentLanguage.split('-');
  return region ? `${language}_${region.toUpperCase()}` : 'en_US';
};
