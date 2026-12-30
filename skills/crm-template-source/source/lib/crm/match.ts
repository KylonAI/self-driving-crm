/**
 * Which existing record an incoming name means, when no domain or email settles it.
 * A wrong match files one customer's work under another, so anything that conflicts or
 * fits several records matches none of them and the intake creates a new record.
 */

const LEGAL_FORMS: Array<[string, RegExp]> = [
  ["kk", /株式会社|[(（]株[)）]|㈱/],
  ["yk", /有限会社|[(（]有[)）]|㈲/],
  ["gk", /合同会社|[(（]同[)）]/],
];

function legalForm(name: unknown): string | null {
  return LEGAL_FORMS.find(([, pattern]) => pattern.test(String(name ?? "")))?.[0] ?? null;
}

/** Both sides say something, and they say different things. */
const conflicts = (a: string | null, b: string | null) => Boolean(a && b && a !== b);

type Phone = { country: string | null; number: string };

/** Country codes of one and two digits; every other one has three. */
const COUNTRY = /^(?:1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|\d{3})/;

/** "+81 90 1111 2222", "+81 (0)90-1111-2222" and "0081 90…" carry their country; "090-1111-2222" does not. */
function parsePhone(phone: unknown): Phone | null {
  const text = String(phone ?? "").normalize("NFKC").replace(/\(0\)/g, "").trim();
  const digits = text.replace(/\D/g, "");
  if (!digits) return null;
  const international = text.startsWith("+") ? digits : digits.startsWith("00") ? digits.slice(2) : null;
  const country = international?.match(COUNTRY)?.[0];
  return country && international ? { country, number: international.slice(country.length).replace(/^0/, "") } : { country: null, number: digits };
}

/** The whole number has to be the same, however it is written: 080-1111-2222 is not 090-1111-2222. */
function samePhone(a: Phone, b: Phone): boolean {
  if (a.country && b.country) return a.country === b.country && a.number === b.number;
  if (!a.country && !b.country) {
    const [short, long] = [a.number, b.number].sort((x, y) => x.length - y.length);
    return short === long || (/^[2-9]\d{9}$/.test(short) && long === `1${short}`);
  }
  const [abroad, home] = a.country ? [a, b] : [b, a];
  return home.number === abroad.number || home.number === `${abroad.country === "1" ? "1" : "0"}${abroad.number}`;
}

const domainKey = (domain: unknown) => String(domain ?? "").trim().toLowerCase() || null;

/** The one company, among those whose name is the same without its legal form, that nothing contradicts. */
export function pickCompany<T extends { name?: unknown; domain?: unknown }>(candidates: T[], incoming: { name: string; domain: string | null }): T | null {
  const fits = candidates.filter(
    (row) => !conflicts(domainKey(row.domain), domainKey(incoming.domain)) && !conflicts(legalForm(row.name), legalForm(incoming.name)),
  );
  return fits.length === 1 ? fits[0] : null;
}

/** The person of that name in the company: by phone when several share the name, else the only one, unless the phone differs. */
export function pickPerson<T extends { phone?: unknown }>(candidates: T[], incoming: { phone?: unknown }): T | null {
  const phone = parsePhone(incoming.phone);
  if (!phone) return candidates.length === 1 ? candidates[0] : null;
  const known = candidates.map((row) => ({ row, phone: parsePhone(row.phone) }));
  const fits = known.filter((item) => item.phone && samePhone(item.phone, phone));
  if (fits.length) return fits.length === 1 ? fits[0].row : null;
  return known.length === 1 && !known[0].phone ? known[0].row : null;
}
