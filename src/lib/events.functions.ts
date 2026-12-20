import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { checkDivisionAge } from "@/lib/age-class";
import {
  appendOverrideNote,
  classifyDuplicate,
  DUPLICATE_PRIORITY,
  isHardBlock,
  isValidUci,
  type DuplicateFields,
  type DuplicateKind,
} from "@/lib/duplicates";
import { guardianConsentVersion, isMinorOnRaceDay, missingGuardianFields } from "@/lib/guardian-consent";
import { sizeLeft } from "@/lib/shirt-stock";
import { requireStaffOrOrganizer } from "@/integrations/supabase/auth-middleware";
import type {
  EventRow,
  EventRegistrationRow,
  EventOrganizerRow,
} from "@/lib/db-types";

export type EventWithCounts = EventRow & {
  counts: Record<string, number>;
  total: number;
};

export const listMyEvents = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .handler(async ({ context }) => {
    let query = context.supabase
      .from("events")
      .select("id, slug, name_en, name_mm, date, divisions, shirt_sizes, shirt_stock, max_participants, published, registration_open, registration_deadline, registration_closes_at")
      .eq("published", true)
      .order("date", { ascending: false });

    if (context.access.kind === "organizer") {
      query = query.in("id", context.access.eventIds);
    }

    const { data: events, error } = await query;
    if (error) throw new Error(error.message);
    const list = (events ?? []) as unknown as EventRow[];
    if (list.length === 0) return [] as EventWithCounts[];

    const { data: regs, error: regErr } = await context.supabase
      .from("event_registrations")
      .select("event_id, status")
      .in(
        "event_id",
        list.map((e) => e.id),
      );
    if (regErr) throw new Error(regErr.message);

    const byEvent = new Map<string, Record<string, number>>();
    for (const r of regs ?? []) {
      const row = r as { event_id: string; status: string };
      const m = byEvent.get(row.event_id) ?? {};
      m[row.status] = (m[row.status] ?? 0) + 1;
      byEvent.set(row.event_id, m);
    }

    return list.map((e) => {
      const counts = byEvent.get(e.id) ?? {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return { ...e, counts, total };
    }) as EventWithCounts[];
  });

const ListRegsInput = z.object({
  slug: z.string().min(1),
  query: z.string().max(80).optional(),
  status: z.string().optional(),
  division: z.string().optional(),
  exportAll: z.boolean().optional(),
});

const REG_COLS =
  "id, event_id, reference_no, full_name, phone, division, team_club, status, bib_no, status_note, payment_proof_path, payment_proof_uploaded_by, created_at, status_updated_at, blood_type, dob, address, nrc_photo_path, nrc_photo_back_path, info_updated_at, shirt_size, emergency_contact_name, emergency_contact_phone, entry_source, added_by, uci_id, guardian_name, guardian_relationship, guardian_phone, guardian_consent_at";
const PAGE = 1000;

export const listEventRegistrations = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof ListRegsInput>) => ListRegsInput.parse(input))
  .handler(async ({ data, context }) => {
    const { data: ev, error: evErr } = await context.supabase
      .from("events")
      .select("id, slug, name_en, name_mm, date, divisions, shirt_sizes, shirt_stock, max_participants, published, registration_open, registration_deadline, registration_closes_at")
      .eq("slug", data.slug)
      .eq("published", true)
      .maybeSingle();
    if (evErr) throw new Error(evErr.message);
    if (!ev) throw new Error("Event not found");
    const event = ev as unknown as EventRow;

    const buildQuery = () => {
      let q = context.supabase
        .from("event_registrations")
        .select(REG_COLS)
        .eq("event_id", event.id)
        .order("created_at", { ascending: false });

      if (data.status === "age_mismatch" || data.status === "staff_added") {
        /* filtered after the summary query below */
      } else if (data.status === "proof_not_paid") q = q.not("payment_proof_path", "is", null).eq("status", "registered");
      else if (data.status === "no_proof") q = q.is("payment_proof_path", null).neq("status", "cancelled");
      else if (data.status === "paid_no_bib") q = q.eq("status", "paid").is("bib_no", null);
      else if (data.status) q = q.eq("status", data.status);
      if (data.division) q = q.eq("division", data.division);
      const search = data.query?.trim();
      if (search) {
        const like = `%${search.replace(/[%_]/g, (m) => `\\${m}`)}%`;
        const parts = [`full_name.ilike.${like}`, `phone.ilike.${like}`, `reference_no.ilike.${like}`];
        if (/^\d{1,9}$/.test(search)) parts.push(`bib_no.eq.${Number(search)}`);
        q = q.or(parts.join(","));
      }
      return q;
    };

    // Page through every matching row so no server row limit can cut the
    // list (or the export) short.
    const rows: unknown[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data: pageRows, error } = await buildQuery().range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      rows.push(...(pageRows ?? []));
      if (!pageRows || pageRows.length < PAGE) break;
    }

    // Whole-event summary, independent of filters.
    const { data: allRows, error: allErr } = await context.supabase
      .from("event_registrations")
      .select("id, full_name, status, division, bib_no, shirt_size, dob, created_at, entry_source")
      .eq("event_id", event.id)
      .order("created_at", { ascending: true });
    if (allErr) throw new Error(allErr.message);
    type Lite = {
      id: string;
      full_name: string | null;
      status: string;
      division: string | null;
      bib_no: number | null;
      shirt_size: string | null;
      dob: string | null;
      entry_source: string | null;
    };
    const all = (allRows ?? []) as unknown as Lite[];

    const sizeCounts: Record<string, number> = {};
    const paidConfirmedBySize: Record<string, number> = {};
    const bibsByDivision: Record<string, number> = {};
    let paidConfirmed = 0;
    let registered = 0;
    const ageMismatchIds: string[] = [];
    const staffAddedIds: string[] = [];
    const pendingBib: Array<{ id: string; full_name: string | null }> = [];
    for (const r of all) {
      if (r.status !== "cancelled" && r.shirt_size) {
        sizeCounts[r.shirt_size] = (sizeCounts[r.shirt_size] ?? 0) + 1;
      }
      if (r.status === "paid" || r.status === "confirmed") {
        paidConfirmed++;
        if (r.shirt_size) paidConfirmedBySize[r.shirt_size] = (paidConfirmedBySize[r.shirt_size] ?? 0) + 1;
      }
      if (r.status === "registered") registered++;
      if (r.bib_no != null && r.division && r.status !== "cancelled") {
        bibsByDivision[r.division] = (bibsByDivision[r.division] ?? 0) + 1;
      }
      if (
        r.status !== "cancelled" &&
        checkDivisionAge((event.divisions ?? []).find((d) => d.id === r.division), r.division, r.dob, event.date).mismatch
      )
        ageMismatchIds.push(r.id);
      if (r.status !== "cancelled" && r.entry_source === "staff") staffAddedIds.push(r.id);
      if (r.status === "paid" && r.bib_no == null) pendingBib.push({ id: r.id, full_name: r.full_name });
    }

    const filtered = ((rows ?? []) as unknown as EventRegistrationRow[]).filter(
      (r) =>
        (data.status !== "age_mismatch" || ageMismatchIds.includes(r.id)) &&
        (data.status !== "staff_added" || staffAddedIds.includes(r.id)),
    );

    // Resolve added-by user ids to display names via the user's session.
    const addedByNames = await lookupNames(
      context.supabase,
      [...new Set(filtered.map((r) => r.added_by).filter((v): v is string => !!v))],
    );

    return {
      event,
      registrations: filtered,
      sizeCounts,
      paidConfirmedBySize,
      capacity: {
        paidConfirmed,
        registered,
        bibsByDivision,
        usedBibs: all.map((r) => r.bib_no).filter((b): b is number => b != null),
      },
      pendingBib,
      ageMismatchIds,
      staffAddedIds,
      addedByNames,
    };
  });

