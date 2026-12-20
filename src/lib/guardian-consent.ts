// Guardian consent for riders under 18 on race day. The consent version is
// per event: it names the exact wording the guardian agreed to.
import { ageOnDate } from "./age-class";

/**
 * Consent version per event slug. Add a line when a new event's guardian
 * consent wording is approved. An event's own `guardian_consent_version`
 * setting, when present, wins over this list.
 */
const CONSENT_VERSION_BY_SLUG: Record<string, string> = {
  "mcf-december-cycling-2026": "mcf-dec-2026-guardian-v1",
};

export function guardianConsentVersion(event: {
  slug?: string | null;
  guardian_consent_version?: string | null;
}): string | null {
  const own = (event.guardian_consent_version ?? "").trim();
  if (own) return own;
  return (event.slug ? CONSENT_VERSION_BY_SLUG[event.slug] : undefined) ?? null;
}

/** Under 18 = fewer than 18 completed years on the event date. Unknown DOB or date = not known to be a minor. */
export function isMinorOnRaceDay(dob: string | null | undefined, eventDate: string | null | undefined): boolean {
  const age = ageOnDate(dob, eventDate);
  return age != null && age < 18;
}

export type GuardianInput = {
  guardian_name?: string | null;
  guardian_relationship?: string | null;
  guardian_phone?: string | null;
  guardianConsent?: boolean | null;
};

/** Names of the guardian items still missing for a minor (empty = complete). */
export function missingGuardianFields(g: GuardianInput): string[] {
  const out: string[] = [];
  if (!(g.guardian_name ?? "").trim()) out.push("guardian name");
  if (!(g.guardian_relationship ?? "").trim()) out.push("guardian relationship");
  if (!(g.guardian_phone ?? "").trim()) out.push("guardian phone");
  if (g.guardianConsent !== true) out.push("guardian consent");
  return out;
}
