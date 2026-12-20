# Add rider drawer — stricter checks, guardian consent, UCI ID

Improves the existing Add rider drawer on sayagyi.org. No database changes, no new columns, no edits to existing registrations, results or consent records. No rider is added by me during the build.

## What you'll see

**UCI ID (new field, optional)**
- 11 digits exactly, kept as text so leading zeros survive. Empty is allowed.
- Same UCI ID already in this race (any non-cancelled rider): red block with "Open existing registration". No "Add anyway", and the Add button stays disabled.
- Same UCI ID found in another race: a green "Known rider" line with "Use these details" to fill name, date of birth and NRC from that earlier entry. The UCI ID is reused as typed; the app never creates or changes a UCI ID.

**Duplicate warnings, in this order**
1. UCI ID — hard block (above).
2. NRC — "Needs review" warning.
3. Same name and date of birth — warning. Names are compared ignoring capitals, extra spaces and punctuation.
4. Phone (last 8 digits) — softer note: "Phone also used by …; family members may share a number."

For 2–4, "Add anyway" stays disabled until a reason is typed. On save the note becomes the staff note followed by a new line "Duplicate override: [reason]"; anything already typed in the note is kept. Who added the rider and when come from the existing added-by and created fields.

**Riders under 18 on race day**
- A Guardian section appears: name, relationship, phone (all required) and its own tick box for guardian consent, separate from the waiver tick.
- Both times are stamped by the server at save, each only when its own box is ticked. The browser never sends a time.
- Riders 18 and over see no guardian section and nothing guardian-related is saved.

**Permission**
- Before inserting, the server confirms the signed-in person is active MCF staff or an active organizer of that exact race. Otherwise: "You are not allowed to add riders to this event", and nothing is saved. There is no fallback to public registration.

**Deadline and bib ranges**
- A line at the top of the drawer shows the race's own registration state ("Public registration closed on 17 Dec 2026"), read from the event. Staff and organizers can still add riders after it.
- Bib ranges work for both styles of race setup (`bib_from`/`bib_to` and `bib_start`/`bib_end`, plus the second block), in the drawer, the capacity panel, bib issue and the Excel export.

## Technical details

- `src/lib/bib-blocks.ts`: `bibBlocks` reads `bib_start ?? bib_from` and `bib_end ?? bib_to`; `EventDivision` gains optional `bib_from`, `bib_to`. Confirmed on live data: mcf-december-cycling-2026 uses `bib_from`/`bib_to`; kbz-mtb-2026 uses `bib_start`/`bib_end` and `bib_start_2`/`bib_end_2`.
- New `src/lib/duplicates.ts` (pure): `normaliseName` (NFC, lower-case, strip punctuation, collapse spaces), `isValidUci` (`/^\d{11}$/`), `classifyDuplicate(candidate, row)` returning `uci | nrc | name_dob | phone`, `appendOverrideNote(note, reason)`. Existing phone/NRC helpers reused.
- `findEventDuplicates`: input gains `uci_id`, `full_name`, `dob`; selects add `uci_id, dob`; returns each match with its kind, sorted by priority. Separate query for the same `uci_id` in other events (session client, RLS decides visibility) returning name, dob, nrc, event name.
- `addEventRegistration`:
  - Authorisation first: `context.access.kind === 'staff'` (already verified active) or `context.access.eventIds.includes(ev.id)`; identity comes only from the verified session token. `app_private` is not reachable through the public API and stays private; the existing trigger calling `app_private.can_manage_event(auth.uid(), NEW.event_id)` remains the final authority, and its rejection is mapped to the same clear error.
  - Re-runs the duplicate check server-side: a same-event UCI match always rejects; any other match rejects unless a non-empty `overrideReason` (trimmed, max 300) is supplied.
  - Under 18 (completed years on `events.date`, via the existing age helper) requires `guardian_name`, `guardian_relationship`, `guardian_phone` and `guardianConsent === true`; then sets `guardian_consent_at = now` and `guardian_consent_version`. `waiver_accepted_at` set only when the waiver is ticked.
  - Payload adds `uci_id` and the guardian columns; still never sends `entry_source`, `added_by`, `status`, `bib_no`, `reference_no`.
- Event select adds `registration_open, registration_deadline, registration_closes_at` (all three exist on `events`; December has `registration_deadline = 2026-12-17`).
- Types: `EventRegistrationRow` gains `uci_id`, `guardian_name`, `guardian_relationship`, `guardian_phone`, `guardian_consent_at`, `guardian_consent_version`. Detail drawer and Excel export show UCI ID and guardian fields.

## Tests (vitest, run and reported before publishing)

- UCI: 11 digits pass; 10, 12, letters fail; "00012345678" keeps its zeros.
- Duplicate priority: UCI beats NRC beats name+DOB beats phone; name match ignores case and spacing; same name with different DOB is not a match.
- Override: empty or blank reason refused; note "abc" + reason "twin brother" gives "abc\nDuplicate override: twin brother"; empty note gives just the override line.
- Guardian: 17y 11m on race day requires all four; 18 on race day requires none.
- Bib blocks: `bib_from`/`bib_to` class gives the right capacity and range text; mixed and second-block classes unchanged.
- Existing 30 tests still pass; typecheck and build clean.

## Two items I still need from you

1. **Guardian consent version.** I cannot read existing registrations from here, so I do not know the value the public site saves. Until you give it, the build keeps it in one named constant and I will not publish; the first step of the build is to set it from your answer.
2. **Acceptance test with Win Yar.** No January selection event is published today (only NC26, World BMX Day, KBZ MTB and MCF December are). Unless you say otherwise I will add no rider myself: I'll deliver a step-by-step checklist for Win Yar (sign in, open the January race, blocked UCI duplicate, override with reason, under-18 guardian path, organizer of another race refused) and record each outcome you report before anything is published.