export const getEventRegistration = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: { id: string }) => z.object({ id: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const { data: row, error } = await context.supabase
      .from("event_registrations")
      .select("*")
      .eq("id", data.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!row) throw new Error("Registration not found");
    const reg = row as unknown as EventRegistrationRow;
    reg.uploader_names = await lookupUploaderNames(context.supabase, reg);
    return reg;
  });

// Resolve user ids to display names via the user's session.
// Falls back silently when RLS hides the row (UI shows "staff").
async function lookupNames(
  sb: { from: (t: string) => unknown },
  ids: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (ids.length === 0) return out;
  type Q = { select: (c: string) => { in: (c: string, v: string[]) => Promise<{ data: unknown }> } };
  try {
    const staff = await (sb.from("mcf_card_staff") as Q).select("user_id, display_name, email").in("user_id", ids);
    for (const r of (staff.data ?? []) as Array<{ user_id: string; display_name: string | null; email: string | null }>) {
      out[r.user_id] = r.display_name || r.email || "staff";
    }
    const orgs = await (sb.from("event_organizers") as Q).select("user_id, display_name, email").in("user_id", ids);
    for (const r of (orgs.data ?? []) as Array<{ user_id: string; display_name: string | null; email: string | null }>) {
      if (!out[r.user_id]) out[r.user_id] = r.display_name || r.email || "organizer";
    }
  } catch {
    /* ignore */
  }
  return out;
}

