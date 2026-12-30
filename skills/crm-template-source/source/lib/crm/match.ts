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

/** Numbers are written with or without a country code, so the last eight digits decide. */
function phoneKey(phone: unknown): string | null {
  const digits = String(phone ?? "").normalize("NFKC").replace(/\D/g, "");
  return digits ? digits.slice(-8) : null;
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
  const phone = phoneKey(incoming.phone);
  const samePhone = phone ? candidates.filter((row) => phoneKey(row.phone) === phone) : [];
  if (samePhone.length) return samePhone.length === 1 ? samePhone[0] : null;
  return candidates.length === 1 && !conflicts(phoneKey(candidates[0].phone), phone) ? candidates[0] : null;
}
