# Reviewed silent film playback

Status: Accepted for this implementation, 2026-11-25. Extends ADR 1076 / Films.

## Decision and scope

A presenter selects a saved private rehearsal, previews it, explicitly confirms
its visual sequence/holds/jumps/blanking, and creates a separate immutable silent
playback. Anyone opening its explicit link must still pass the source owner's
current read ACL and Films toggle. This is not public sharing, a narration or
client-delivery approval, nor an automatic change to the source project/head.
The recorder's original private take remains unchanged.

One existing Films feature/toggle owns this extension; no new registry, store,
role, capability advertisement, node/agent pack or OpenWOP wire change. Approval
is a human UI action, not an AI tool or workflow approval interrupt. Workflow
orchestration, public releases, offline bundles, MP4, audio association and
collaborative approval are separate increments. DeckTalk composes this host
primitive with its own source loader, current project access and Brand adapter.

## Authority and data

`performances.ts` already supplies the source-authorized revision loader and
recorder-only first-version take reads. `playbacks.ts` reuses both. POST requires
source write access, a saved take owned by the caller, explicit `reviewed:true`,
a stable request ID and a review hash over the audience-safe visuals plus the
resolved appearance. A changed appearance/visual identity refuses approval.
There is no client-supplied FilmSpec, URL or timing replacement in this request.

Documents/CAS stores a private user-owned record per approval request. Version1
pins source/revision/visual hash, bounded timing, approved-by identity,
private take reference and closed palette/font appearance. The source authority
is rechecked on every list/read/write. Generic Document reads retain the private
owner gate. The playback API explicitly projects only film/timing/appearance,
revision and creation time after current source read authorization. It excludes
notes, source text, take name/id, recorder and approval identity. Later generic
Document versions cannot rewrite version1; deletion/owner changes revoke it.
Visuals are projected from the authorized exact source on every read; source
copy, notes and Media IDs are never duplicated into this separately owned
Document. Generic Documents access therefore cannot bypass source revocation.
Media URLs are resolved at read time under the source org and never persisted.
Missing/deleted media is reported, never fetched from arbitrary external URLs.

Playback discovery is private to the approver, paginated, and bounded to20 per
page. The exact revision comes from the source owner; canvas sources retain
ADR1076's current-version refusal, while DeckTalk can authorize a historical
saved storyboard through its current project ACL. A newer incompatible source
cannot silently rebind old timing. Brand appearance is copied at approval;
future cosmetic Brand changes do not repaint an existing approved snapshot.

## UX and recovery

A separate authenticated route uses the same trusted FilmStage and monotonic
useFilmTransport as private rehearsal. It loads no presenter/take response and
starts paused with explicit Play, pause, restart, seek, reduced-motion and full
screen. Reload opens the same approved identity. Fullscreen failure and missing
media are visible. No microphone, provider, run, paid dispatch or telemetry is
started. Auth change clears loaded state. A failed/unknown approval retries the
same request and conflicting reuse is refused; previous playbacks survive.

Acceptance: ordinary source readers may open an explicit approved link but may
not read another recorder's take; foreign tenant/org/project and revoked access
fail closed; approval requires a saved caller-owned take and write authority;
source/head/take remain unchanged; changed review hash or intent is refused;
first-version immutability, privacy projection and deterministic hold/jump/blank
replay; responsive keyboard playback with honest silent/access-checked labels.

All heavy builds/tests/browser checks run remotely with the established serial
whole-process resource supervisor. No deployment or publication is in scope.
Current-tree validation evidence is recorded separately; implementation alone
is not a passing CI or production claim.