async function lookupUploaderNames(
  sb: { from: (t: string) => unknown },
  reg: EventRegistrationRow,
): Promise<Record<string, string>> {
  const ids = [
    reg.payment_proof_uploaded_by,
    reg.nrc_photo_uploaded_by,
    reg.nrc_photo_back_uploaded_by,
    reg.added_by,
  ].filter((v): v is string => !!v);
  return lookupNames(sb, ids);
}

export const getProofSignedUrl = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: { id: string }) => z.object({ id: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const { data: row, error } = await context.supabase
      .from("event_registrations")
      .select("payment_proof_path")
      .eq("id", data.id)
      .maybeSingle<{ payment_proof_path: string | null }>();
    if (error) throw new Error(error.message);
    const path = row?.payment_proof_path;
    if (!path) throw new Error("No payment proof on file");

    const { data: signed, error: signErr } = await context.supabase.storage
      .from("event-payment-proofs")
      .createSignedUrl(path, 60);
    if (signErr) throw new Error(signErr.message);
    return { url: signed.signedUrl };
  });

export const getNrcPhotoSignedUrl = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: { id: string; side: "front" | "back" }) =>
    z.object({ id: z.string().min(1), side: z.enum(["front", "back"]) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const col = data.side === "front" ? "nrc_photo_path" : "nrc_photo_back_path";
    const { data: row, error } = await context.supabase
      .from("event_registrations")
      .select(col)
      .eq("id", data.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const path = (row as Record<string, string | null> | null)?.[col];
    if (!path) throw new Error(`No NRC ${data.side} photo on file`);
    const { data: signed, error: signErr } = await context.supabase.storage
      .from("event-nrc-photos")
      .createSignedUrl(path, 60);
    if (signErr) throw new Error(signErr.message);
    return { url: signed.signedUrl };
  });

const opt = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

const UpdateInfoInput = z.object({
  id: z.string().min(1),
  full_name: z.string().trim().min(2).max(120),
  phone: z
    .string()
    .trim()
    .regex(/^[0-9+\- ]{5,30}$/, "Phone may contain only digits, + and -"),
  nrc: opt(80),
  father_name: opt(120),
  dob: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => {
      if (!v) return true;
      const d = new Date(v);
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(d.getTime()) && d < new Date();
    }, "Date of birth must be a valid past date"),
  address: opt(300),
  division: z.string().min(1),
  team_club: opt(120),
  note: opt(500),
  blood_type: z
    .enum(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "unknown", ""])
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
  emergency_contact_name: opt(120),
  emergency_contact_phone: z
    .string()
    .trim()
    .nullable()
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => !v || /^[0-9+\- ]{5,30}$/.test(v), "Emergency phone may contain only digits, + and -"),
  shirt_size: opt(20),
});

