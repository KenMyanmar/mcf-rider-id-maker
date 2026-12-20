import { describe, expect, it } from "vitest";
import { guardianConsentVersion, isMinorOnRaceDay, missingGuardianFields } from "./guardian-consent";

describe("isMinorOnRaceDay", () => {
  it("17y 11m on race day is a minor", () => {
    expect(isMinorOnRaceDay("2009-01-10", "2026-12-20")).toBe(true);
  });
  it("turning 18 on race day is not a minor", () => {
    expect(isMinorOnRaceDay("2008-12-20", "2026-12-20")).toBe(false);
  });
  it("the day before the 18th birthday is still a minor", () => {
    expect(isMinorOnRaceDay("2008-12-21", "2026-12-20")).toBe(true);
  });
  it("missing DOB or event date is not treated as a minor", () => {
    expect(isMinorOnRaceDay(null, "2026-12-20")).toBe(false);
    expect(isMinorOnRaceDay("2010-01-01", null)).toBe(false);
  });
});

describe("missingGuardianFields", () => {
  it("a minor needs name, relationship, phone and consent", () => {
    expect(missingGuardianFields({})).toEqual([
      "guardian name",
      "guardian relationship",
      "guardian phone",
      "guardian consent",
    ]);
  });
  it("consent must be explicitly true", () => {
    expect(
      missingGuardianFields({ guardian_name: "Daw Mya", guardian_relationship: "Mother", guardian_phone: "09123456789", guardianConsent: false }),
    ).toEqual(["guardian consent"]);
  });
  it("complete guardian details pass", () => {
    expect(
      missingGuardianFields({ guardian_name: "Daw Mya", guardian_relationship: "Mother", guardian_phone: "09123456789", guardianConsent: true }),
    ).toEqual([]);
  });
});

describe("guardianConsentVersion", () => {
  it("December uses its verified version", () => {
    expect(guardianConsentVersion({ slug: "mcf-december-cycling-2026" })).toBe("mcf-dec-2026-guardian-v1");
  });
  it("December's version is not applied to other events", () => {
    expect(guardianConsentVersion({ slug: "january-selection-2027" })).toBeNull();
    expect(guardianConsentVersion({ slug: "kbz-mtb-2026" })).toBeNull();
  });
  it("an event's own setting wins", () => {
    expect(guardianConsentVersion({ slug: "mcf-december-cycling-2026", guardian_consent_version: "x-v2" })).toBe("x-v2");
  });
});
