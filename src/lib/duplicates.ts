// Duplicate rules for the staff "Add rider" flow. Pure functions, shared by
// the drawer and the server so both apply the same priorities.
import { nrcMatches, phonesMatch } from "./shirt-stock";

/** UCI ID is exactly 11 digits, kept as text so leading zeros survive. */
export function isValidUci(v: string): boolean {
  return /^\d{11}$/.test(v);
}

/** Lower-case, NFC, punctuation and repeated spaces removed. */
export function normaliseName(name: string): string {
  return name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type DuplicateKind = "uci" | "nrc" | "name_dob" | "phone";

/** Highest priority first: UCI (hard block), NRC, name + DOB, phone. */
export const DUPLICATE_PRIORITY: DuplicateKind[] = ["uci", "nrc", "name_dob", "phone"];

export type DuplicateFields = {
  uci_id?: string | null;
  nrc?: string | null;
  full_name?: string | null;
  dob?: string | null;
  phone?: string | null;
};

/** The strongest reason `row` looks like the same rider as `candidate`, or null. */
export function classifyDuplicate(candidate: DuplicateFields, row: DuplicateFields): DuplicateKind | null {
  const uci = (candidate.uci_id ?? "").trim();
  if (uci && (row.uci_id ?? "").trim() === uci) return "uci";
  if (candidate.nrc && row.nrc && nrcMatches(candidate.nrc, row.nrc)) return "nrc";
  const cn = normaliseName(candidate.full_name ?? "");
  const cd = (candidate.dob ?? "").slice(0, 10);
  if (cn && cd && cn === normaliseName(row.full_name ?? "") && cd === (row.dob ?? "").slice(0, 10)) {
    return "name_dob";
  }
  if (candidate.phone && row.phone && phonesMatch(candidate.phone, row.phone)) return "phone";
  return null;
}

/** Only a UCI match is a hard block; the others can be overridden with a reason. */
export function isHardBlock(kind: DuplicateKind): boolean {
  return kind === "uci";
}

/** Appends "Duplicate override: reason" to the note, keeping what was there. */
export function appendOverrideNote(note: string | null | undefined, reason: string): string {
  const line = `Duplicate override: ${reason.trim()}`;
  const existing = (note ?? "").trim();
  return existing ? `${existing}\n${line}` : line;
}