export const updateRegistrationInfo = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof UpdateInfoInput>) => UpdateInfoInput.parse(input))
  .handler(async ({ data, context }) => {
    const { data: cur, error: curErr } = await context.supabase
      .from("event_registrations")
      .select("id, event_id, status")
      .eq("id", data.id)
      .maybeSingle<{ id: string; event_id: string; status: string }>();
    if (curErr) throw new Error(curErr.message);
    if (!cur) throw new Error("Registration not found");
    if (cur.status === "cancelled") throw new Error("Cancelled registrations cannot be edited");

    const { data: ev, error: evErr } = await context.supabase
      .from("events")
      .select("divisions, shirt_sizes")
      .eq("id", cur.event_id)
      .maybeSingle<{ divisions: { id: string }[] | null; shirt_sizes: string[] | null }>();
    if (evErr) throw new Error(evErr.message);
    if (!(ev?.divisions ?? []).some((d) => d.id === data.division)) {
      throw new Error("Division is not valid for this event");
    }
    if (data.shirt_size && !(ev?.shirt_sizes ?? []).includes(data.shirt_size)) {
      throw new Error("Shirt size is not valid for this event");
    }

    const patch = {
      full_name: data.full_name,
      phone: data.phone,
      nrc: data.nrc,
      father_name: data.father_name,
      dob: data.dob,
      address: data.address,
      division: data.division,
      team_club: data.team_club,
      note: data.note,
      blood_type: data.blood_type,
      emergency_contact_name: data.emergency_contact_name,
      emergency_contact_phone: data.emergency_contact_phone,
      shirt_size: data.shirt_size,
    };
    const { data: row, error } = await (context.supabase
      .from("event_registrations") as unknown as {
      update: (p: typeof patch) => {
        eq: (c: string, v: string) => {
          select: (cols: string) => {
            single: () => Promise<{ data: unknown; error: { message: string } | null }>;
          };
        };
      };
    })
      .update(patch)
      .eq("id", data.id)
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    return row as unknown as EventRegistrationRow;
  });

const BI_NOT_ALLOWED =
  "You are not allowed to add riders to this event / ဤပြိုင်ပွဲတွင် ပြိုင်ပွဲဝင် ထည့်ခွင့် မရှိပါ";

/**
 * Same rule as the database's app_private.can_manage_event(uid, ev): active
 * MCF staff, or an active organizer of this exact event. `access` comes from
 * the verified session token (requireStaffOrOrganizer), never from the browser.
 */
function canManageEvent(access: { kind: "staff" | "organizer"; eventIds: string[] }, eventId: string): boolean {
  return access.kind === "staff" || access.eventIds.includes(eventId);
}

type DupRow = {
  id: string;
  reference_no: string | null;
  full_name: string | null;
  phone: string | null;
  nrc: string | null;
  uci_id: string | null;
  dob: string | null;
  status: string;
};
export type DuplicateMatch = Pick<DupRow, "id" | "reference_no" | "full_name" | "phone" | "status"> & {
  kind: DuplicateKind;
};

/** Non-cancelled riders in this race that look like the candidate, strongest reason first. */
async function scanDuplicates(
  sb: { from: (t: string) => unknown },
  eventId: string,
  candidate: DuplicateFields,
): Promise<DuplicateMatch[]> {
  type Q = {
    select: (c: string) => {
      eq: (c: string, v: string) => {
        neq: (c: string, v: string) => {
          range: (a: number, b: number) => Promise<{ data: unknown; error: { message: string } | null }>;
        };
      };
    };
  };
  const matches: DuplicateMatch[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data: pageRows, error } = await (sb.from("event_registrations") as Q)
      .select("id, reference_no, full_name, phone, nrc, uci_id, dob, status")
      .eq("event_id", eventId)
      .neq("status", "cancelled")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const list = (pageRows ?? []) as DupRow[];
    for (const r of list) {
      const kind = classifyDuplicate(candidate, r);
      if (kind) {
        matches.push({ id: r.id, reference_no: r.reference_no, full_name: r.full_name, phone: r.phone, status: r.status, kind });
      }
    }
    if (list.length < PAGE) break;
  }
  matches.sort((a, b) => DUPLICATE_PRIORITY.indexOf(a.kind) - DUPLICATE_PRIORITY.indexOf(b.kind));
  return matches;
}

const DupInput = z.object({
  slug: z.string().min(1),
  phone: z.string().max(40).optional(),
  nrc: z.string().max(80).optional(),
  uci_id: z.string().max(20).optional(),
  full_name: z.string().max(120).optional(),
  dob: z.string().max(10).optional(),
});

export type KnownRider = {
  full_name: string | null;
  dob: string | null;
  nrc: string | null;
  event_name: string | null;
};

/**
 * Possible duplicates in this race (UCI, NRC, name + DOB, phone), plus the
 * same UCI ID's most recent entry in another race the caller may manage.
 */
