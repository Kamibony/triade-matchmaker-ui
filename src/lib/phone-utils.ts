/**
 * Canonical Brazilian phone utilities shared across server, scripts, and UI.
 *
 * Solves two systemic issues:
 * 1. Leading trunk zeros ("092...") and concatenated/invalid digit strings (timestamps, CNPJs).
 * 2. Meta Cloud API 12-digit vs 13-digit Brazil mobile mismatch ("559292475438" vs "5592992475438")
 *    WITHOUT resorting to bare 8-digit suffixes that collide across different DDDs/states.
 */

export type BrazilPhoneType = 'mobile' | 'landline' | 'unknown';

const VALID_BR_DDDS = new Set([
  '11', '12', '13', '14', '15', '16', '17', '18', '19',
  '21', '22', '24', '27', '28',
  '31', '32', '33', '34', '35', '37', '38',
  '41', '42', '43', '44', '45', '46', '47', '48', '49',
  '51', '53', '54', '55',
  '61', '62', '63', '64', '65', '66', '67', '68', '69',
  '71', '73', '74', '75', '77', '79',
  '81', '82', '83', '84', '85', '86', '87', '88', '89',
  '91', '92', '93', '94', '95', '96', '97', '98', '99'
]);

/**
 * Extracts clean national Brazilian digits (10 or 11 digits: DDD + subscriber number).
 * Returns null if the input is not a plausible Brazilian phone number (e.g. timestamp, CNPJ, "N/A").
 */
export function extractBrazilNationalDigits(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const rawStr = String(raw).trim();
  if (!rawStr) return null;

  // Reject obvious placeholder strings or timestamps like "27/11/2026, 15:36:37"
  if (/^\d{2}\/\d{2}\/\d{4}/.test(rawStr) || /^\d{4}-\d{2}-\d{2}/.test(rawStr)) {
    return null;
  }

  // If multiple phones are concatenated with "/" or ";" or "|", take the first candidate
  const firstSegment = rawStr.split(/[\/;|,\n]+/)[0]?.trim() || rawStr;
  let digits = firstSegment.replace(/\D/g, '');
  if (digits.length < 10) {
    digits = rawStr.replace(/\D/g, '');
  }
  if (digits.length < 10 || digits.length > 15) return null;

  // Strip international prefix 0055 or 55 when total length is 12 or 13
  if (digits.startsWith('0055') && (digits.length === 14 || digits.length === 15)) {
    digits = digits.slice(4);
  } else if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    digits = digits.slice(2);
  }

  // Strip domestic trunk prefix '0' (e.g. 092991462510 -> 92991462510)
  while (digits.startsWith('0') && digits.length > 10) {
    digits = digits.slice(1);
  }

  if (digits.length !== 10 && digits.length !== 11) return null;

  const ddd = digits.slice(0, 2);
  if (!VALID_BR_DDDS.has(ddd)) return null;

  const subscriber = digits.slice(2);
  // Reject repeated dummy digits like 999999999 or 00000000
  if (/^(\d)\1+$/.test(subscriber)) return null;

  return digits;
}

/**
 * Classifies a Brazilian phone as mobile vs landline based on DDD + subscriber first digit.
 */
export function classifyBrazilPhone(raw: string | null | undefined): BrazilPhoneType {
  const national = extractBrazilNationalDigits(raw);
  if (!national) return 'unknown';

  const subscriber = national.slice(2);
  if (subscriber.length === 9 && subscriber.startsWith('9')) return 'mobile';
  if (subscriber.length === 8) {
    const first = subscriber[0];
    if (first >= '6' && first <= '9') return 'mobile';
    if (first >= '2' && first <= '5') return 'landline';
  }
  return 'unknown';
}

/**
 * Returns standard E.164-like digits with country code 55.
 * For mobile numbers with 8 subscriber digits, upgrades to the standard 13-digit format (55 + DDD + 9 + 8 digits).
 * For landlines, returns 12-digit format (55 + DDD + 8 digits).
 */
export function normalizeBrazilPhoneCanonical(raw: string | null | undefined): string | null {
  const national = extractBrazilNationalDigits(raw);
  if (!national) return null;

  const ddd = national.slice(0, 2);
  const subscriber = national.slice(2);

  if (subscriber.length === 9 && subscriber.startsWith('9')) {
    return `55${ddd}${subscriber}`;
  }
  if (subscriber.length === 8) {
    const first = subscriber[0];
    if (first >= '6' && first <= '9') {
      return `55${ddd}9${subscriber}`;
    }
    return `55${ddd}${subscriber}`;
  }
  return `55${national}`;
}

/**
 * Returns a 12-digit DDD-preserving lookup key (`55 + DDD + last8`).
 * Guarantees 100% match between 13-digit (`5592992475438`) and Meta Cloud API's
 * 12-digit (`559292475438`) format WITHOUT cross-DDD collisions!
 */
export function canonicalBrazilPhoneKey(raw: string | null | undefined): string | null {
  const national = extractBrazilNationalDigits(raw);
  if (!national) return null;
  const ddd = national.slice(0, 2);
  const last8 = national.slice(-8);
  return `55${ddd}${last8}`;
}

/**
 * Returns all valid DDD-preserving variants for matching/lookup (12-digit key + 13-digit mobile if applicable).
 * Never returns a bare 8-digit suffix without DDD.
 */
export function getBrazilPhoneVariants(raw: string | null | undefined): string[] {
  const set = new Set<string>();
  const key12 = canonicalBrazilPhoneKey(raw);
  const norm = normalizeBrazilPhoneCanonical(raw);
  if (key12) set.add(key12);
  if (norm) set.add(norm);
  return [...set];
}

/**
 * Formats a normalized phone for display: +55 (92) 98498-8484.
 */
export function formatBrazilPhoneDisplay(raw: string | null | undefined): string {
  const norm = normalizeBrazilPhoneCanonical(raw);
  if (!norm) return String(raw || '');
  if (norm.length === 13) {
    return `+55 (${norm.slice(2, 4)}) ${norm.slice(4, 9)}-${norm.slice(9)}`;
  }
  if (norm.length === 12) {
    return `+55 (${norm.slice(2, 4)}) ${norm.slice(4, 8)}-${norm.slice(8)}`;
  }
  return `+${norm}`;
}

/**
 * Masks a phone number for safe server logging (LGPD): +5592****5438.
 */
export function maskPhoneForLogs(raw: string | null | undefined): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 8) return '***';
  return `${digits.slice(0, 4)}****${digits.slice(-4)}`;
}