export const findEventDuplicates = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof DupInput>) => DupInput.parse(input))
  .handler(async ({ data, context }) => {
    const { data: ev, error: evErr } = await context.supabase
      .from("events")
      .select("id")
      .eq("slug", data.slug)
      .eq("published", true)
      .maybeSingle<{ id: string }>();
    if (evErr) throw new Error(evErr.message);
    if (!ev) throw new Error("Event not found");
    if (!canManageEvent(context.access, ev.id)) throw new Error(BI_NOT_ALLOWED);

    const candidate: DuplicateFields = {
      uci_id: (data.uci_id ?? "").trim() || null,
      nrc: (data.nrc ?? "").trim() || null,
      full_name: (data.full_name ?? "").trim() || null,
      dob: (data.dob ?? "").trim() || null,
      phone: (data.phone ?? "").trim() || null,
    };
    const hasAny = candidate.uci_id || candidate.nrc || candidate.phone || (candidate.full_name && candidate.dob);
    const matches = hasAny ? await scanDuplicates(context.supabase, ev.id, candidate) : [];

    // Known rider: the same UCI ID in another race. Only records the caller is
    // authorised for — staff see all races, an organizer only their own.
    let known: KnownRider | null = null;
    const uci = candidate.uci_id;
    if (uci && isValidUci(uci)) {
      let q = context.supabase
        .from("event_registrations")
        .select("full_name, dob, nrc, event_id, created_at")
        .eq("uci_id", uci)
        .neq("event_id", ev.id);
      if (context.access.kind === "organizer") q = q.in("event_id", context.access.eventIds);
      const { data: others } = await q.order("created_at", { ascending: false }).limit(1);
      const o = ((others ?? []) as unknown as Array<{
        full_name: string | null;
        dob: string | null;
        nrc: string | null;
        event_id: string;
      }>)[0];
      if (o) {
        const { data: oe } = await context.supabase
          .from("events")
          .select("name_en, name_mm")
          .eq("id", o.event_id)
          .maybeSingle<{ name_en: string | null; name_mm: string | null }>();
        known = { full_name: o.full_name, dob: o.dob, nrc: o.nrc, event_name: oe?.name_en ?? oe?.name_mm ?? null };
      }
    }
    return { matches, known };
  });

const phoneOpt = (label: string) =>
  z
    .string()
    .trim()
    .nullable()
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => !v || /^[0-9+\- ]{5,30}$/.test(v), `${label} may contain only digits, + and -`);

const AddRiderInput = z.object({
  slug: z.string().min(1),
  full_name: z.string().trim().min(2).max(120),
  phone: z
    .string()
    .trim()
    .regex(/^[0-9+\- ]{5,30}$/, "Phone may contain only digits, + and -"),
  uci_id: z
    .string()
    .trim()
    .nullable()
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => !v || isValidUci(v), "UCI ID must be exactly 11 digits"),
  nrc: opt(80),
  father_name: opt(120),
  dob: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => {
      if (!v) return true;
      const d = new Date(v);
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(d.getTime()) && d < new Date();
    }, "Date of birth must be a valid past date"),
  address: opt(300),
  division: z.string().min(1),
  team_club: opt(120),
  note: opt(500),
  blood_type: z
    .enum(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "unknown", ""])
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
  emergency_contact_name: opt(120),
  emergency_contact_phone: phoneOpt("Emergency phone"),
  shirt_size: opt(20),
  waiverAccepted: z.boolean(),
  guardian_name: opt(120),
  guardian_relationship: opt(60),
  guardian_phone: phoneOpt("Guardian phone"),
  guardianConsent: z.boolean().optional(),
  overrideReason: opt(300),
});

/**
 * Staff/organizer adds a rider. Order matters:
 *  1. the caller must be allowed to manage this event (checked here, because
 *     the database would otherwise file the row as a public registration);
 *  2. duplicates are re-checked on the server (same UCI ID = refused; any
 *     other match needs a reason, which is appended to the note);
 *  3. a rider under 18 on race day needs guardian details and consent.
 * The insert runs under the caller's own session, and the database sets
 * entry_source, added_by, status, bib_no and reference_no. Consent and waiver
 * times come from the server clock, each only when its box was ticked.
 */
export const addEventRegistration = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof AddRiderInput>) => AddRiderInput.parse(input))
  .handler(async ({ data, context }) => {
    const { data: evRow, error: evErr } = await context.supabase
      .from("events")
      .select("*")
      .eq("slug", data.slug)
      .eq("published", true)
      .maybeSingle();
    if (evErr) throw new Error(evErr.message);
    if (!evRow) throw new Error("Event not found");
    const ev = evRow as unknown as {
      id: string;
      slug: string;
      date: string | null;
      divisions: { id: string }[] | null;
      shirt_sizes: string[] | null;
      shirt_stock: Record<string, number> | null;
      guardian_consent_version?: string | null;
    };

    if (!canManageEvent(context.access, ev.id)) throw new Error(BI_NOT_ALLOWED);

    if (!(ev.divisions ?? []).some((d) => d.id === data.division)) {
      throw new Error("Class is not valid for this event");
    }
    if (data.shirt_size && !(ev.shirt_sizes ?? []).includes(data.shirt_size)) {
      throw new Error("Jersey size is not valid for this event");
    }
    if (!data.waiverAccepted) {
      throw new Error("The waiver must be confirmed before adding a rider");
    }

    // Guardian: required for a rider under 18 on the event date.
    const minor = isMinorOnRaceDay(data.dob, ev.date);
    let consentVersion: string | null = null;
    if (minor) {
      const missing = missingGuardianFields(data);
      if (missing.length > 0) {
        throw new Error(`Rider is under 18 on race day — still needed: ${missing.join(", ")}.`);
      }
      consentVersion = guardianConsentVersion(ev);
      if (!consentVersion) {
        throw new Error(
          "Guardian consent wording is not set up for this event yet, so a rider under 18 cannot be added. Ask MCF to set it.",
        );
      }
    }

    // Duplicates, re-checked on the server.
    const dups = await scanDuplicates(context.supabase, ev.id, {
      uci_id: data.uci_id,
      nrc: data.nrc,
      full_name: data.full_name,
      dob: data.dob,
      phone: data.phone,
    });
    const hard = dups.find((d) => isHardBlock(d.kind));
    if (hard) {
      throw new Error(
        `UCI ID ${data.uci_id} is already registered in this event (${hard.reference_no ?? hard.full_name ?? "existing rider"}). Open the existing registration instead.`,
      );
    }
    let note = data.note;
    if (dups.length > 0) {
      if (!data.overrideReason) {
        throw new Error("Possible duplicate — a reason is required to add this rider anyway.");
      }
      note = appendOverrideNote(data.note, data.overrideReason);
    }

    // Sold-out jersey check: stock minus paid/confirmed riders of that size.
    if (data.shirt_size && ev.shirt_stock) {
      const { data: takenRows, error: takenErr } = await context.supabase
        .from("event_registrations")
        .select("id")
        .eq("event_id", ev.id)
        .eq("shirt_size", data.shirt_size)
        .in("status", ["paid", "confirmed"]);
      if (takenErr) throw new Error(takenErr.message);
      const left = sizeLeft(ev.shirt_stock, data.shirt_size, {
        [data.shirt_size]: (takenRows ?? []).length,
      });
      if (left <= 0) {
        throw new Error(`No ${data.shirt_size} jerseys left. Choose another size.`);
      }
    }

    const now = new Date().toISOString();
    const payload: Record<string, string | null> = {
      event_id: ev.id,
      full_name: data.full_name,
      phone: data.phone,
      uci_id: data.uci_id,
      nrc: data.nrc,
      father_name: data.father_name,
      dob: data.dob,
      address: data.address,
      division: data.division,
      team_club: data.team_club,
      note,
      blood_type: data.blood_type,
      emergency_contact_name: data.emergency_contact_name,
      emergency_contact_phone: data.emergency_contact_phone,
      shirt_size: data.shirt_size,
      waiver_accepted_at: now,
    };
    if (minor) {
      payload["guardian_name"] = data.guardian_name;
      payload["guardian_relationship"] = data.guardian_relationship;
      payload["guardian_phone"] = data.guardian_phone;
      payload["guardian_consent_at"] = now;
      payload["guardian_consent_version"] = consentVersion;
    }
    // context.supabase carries the caller's own session token, so the
    // database sees auth.uid() and records the row as staff-added.
    const { data: row, error } = await (context.supabase
      .from("event_registrations") as unknown as {
      insert: (p: typeof payload) => {
        select: (cols: string) => {
          single: () => Promise<{ data: unknown; error: { message: string } | null }>;
        };
      };
    })
      .insert(payload)
      .select("*")
      .single();
    if (error) {
      if (error.message.toLowerCase().includes("row-level security")) throw new Error(BI_NOT_ALLOWED);
      throw new Error(error.message);
    }
    const reg = row as unknown as EventRegistrationRow;
    reg.uploader_names = await lookupNames(context.supabase, reg.added_by ? [reg.added_by] : []);
    return reg;
  });

const UpdateStatusInput = z.object({
  id: z.string().min(1),
  status: z.enum(["registered", "paid", "confirmed", "cancelled"]),
  note: z.string().max(500).nullable().optional(),
});

export const updateRegistrationStatus = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof UpdateStatusInput>) => UpdateStatusInput.parse(input))
  .handler(async ({ data, context }) => {
    const patch = {
      status: data.status,
      status_note: (data.note ?? "").trim() || null,
    };
    const { data: row, error } = await (context.supabase
      .from("event_registrations") as unknown as {
      update: (p: typeof patch) => {
        eq: (
          col: string,
          val: string,
        ) => {
          select: (cols: string) => {
            single: () => Promise<{ data: unknown; error: { message: string } | null }>;
          };
        };
      };
    })
      .update(patch)
      .eq("id", data.id)
      .select(
        "id, event_id, reference_no, full_name, phone, division, team_club, status, bib_no, status_note, payment_proof_path, created_at, status_updated_at",
      )
      .single();
    if (error) throw new Error(error.message);
    return row as unknown as EventRegistrationRow;
  });

function requireAdmin(access: { kind: string; isAdmin: boolean }) {
  if (access.kind !== "staff" || !access.isAdmin) {
    throw new Response("Forbidden: admin staff only", { status: 403 });
  }
}

export const listEventOrganizers = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: { event_id: string }) =>
    z.object({ event_id: z.string().min(1) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    requireAdmin(context.access);
    const { data: rows, error } = await context.supabase
      .from("event_organizers")
      .select("id, user_id, event_id, display_name, email, active, created_at")
      .eq("event_id", data.event_id)
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    return (rows ?? []) as unknown as EventOrganizerRow[];
  });

const AddOrganizerInput = z.object({
  event_id: z.string().min(1),
  display_name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(200),
});

export const addEventOrganizer = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof AddOrganizerInput>) => AddOrganizerInput.parse(input))
  .handler(async ({ data, context }) => {
    requireAdmin(context.access);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Find or invite the auth user.
    let userId: string | null = null;
    const { data: invited, error: invErr } = await supabaseAdmin.auth.admin.inviteUserByEmail(
      data.email,
    );
    if (invErr) {
      // User may already exist — look them up.
      const { data: list, error: listErr } = await supabaseAdmin.auth.admin.listUsers();
      if (listErr) throw new Error(listErr.message);
      const existing = list.users.find(
        (u) => u.email?.toLowerCase() === data.email.toLowerCase(),
      );
      if (!existing) throw new Error(invErr.message);
      userId = existing.id;
    } else {
      userId = invited.user?.id ?? null;
    }

    const payload = {
      event_id: data.event_id,
      user_id: userId,
      display_name: data.display_name,
      email: data.email,
      active: true,
    };
    const { data: row, error } = await (supabaseAdmin
      .from("event_organizers") as unknown as {
      insert: (p: typeof payload) => {
        select: (cols: string) => {
          single: () => Promise<{ data: unknown; error: { message: string } | null }>;
        };
      };
    })
      .insert(payload)
      .select("id, user_id, event_id, display_name, email, active, created_at")
      .single();
    if (error) throw new Error(error.message);
    return row as unknown as EventOrganizerRow;
  });

export const toggleOrganizerActive = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: { id: string; active: boolean }) =>
    z.object({ id: z.string().min(1), active: z.boolean() }).parse(input),
  )
  .handler(async ({ data, context }) => {
    requireAdmin(context.access);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: row, error } = await (supabaseAdmin
      .from("event_organizers") as unknown as {
      update: (p: { active: boolean }) => {
        eq: (
          col: string,
          val: string,
        ) => {
          select: (cols: string) => {
            single: () => Promise<{ data: unknown; error: { message: string } | null }>;
          };
        };
      };
    })
      .update({ active: data.active })
      .eq("id", data.id)
      .select("id, user_id, event_id, display_name, email, active, created_at")
      .single();
    if (error) throw new Error(error.message);
    return row as unknown as EventOrganizerRow;
  });

const UpdateBibInput = z.object({
  id: z.string().min(1),
  bib_no: z.number().int().positive().max(999999).nullable(),
});

export const updateRegistrationBib = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: z.input<typeof UpdateBibInput>) => UpdateBibInput.parse(input))
  .handler(async ({ data, context }) => {
    const { data: cur, error: curErr } = await context.supabase
      .from("event_registrations")
      .select("id, status")
      .eq("id", data.id)
      .maybeSingle<{ id: string; status: string }>();
    if (curErr) throw new Error(curErr.message);
    if (!cur) throw new Error("Registration not found");
    if (cur.status !== "paid" && cur.status !== "confirmed") {
      throw new Error("A bib can only be set for Paid or Confirmed riders.");
    }
    const patch = { bib_no: data.bib_no };
    const { data: row, error } = await (context.supabase
      .from("event_registrations") as unknown as {
      update: (p: typeof patch) => {
        eq: (c: string, v: string) => {
          select: (cols: string) => {
            single: () => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
          };
        };
      };
    })
      .update(patch)
      .eq("id", data.id)
      .select("*")
      .single();
    if (error) {
      if (error.code === "23505") throw new Error(`Bib ${data.bib_no} is already in use`);
      throw new Error(error.message);
    }
    return row as unknown as EventRegistrationRow;
  });

const DOC_KINDS = ["payment_proof", "nrc_front", "nrc_back"] as const;
type DocKind = (typeof DOC_KINDS)[number];
const MAX_DOC_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const PROOF_TYPES: Record<string, string> = { ...IMAGE_TYPES, "application/pdf": "pdf" };

export const uploadRegistrationDocument = createServerFn({ method: "POST" })
  .middleware([requireStaffOrOrganizer])
  .inputValidator((input: FormData) => {
    if (!(input instanceof FormData)) throw new Error("Expected form data");
    const id = String(input.get("id") ?? "");
    const kind = String(input.get("kind") ?? "") as DocKind;
    const file = input.get("file");
    if (!id) throw new Error("Missing registration id");
    if (!DOC_KINDS.includes(kind)) throw new Error("Unknown document type");
    if (!(file instanceof File)) throw new Error("No file attached");
    const allowed = kind === "payment_proof" ? PROOF_TYPES : IMAGE_TYPES;
    if (!allowed[file.type]) {
      throw new Error(kind === "payment_proof" ? "Use a JPG, PNG, WebP or PDF file" : "Use a JPG, PNG or WebP photo");
    }
    if (file.size > MAX_DOC_BYTES) throw new Error("File is larger than 5 MB");
    return { id, kind, file };
  })
  .handler(async ({ data, context }) => {
    const { data: cur, error: curErr } = await context.supabase
      .from("event_registrations")
      .select("id, event_id, status")
      .eq("id", data.id)
      .maybeSingle<{ id: string; event_id: string; status: string }>();
    if (curErr) throw new Error(curErr.message);
    if (!cur) throw new Error("Registration not found");
    if (cur.status === "cancelled") throw new Error("Cancelled registrations cannot receive uploads");

    const allowed = data.kind === "payment_proof" ? PROOF_TYPES : IMAGE_TYPES;
    const ext = allowed[data.file.type];
    const ts = Date.now();
    const bucket = data.kind === "payment_proof" ? "event-payment-proofs" : "event-nrc-photos";
    const name =
      data.kind === "payment_proof"
        ? `staff-${ts}.${ext}`
        : data.kind === "nrc_front"
          ? `nrc-front-staff-${ts}.${ext}`
          : `nrc-back-staff-${ts}.${ext}`;
    const path = `${cur.event_id}/${cur.id}/${name}`;

    const { error: upErr } = await context.supabase.storage
      .from(bucket)
      .upload(path, data.file, { upsert: false, contentType: data.file.type });
    if (upErr) throw new Error(upErr.message);

    const col =
      data.kind === "payment_proof" ? "payment_proof_path" : data.kind === "nrc_front" ? "nrc_photo_path" : "nrc_photo_back_path";
    const patch = { [col]: path } as Record<string, string>;
    const { data: row, error } = await (context.supabase
      .from("event_registrations") as unknown as {
      update: (p: Record<string, string>) => {
        eq: (c: string, v: string) => {
          select: (cols: string) => {
            single: () => Promise<{ data: unknown; error: { message: string } | null }>;
          };
        };
      };
    })
      .update(patch)
      .eq("id", cur.id)
      .select("*")
      .single();
    if (error) throw new Error(`File uploaded but the record could not be updated: ${error.message}`);
    const reg = row as unknown as EventRegistrationRow;
    reg.uploader_names = await lookupUploaderNames(context.supabase, reg);
    return reg;
  });
