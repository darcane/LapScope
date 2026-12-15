/* Session browser, track map, and multi-lap comparison charts (issue #30). */

const LAP_CHANNELS = "speed_kmh,throttle,brake,steer,slip_front,slip_rear,lap_time,pos_x,pos_y,pos_z";

/* raw_* channel names (the backend generates the same set from packet.FIELDS);
   appended to lap fetches only while the Settings raw-data toggle is on */
const RAW_CHANNELS = RAW_FIELDS.flatMap(([name, count]) =>
  count === 1 ? [`raw_${name}`] : RAW_WHEELS.map((w) => `raw_${name}_${w}`)).join(",");
const channelList = () =>
  getSettings().rawAnalysis ? `${LAP_CHANNELS},${RAW_CHANNELS}` : LAP_CHANNELS;

/* overlay palette: distinct on the dark theme and identical between map and
   charts. Entry 0 follows the Settings accent so a single picked lap matches
   the UI; the base color nearest the chosen accent is swapped for cyan
   (ACCENTS[..].clash, settings.js) so six overlaid laps stay tellable-apart. */
const BASE_PICK_COLORS = ["#22d3ee", "#f59e0b", "#a78bfa", "#34d399", "#f472b6", "#94a3b8"];
const MAX_PICKS = BASE_PICK_COLORS.length;

function accentPickPalette() {
  const a = accentDef();
  const pal = [...BASE_PICK_COLORS];
  pal[0] = a.pick;
  if (a.clash > 0) pal[a.clash] = BASE_PICK_COLORS[0];
  return pal;
}
let PICK_COLORS = accentPickPalette();

const state = {
  // exactly one of sessionId / groupId is set: the detail pane shows a single
  // session or a merged run group, and the lap table, header and picks all
  // key off which
  sessionId: null,
  groupId: null,
  session: null,  // resolved session object of the *displayed* session
  group: null,
  allSessions: [],  // last /api/sessions payload; browse.js filters over it
  sessionsById: {},  // every session the displayed laps came from, by id
  laps: [],
  // comparison tray, ordered; picks[0] is the reference lap ("A") the Δ chart,
  // zoom window and map extras are based on. Picks persist across session
  // switches (cross-session overlay), each carrying its own lap/session meta.
  // pick = { lapId, lap, session, color, data, auto }
  picks: [],
  colorMode: getSettings().defaultColor,
  mapMode: getSettings().defaultMapMode,
  charts: [],
  zoomRange: null,  // [distLo, distHi] while the charts are drag-zoomed
};

const pickOf = (lapId) => state.picks.find((p) => p.lapId === lapId);
const refPick = () => (state.picks[0] && state.picks[0].data ? state.picks[0] : null);
const pickLetter = (pick) => String.fromCharCode(65 + state.picks.indexOf(pick)); // A–F
const nextColor = () => PICK_COLORS.find((c) => !state.picks.some((p) => p.color === c));
function shortName(session) {
  const n = displayName(session);
  return n.length > 14 ? n.slice(0, 13) + "…" : n;
}
/* The number a lap wears anywhere in the UI. In a merged group every sprint
   member's own lap_number is 0, so the position has to come from the group's
   ordering (run_index); outside a group there is none and the lap's own
   number stands. Every label has to use this or a merged sprint group reads
   "Run 1" six times over (issue #74). */
const lapNo = (lap) => lap.run_index ?? lap.lap_number + 1;

/* tray chips / captions: the plain lap number is enough while every pick is
   from the displayed session; session names only appear once picks cross */
function chipLabel(pick, crossSession) {
  const n = lapNo(pick.lap);
  return crossSession
    ? `${shortName(pick.session)} · ${pick.session.route_kind === "sprint" ? "R" : "L"}${n}`
    : lapLabel(pick.session.route_kind, n);
}

/* dirty-lap markers inferred by the recorder (the game sends no official flag) */
const FLAG_META = {
  rewind: ["⏪", "rewind used during this lap"],
  contact: ["💥", "hard contact (wall / obstacle) during this lap"],
  cutoff: ["🏁", "time inferred — telemetry cut off at the finish with no finish signal"],
};

function flagIcons(flags) {
  if (!flags) return "";
  return flags.split(",")
    .map((f) => FLAG_META[f] ? `<span class="lap-flag" title="${FLAG_META[f][1]}">${FLAG_META[f][0]}</span>` : "")
    .join("");
}

const $ = (sel, root = document) => root.querySelector(sel);

function fmtLap(s) {
  if (!s || s <= 0) return "—";
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(3).padStart(6, "0")}`;
}
function fmtDate(ts) {
  return new Date(ts * 1000).toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}
/* like the API's display_name, but with the timestamp fallback rendered in
   the browser's timezone (the container runs UTC) */
function displayName(s) {
  return s.name || s.route_name || fmtDate(s.started_at);
}

/* ---------------- sessions sidebar ---------------- */

/* Overlapping polls can land out of order and paint a stale list (the same
   rule selectSession applies to its payload). */
let sessionsSeq = 0;
let everLoaded = false;

async function loadSessions() {
  const seq = ++sessionsSeq;
  let list;
  try {
    // quiet: this runs on a 15 s timer, and a dialog every 15 s while the
    // server is down is worse than the outage. The chip says it instead.
    list = await apiFetch("/api/sessions", { quiet: true, what: "load the sessions" });
  } catch {
    // a blip mid-session keeps the list that is already on screen; only a
    // page that never got one has nothing to say (issue #68)
    if (!everLoaded) showSessionListError();
    return;
  }
  if (seq !== sessionsSeq) return;  // an older poll landed late
  everLoaded = true;
  state.allSessions = list;
  browseIndex(list);   // the facet menus read the unfiltered list
  renderSessionList();
}

/* The sidebar's initial "loading…" is indistinguishable from a server that
   never answered, so say which it is. */
function showSessionListError() {
  const el = $("#session-list");
  if (!el) return;
  const box = document.createElement("div");
  box.className = "empty-hint";
  box.textContent = "Can't reach LapScope — the server isn't answering."
    + " Check that it is still running; this page retries every 15 seconds.";
  el.replaceChildren(box);
  lastListSig = null;  // so the real list paints as soon as one arrives
}

/* Mirrors the Live page's chip. Analysis has no socket, so the API calls are
   the heartbeat: apiFetch reports whether the server answered, and every
   call — including the 15 s poll — keeps this honest. */
function setConn(text, cls) {
  const el = $("#conn");
  if (!el) return;
  $("span", el).textContent = text;
  el.className = `chip ${cls}`;
}
onServerReachable((ok) =>
  setConn(ok ? "connected" : "server not answering", ok ? "ok" : "err"));

/* Exactly the fields a card renders — nothing else may enter the signature.
   state.sessionId in particular must stay out: selection is a class toggle
   in markActive(), and folding it in here would rebuild (and so scroll to
   the top of) the list on every click. */
const cardSig = (s) =>
  [s.id, s.name, s.route_name, s.lap_count, s.best_lap, s.car_name, s.car_known,
   s.car_class_letter, s.car_pi, s.drivetrain, s.track_type, s.conditions,
   s.route_kind, s.group_id, s.group_name].join("|");

let lastListSig = null;

/* Rebuilding #session-list empties a scrolled overflow container, which
   clamps scrollTop to 0 — and this runs on a 15 s poll plus after every
   edit. Rebuild only when the rendered content actually changed, and keep
   the scroll offset when it does. */
function renderSessionList() {
  const el = $("#session-list");
  if (!el) return;
  const total = state.allSessions.length;
  // nothing recorded yet = nothing to browse and nothing to pick: the bar and
  // the chip are chrome for a list that doesn't exist (issue #75)
  const bar = document.querySelector(".browse-bar");
  if (bar) bar.style.display = total ? "" : "none";
  setHint(total);
  renderDetailEmpty(total);
  const rows = browseApply(state.allSessions);
  browseStatus(rows.length, total);
  const sig = rows.map(cardSig).join("/");
  if (sig === lastListSig) { markActive(el); return; }
  lastListSig = sig;
  const top = el.scrollTop;
  el.replaceChildren(...(rows.length ? collapseGroups(rows) : [emptyHint(total)]));
  el.scrollTop = top;
  markActive(el);
  renderMergeHint();
}

/* The header chip. It said "pick a session, then tag laps to compare — up to
   6, across sessions" unconditionally: an instruction to pick from an empty
   list on a first run, and a repeated one afterwards. */
function setHint(total) {
  const el = $("#hint");
  if (!el) return;
  el.style.display = total ? "" : "none";
  el.textContent = (state.sessionId != null || state.groupId != null)
    ? "tag laps to compare — up to 6, across sessions"
    : "pick a session, then tag laps to compare — up to 6, across sessions";
}

/* The detail pane before anything is selected — two states, not one. Someone
   with 200 sessions needs "pick one"; someone who just double-clicked
   LapScope.exe needs to be told how to make Forza send anything at all, and
   the Live tab already holds those instructions, so this points at them
   instead of repeating them. (The old copy answered with "Drive with Data Out
   enabled (or run the simulator)" — naming a script that only exists in a
   source checkout, to a person who has an exe, and never saying where Data
   Out lives.) */
function renderDetailEmpty(total) {
  const host = $("#detail");
  const cur = host && host.firstElementChild;
  // only ever replaces itself: never a mounted session, and never the
  // transient "Session deleted." / "Ungrouped" notes, which are answers to
  // something the user just did
  if (!cur || cur.id !== "detail-empty") return;

  const box = document.createElement("div");
  box.id = "detail-empty";
  if (total) {
    box.className = "empty-hint";
    box.textContent = "No session selected — pick one from the list on the left.";
    host.replaceChildren(box);
    return;
  }
  box.className = "first-run";
  const h = document.createElement("h2");
  h.textContent = "No sessions yet";
  const p = document.createElement("p");
  p.textContent = "LapScope records by itself while you drive — there is nothing"
    + " to start here. It only needs Forza Horizon 6 to send its telemetry.";
  const go = document.createElement("a");
  go.className = "first-run-go";
  go.href = "index.html";
  go.textContent = "Set up Forza on the Live tab →";
  const sub = document.createElement("p");
  sub.className = "first-run-sub";
  sub.textContent = "The Live tab has the three settings to enter, the port this"
    + " install is listening on, and it says the moment the first packet"
    + " arrives. Your drives then show up in the list on the left.";
  box.append(h, p, go, sub);
  host.replaceChildren(box);
}

/* A merged group is one card where its members would have been several, at
   the position of its most recent member. Built from the FILTERED rows, so a
   filter matching 3 of 5 members says so rather than misreporting the group. */
function collapseGroups(rows) {
  // indexed, not two Array.filter scans per group inside a loop over every
  // row: this runs on the 15 s poll and after every edit (issue #74)
  const byGroup = (list) => {
    const m = new Map();
    for (const s of list)
      if (s.group_id != null) (m.get(s.group_id) || m.set(s.group_id, []).get(s.group_id)).push(s);
    return m;
  };
  const shown = byGroup(rows);
  const all = byGroup(state.allSessions);
  const seen = new Set();
  const out = [];
  for (const s of rows) {
    if (s.group_id == null) { out.push(sessionCard(s)); continue; }
    if (seen.has(s.group_id)) continue;
    seen.add(s.group_id);
    out.push(groupCard(shown.get(s.group_id), all.get(s.group_id)));
  }
  return out;
}

function groupCard(shown, all) {
  const lead = shown[0];
  const runs = all.reduce((n, s) => n + s.lap_count, 0);
  const bests = all.filter((s) => s.best_lap).map((s) => s.best_lap);
  const times = all.map((s) => s.started_at);
  const card = document.createElement("button");
  card.type = "button";
  card.className = "session-card group-card";
  card.dataset.gid = lead.group_id;
  cardBody(card, lead,
    lead.group_name || lead.route_name || fmtDate(Math.min(...times)));
  const mark = document.createElement("span");
  mark.className = "group-mark";
  mark.title = "merged run group";
  mark.textContent = "⛓";
  $(".title", card).prepend(mark);
  const partial = shown.length < all.length
    ? ` (${shown.length} match)` : "";
  $(".sub", card).textContent =
    `${fmtDate(Math.max(...times))} · ${all.length} sessions${partial}`
    + ` · ${runs} ${lapWord(lead.route_kind, runs)}`
    + ` · best ${fmtLap(bests.length ? Math.min(...bests) : null)}`;
  card.onclick = () => selectGroup(lead.group_id);
  return cardWrap(card);
}

/* Both card types are laid out the same way: name / car / tags / numbers.
   The car is one chip here for the same reason it is one in the header — a
   class badge on one line and a muted name two lines under it are two
   halves of a fact nobody reassembles. Everything inside is a span: a
   <button>'s content model is phrasing content, and the card is a button
   (issue #70). */
function cardBody(card, s, titleText) {
  const body = document.createElement("span");
  body.className = "card-body";
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = titleText;
  // the race type is a property of the track, so it rides with the track's
  // name rather than sitting on the car's line as if it described the car
  title.insertAdjacentHTML("beforeend", trackBadge(s.track_type));
  const sub = document.createElement("span");
  sub.className = "sub";
  body.append(title, carChip(s));
  // ...and the conditions describe the drive, not the track: their own line
  // under the car, and no line at all when the session is untagged
  body.insertAdjacentHTML("beforeend", condBadge(s.conditions));
  body.append(sub);
  card.append(body);
  return body;
}

/* A card is one button, so it is reachable by keyboard like anything else
   that acts on a click (issue #70) — but the ＋ quick-add is a second button
   and a button inside a button is invalid and unreachable. The wrapper is
   what the ＋ is positioned against, so the two are siblings. */
function cardWrap(card, extra) {
  const wrap = document.createElement("div");
  wrap.className = "card-wrap";
  wrap.append(card);
  if (extra) wrap.append(extra);
  return wrap;
}

/* Sittings worth merging: two or more ungrouped attempts at one route in one
   car, close together in time. Offered, never applied — dismissals are
   remembered per cluster so a decision doesn't come back every 15 s. */
function mergeSuggestions() {
  const dismissed = new Set(JSON.parse(
    localStorage.getItem("ls_merge_dismissed") || "[]"));
  const byPair = {};
  for (const s of state.allSessions) {
    if (s.group_id != null || !s.route_id || s.car_ordinal == null) continue;
    (byPair[`${s.route_id}:${s.car_ordinal}`] ||= []).push(s);
  }
  const out = [];
  for (const rows of Object.values(byPair))
    for (const cluster of timeClusters(rows)) {
      const sig = cluster.map((s) => s.id).join(",");
      if (!dismissed.has(sig)) out.push({ sig, cluster });
    }
  // sprint routes first (a circuit session already holds several laps), then
  // the biggest sitting
  return out.sort((a, b) =>
    (b.cluster[0].route_kind === "sprint") - (a.cluster[0].route_kind === "sprint")
    || b.cluster.length - a.cluster.length);
}

function dismissMerges(sigs) {
  const seen = JSON.parse(localStorage.getItem("ls_merge_dismissed") || "[]");
  localStorage.setItem("ls_merge_dismissed",
                       JSON.stringify([...new Set([...seen, ...sigs])].slice(-200)));
}

/* Not on someone's first afternoon. Two events — four laps, ninety seconds in
   — already raised "4 laps on this route in one sitting — merge them?", which
   asks a brand-new user to decide about run groups, a concept nothing has
   introduced yet. The offer is only worth making once there is a history
   worth tidying: either several sittings are waiting, or the library is big
   enough that merging is housekeeping rather than a first decision (#75). */
const MERGE_HINT_MIN_SITTINGS = 3;
const MERGE_HINT_MIN_SESSIONS = 5;

/* one wording for the banner and the review dialog behind it (#116) */
const MERGE_PROMISE = "One card, one lap list scored together. Nothing is"
  + " rewritten — you can ungroup any time.";
const MERGE_PROMISE_LC = MERGE_PROMISE[0].toLowerCase() + MERGE_PROMISE.slice(1);

function renderMergeHint() {
  const host = $("#merge-hint");
  if (!host) return;
  const all = mergeSuggestions();
  const worthAsking = all.length >= MERGE_HINT_MIN_SITTINGS
    || state.allSessions.length >= MERGE_HINT_MIN_SESSIONS;
  const [top] = worthAsking ? all : [];
  host.innerHTML = "";
  host.style.display = top ? "" : "none";
  if (!top) return;
  const { cluster, sig } = top;
  const s = cluster[0];
  const text = document.createElement("div");
  // laps, not sessions: on a circuit two sessions are rarely two laps, and the
  // review list right behind this banner prints the real count
  const runs = cluster.reduce((n, x) => n + x.lap_count, 0);
  text.textContent =
    `${runs} ${lapWord(s.route_kind, runs)} on `
    + `${s.route_name || "this route"} in one sitting — merge them?`;
  host.appendChild(text);
  // the question alone left people asking what they'd give up (discussion
  // #94): say what a group is and that it costs nothing, right where it's asked
  const what = document.createElement("div");
  what.className = "merge-hint-what";
  what.textContent = MERGE_PROMISE;
  host.appendChild(what);
  // the banner speaks for the newest sitting; the queue behind it is the
  // reason the review list exists, so say how deep it is
  if (all.length > 1) {
    const more = document.createElement("div");
    more.className = "merge-hint-more";
    more.textContent = `and ${all.length - 1} more sitting`
      + (all.length > 2 ? "s" : "");
    host.appendChild(more);
  }
  const row = document.createElement("div");
  row.className = "merge-hint-actions";
  const go = document.createElement("button");
  go.textContent = all.length > 1 ? "Review all" : "Review";
  go.title = "Go through every suggestion in one list";
  go.onclick = reviewMerges;
  const no = document.createElement("button");
  no.textContent = "Not now";
  no.title = all.length > 1
    ? "Hide this suggestion — the others stay" : "Hide this suggestion";
  no.onclick = () => { dismissMerges([sig]); renderMergeHint(); };
  row.append(go, no);
  host.append(row);
}

/* Every pending suggestion in one list, with the two verdicts applied to
   whatever is ticked: everything starts ticked, so the buttons read "merge
   all" / "dismiss all" until you say otherwise. Unticking is neither — that
   sitting stays pending and comes back. */
async function reviewMerges() {
  const all = mergeSuggestions();
  if (!all.length) return;
  const chosen = new Set(all.map((x) => x.sig));
  let handOff = null;   // set by a row's Edit button, opened after we close

  const extra = document.createElement("div");
  extra.className = "merge-review";

  const head = document.createElement("label");
  head.className = "rv-all";
  const headBox = document.createElement("input");
  headBox.type = "checkbox";
  headBox.checked = true;
  const headText = document.createElement("span");
  head.append(headBox, headText);
  extra.appendChild(head);

  /* showModal owns its buttons, so relabel them through the dialog we were
     mounted into rather than growing a callback API for one caller */
  const sync = () => {
    const box = extra.closest(".modal");
    const n = chosen.size;
    headBox.checked = n > 0;
    headBox.indeterminate = n > 0 && n < all.length;
    headText.textContent = `All ${all.length} sitting`
      + (all.length > 1 ? "s" : "") + (n < all.length ? ` (${n} picked)` : "");
    if (!box) return;
    $(".modal-ok", box).textContent = n ? `Merge ${n}` : "Merge";
    $(".modal-alt", box).textContent = n ? `Dismiss ${n}` : "Dismiss";
    for (const b of [$(".modal-ok", box), $(".modal-alt", box)]) b.disabled = !n;
  };
  headBox.onchange = () => {
    chosen.clear();
    if (headBox.checked) for (const x of all) chosen.add(x.sig);
    for (const cb of extra.querySelectorAll(".rv-row input"))
      cb.checked = headBox.checked;
    sync();
  };

  for (const { sig, cluster } of all) {
    const s = cluster[0];
    const runs = cluster.reduce((n, x) => n + x.lap_count, 0);
    const bests = cluster.filter((x) => x.best_lap).map((x) => x.best_lap);
    const label = document.createElement("label");
    label.className = "rv-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.onchange = () => {
      cb.checked ? chosen.add(sig) : chosen.delete(sig);
      sync();
    };
    label.appendChild(cb);
    label.appendChild(routeOutline(s.route_id));   // never null: see the filter
    const text = document.createElement("span");
    text.className = "rv-text";
    const title = document.createElement("span");
    title.className = "rv-title";
    const name = document.createElement("span");
    name.textContent = s.route_name || "Unnamed route";
    const count = document.createElement("span");
    count.className = "rv-count";
    count.textContent = `${cluster.length} sessions`;
    title.append(name, count);
    const sub = document.createElement("span");
    sub.className = "rv-sub";
    sub.textContent = `${fmtDate(Math.min(...cluster.map((x) => x.started_at)))}`
      + ` · ${s.car_name} · ${runs} ${lapWord(s.route_kind, runs)}`
      + ` · best ${fmtLap(bests.length ? Math.min(...bests) : null)}`;
    text.append(title, sub);
    label.append(text);
    // the way back to the per-route dialog, which is where naming a group and
    // pulling in an attempt from another sitting still live
    const edit = document.createElement("button");
    edit.className = "rv-edit";
    edit.textContent = "Edit";
    edit.title = "Merge this one by hand: pick the sessions and name the group";
    edit.onclick = (e) => {
      e.preventDefault();
      handOff = s;
      $(".modal-cancel", extra.closest(".modal")).click();
    };
    label.appendChild(edit);
    extra.appendChild(label);
  }
  sync();

  const verdict = await showModal({
    title: "Merge suggestions",
    message: "Each row is several attempts at one route in one car, driven in"
      + ` one sitting. Merged, they become ${MERGE_PROMISE_LC}`,
    extra,
    // sync() can only relabel these once the dialog exists, so they have to
    // start out already counting
    okText: `Merge ${all.length}`,
    altText: `Dismiss ${all.length}`,
    cancelText: "Close",
    wide: true,
  });
  if (handOff) { await mergeRuns(handOff); return; }
  const picked = all.filter((x) => chosen.has(x.sig));
  if (verdict === null || !picked.length) return;
  if (verdict === MODAL_ALT) {
    dismissMerges(picked.map((x) => x.sig));
    renderMergeHint();
    return;
  }
  // one POST per sitting: /api/groups takes one group at a time, and a failure
  // on the third must not cost the two that already landed
  const failed = [];
  for (const { cluster } of picked) {
    try {
      // quiet: the roll-up below reports all of them at once, and one dialog
      // per failed sitting would be a queue of modals
      await apiFetch("/api/groups", {
        quiet: true,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_ids: cluster.map((s) => s.id) }),
      });
    } catch (err) {
      failed.push(`${cluster[0].route_name || "Unnamed route"}: ${err.detail}`);
    }
  }
  await loadSessions();
  if (failed.length)
    await uiAlert(failed.length === picked.length
      ? "Couldn't merge" : "Some sittings weren't merged",
      `Merged ${picked.length - failed.length} of ${picked.length}. ${failed[0]}`
      + (failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""));
}

function emptyHint(total) {
  const el = document.createElement("div");
  el.className = "empty-hint";
  el.textContent = total
    ? "No sessions match these filters."
    : "No sessions recorded yet.";
  return el;
}

function markActive(el) {
  for (const card of el.querySelectorAll(".session-card"))
    card.classList.toggle("active", card.dataset.gid
      ? Number(card.dataset.gid) === state.groupId
      : Number(card.dataset.sid) === state.sessionId);
}

function sessionCard(s) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "session-card";
  card.dataset.sid = s.id;
  cardBody(card, s, displayName(s));
  // displayName falls back to the session's date, and this line used to open
  // with that same date — so on a fresh install, where nothing is named and no
  // route is known yet, EVERY card printed its timestamp twice (issue #75)
  const named = !!(s.name || s.route_name);
  $(".sub", card).textContent =
    (named ? `${fmtDate(s.started_at)} · ` : "")
    + `${s.lap_count} ${lapWord(s.route_kind, s.lap_count)}`
    + ` · best ${fmtLap(s.best_lap)}`;
  card.onclick = () => selectSession(s.id);
  let add = null;
  if (s.best_lap) {
    // grind workflow: build the overlay straight from the sidebar, one
    // best lap per attempt, without opening each session (issue #30)
    add = document.createElement("button");
    add.type = "button";
    add.className = "card-add";
    add.title = `Add this session's best ${lapWord(s.route_kind)} to the comparison (click again to remove)`;
    add.textContent = "＋";
    add.onclick = async (e) => {
      e.stopPropagation();
      const payload = await apiFetch(`/api/sessions/${s.id}/laps`,
                                     { what: "load that session" });
      const best = payload.laps.find((l) => l.is_best);
      if (!best) return;
      const existing = pickOf(best.id);
      if (existing) { promoteManual(); removePick(existing); }
      else await addPick(best, payload.session);
    };
  }
  return cardWrap(card, add);
}

/* rapid clicks race their fetches: only the latest selection may render its
   payload, or a slower response would show session A while state.sessionId
   is already B (same rule addPick applies to lap-data fetches) */
/* one counter for both entry points: a slow group payload must not paint
   over a session the user has already clicked, and vice versa */
let selectSeq = 0;

async function selectView(seq, url, what) {
  try {
    // quiet, then reported by hand: a selection the user has already replaced
    // must fail silently, and apiFetch cannot know that until it comes back
    const payload = await apiFetch(url, { what, quiet: true });
    return seq === selectSeq ? payload : null;  // newer selection landed
  } catch (err) {
    if (seq === selectSeq) uiAlert(err.title, err.detail);
    return null;
  }
}

/* Clone the detail pane and wire everything that doesn't care whether it is
   showing one session or a merged group: the map, its controls, and the
   lap-table header. */
function mountDetail() {
  const detail = $("#detail");
  destroyCharts();     // the pane about to be replaced owns them
  closeMenu();         // ...and its ⋯ menu, if one was left open
  detail.classList.remove("busy");
  detail.innerHTML = "";
  detail.appendChild($("#detail-template").content.cloneNode(true));
  $("#btn-map-png").onclick = exportMapPng;
  $("#color-mode").value = state.colorMode;
  $("#color-mode").onchange = (e) => {
    state.colorMode = e.target.value;
    saveSettings({ defaultColor: state.colorMode });
    drawMap();
  };
  for (const b of document.querySelectorAll("#map-mode button")) {
    b.classList.toggle("active", b.dataset.mode === state.mapMode);
    b.onclick = () => {
      state.mapMode = b.dataset.mode;
      saveSettings({ defaultMapMode: state.mapMode });
      for (const x of document.querySelectorAll("#map-mode button"))
        x.classList.toggle("active", x === b);
      const following = follow.on;  // ...but a followed car is the same car
      resetMapView(); // a 2D pan/zoom makes no sense under the 3D projection
      updateMapHint();
      drawMap();
      if (following) setFollow(true);
    };
  }
  updateMapHint();
  mountMapCanvas();
  bindReplayControls();
}

/* the #trackmap slot's listeners: the Pixi map's canvas survives pane
   re-clones (analysis-map.js), so it must not collect a second set */
function mountMapCanvas() {
  mountPixiCanvas();
  const map = $("#trackmap");
  if (!map || map.dataset.bound) return;
  map.dataset.bound = "1";
  bindMapDrag(map);
  bindMapContext(map);
  bindReplayKeys(map);
}

/* Laps + the sessions they came from (one for a session view, several for a
   group). Every pick carries its own session, so this is what lets the tray,
   map, charts and PNG caption work identically either way. */
function applyPayload(laps, sessions) {
  state.laps = laps;
  state.sessionsById = Object.fromEntries(sessions.map((s) => [s.id, s]));
  resetMapView();  // stale zoom/pan aimed at the old track's geometry (#48)
  renderLapHeader();
  renderSessionList();  // move the active highlight; no refetch, no scroll jump

  // preselect: best lap as A — but only while the tray holds no deliberate
  // picks. A manually built comparison must survive browsing other sessions
  // (the whole point of the cross-session overlay); the lone auto pick from
  // casual browsing is replaced like before.
  if (!state.picks.some((p) => !p.auto)) {
    state.picks.length = 0;
    const best = laps.find((l) => l.is_best);
    if (best) {
      addPick(best, state.sessionsById[best.session_id], { auto: true });
      return;  // renders itself
    }
  }
  renderPicks();
}

/* The detail pane while its next payload is in flight. Deliberately not a
   wipe-and-spinner: the previous session stays readable (and its charts
   alive) but goes visibly stale, so a slow load against a big database looks
   like work rather than like a dead click — the most-clicked action in the
   app had no feedback at all (issue #74). addPick has done this since it was
   written; this is the same idea. */
function setDetailBusy(on) {
  const el = $("#detail");
  if (el) el.classList.toggle("busy", on);
}

async function selectSession(id) {
  const seq = ++selectSeq;
  state.sessionId = id;
  state.groupId = null;
  setDetailBusy(true);
  const payload = await selectView(
    seq, `/api/sessions/${id}/laps`, "open that session");
  // a superseded selection must not clear the busy state its successor set
  if (!payload) { if (seq === selectSeq) setDetailBusy(false); return; }
  state.session = payload.session;  // PNG export captions from it
  mountDetail();
  wireSessionHeader(payload.session);
  applyPayload(payload.laps, [payload.session]);
}

/* The title is the one name that means "this sitting". Making it the button
   that renames it — like the route chip names the place and the car chip
   names the car — is what stops three similar-sounding verbs from being a
   choice you have to make in the abstract. The menu still lists all three;
   this is the shortcut for anyone who has learned the page. */
function editableTitle(text, { label, tip, onEdit }) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "name-edit title-edit";
  b.textContent = text;
  b.setAttribute("aria-label", label);
  b.title = tip;
  b.onclick = onEdit;
  return b;
}

function wireSessionHeader(s) {
  $("#session-title").replaceChildren(editableTitle(displayName(s), {
    label: "Rename this session",
    tip: "Rename this session — the label in the list on the left, this session only",
    onEdit: () => renameSession(s),
  }));
  // not lazy: one chip, already on screen, and the header must not wait for
  // an IntersectionObserver callback to stop being blank
  $("#header-route").replaceChildren(
    routeChip(s, { edit: () => renameRoute(s) }));
  $("#header-car").replaceChildren(carChip(s, { edit: () => renameCar(s) }));
  wireSessionMenu(s);
  const patch = (body, what) => apiFetch(`/api/sessions/${s.id}`, {
    what,
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  $("#cond-select").value = s.conditions || "";
  syncTagSelect($("#cond-select"));
  $("#cond-select").onchange = async (e) => {
    syncTagSelect(e.target);
    await patch({ conditions: e.target.value }, "save the conditions");
    loadSessions();
  };
  $("#track-select").value = s.track_type || "";
  syncTagSelect($("#track-select"));
  $("#track-select").onchange = async (e) => {
    syncTagSelect(e.target);
    await patch({ track_type: e.target.value }, "save the race type");
    await maybeRetagRoute(s, e.target.value);
    loadSessions();
  };
  // the one action left in the row: it only appears when there is a sitting
  // to merge, and it is the only header action with a moment to act on
  $("#btn-merge").onclick = () => mergeRuns(s);
  $("#btn-merge").style.display = mergeCandidates(s).length ? "" : "none";
}

/* An untagged select shows its "— race type —" placeholder and should read
   as an empty slot, not as a value someone chose. */
function syncTagSelect(sel) {
  sel.classList.toggle("unset", !sel.value);
}

/* Built separately from the rest of the header because "Reset edits" exists
   only while there are edits, and an edit can create or clear the last one
   (this used to be a style.display toggle on a permanently mounted button). */
function wireSessionMenu(s) {
  closeMenu();   // the wrap about to be replaced may be the open one
  $("#header-menu").replaceChildren(menuButton({
    label: "⋯",
    title: "Session actions",
    ariaLabel: "Session actions",
    items: [
      { heading: "Names", items: [
        { label: "Rename session…", hint: "this session only",
          onSelect: () => renameSession(s) },
        { label: "Name route…", hint: "every session driven at this place",
          onSelect: () => renameRoute(s) },
        { label: "Name car…", hint: "every session driven in this car",
          onSelect: () => renameCar(s) },
      ] },
      { heading: "Data", items: [
        { label: "Reprocess", hint: "re-run lap detection; manual edits are kept",
          onSelect: () => reprocessSession(s) },
        s.edit_count && { label: "Reset edits",
          hint: "undo every dismissed contact, flag override and exclusion",
          onSelect: () => resetEdits(s) },
        { label: "Export CSV…", hint: "full-rate telemetry, every timed lap in one file",
          onSelect: () => exportCsv(`/api/sessions/${s.id}/export.csv`,
                                    `Export ${displayName(s)}`) },
      ] },
      { items: [
        { label: "Delete session", hint: "with all of its telemetry — cannot be undone",
          danger: true, onSelect: () => deleteSession(s) },
      ] },
    ],
  }));
}

/* A merged group: several attempts at one route, browsed and scored as one.
   The session-scoped controls (type/conditions tags, Reprocess, Reset edits,
   Export CSV, Delete) act on exactly one session, so they are hidden here —
   each run row opens its own session for those. */
async function selectGroup(id) {
  const seq = ++selectSeq;
  state.sessionId = null;
  state.groupId = id;
  setDetailBusy(true);
  const payload = await selectView(
    seq, `/api/groups/${id}/laps`, "open that group");
  if (!payload) { if (seq === selectSeq) setDetailBusy(false); return; }
  const g = payload.group;
  state.group = g;
  state.session = payload.sessions[0];  // PNG export captions from it
  mountDetail();
  wireGroupHeader(g, payload.sessions);
  applyPayload(payload.laps, payload.sessions);
}

function wireGroupHeader(g, members) {
  $("#session-title").replaceChildren(editableTitle(g.display_name, {
    label: "Rename this group",
    tip: "Rename this group — the label on the merged card, this group only",
    onEdit: () => renameGroup(g),
  }));
  $("#header-badges").innerHTML =
    `<span class="group-badge" title="${members.length} sessions merged into one run group">⛓ merged</span>`;
  // members[0] carries the route: the group's own row has no route_id
  $("#header-route").replaceChildren(
    routeChip(members[0], { edit: () => renameRoute(members[0]) }));
  const car = carChip(g);   // a group's car is not nameable here — see the menu
  const count = document.createElement("span");
  count.className = "group-count";
  count.textContent =
    `${members.length} sessions · ${g.run_count} ${lapWord(g.route_kind, g.run_count)}`;
  car.appendChild(count);
  if (g.mixed) {
    const warn = document.createElement("span");
    warn.className = "tray-warn";
    warn.textContent = "⚠ members disagree on route or car";
    warn.title = "A reprocess re-fingerprinted a member onto another route."
      + " Times across it aren't comparable — remove it from the group.";
    car.appendChild(warn);
  }
  $("#header-car").replaceChildren(car);
  // the tags are session-scoped; each run row opens its own session for those
  for (const sel of ["#track-select", "#cond-select"]) $(sel).style.display = "none";
  $("#btn-merge").style.display = "none";
  wireGroupMenu(g, members);
}

function wireGroupMenu(g, members) {
  closeMenu();
  $("#header-menu").replaceChildren(menuButton({
    label: "⋯",
    title: "Group actions",
    ariaLabel: "Group actions",
    items: [
      { heading: "Names", items: [
        { label: "Rename group…", hint: "this group only",
          onSelect: () => renameGroup(g) },
        { label: "Name route…", hint: "every session driven at this place",
          onSelect: () => renameRoute(members[0]) },
      ] },
      { items: [
        { label: "Ungroup", hint: "split back into separate sessions — nothing is deleted",
          onSelect: () => ungroup(g) },
      ] },
    ],
  }));
}

const cap = (s) => s.replace(/^./, (c) => c.toUpperCase());

/* Sprint routes produce one timed run per visit, so the whole lap panel
   renames itself off the route's kind; a group view gains a column naming
   the session each run came from. Runs on mount, before the first
   renderLapRows / drawMap. */
function renderLapHeader() {
  const kind = state.session && state.session.route_kind;
  const one = lapWord(kind), many = lapWord(kind, 2);
  const group = state.groupId !== null;
  // timed rows only, so the heading agrees with the sidebar card's count
  // (the table also lists incomplete laps, which never score)
  const timed = state.laps.filter((l) => l.lap_time).length;
  const n = Object.keys(state.sessionsById).length;
  $("#laps-heading").textContent = group
    ? `${cap(many)} · ${timed} across ${n} session${n === 1 ? "" : "s"}`
    : cap(many);
  const head = $("#lap-head");
  head.innerHTML = "";
  const cols = ["Compare", cap(one), ...(group ? ["Recorded"] : []),
                "Time", "Gap", "", ""];
  for (const label of cols) {
    const th = document.createElement("th");
    th.textContent = label;
    head.appendChild(th);
  }
  const side = $("#map-side");
  if (side.classList.contains("empty-hint"))
    side.textContent =
      `Tag a ${one} to draw its racing line — add more to overlay them.`;
}

function renderLapRows() {
  const tbody = $("#lap-rows");
  if (!tbody) return;
  tbody.innerHTML = "";
  const kind = state.session && state.session.route_kind;
  const word = lapWord(kind);
  const group = state.groupId !== null;
  for (const l of state.laps) {
    const tr = document.createElement("tr");
    if (l.is_best) tr.className = "best";
    if (l.excluded) tr.className = "excluded";
    // an override never changes the icons' meaning, just their source
    const edited = (l.flags || "") !== (l.flags_auto || "");
    const pick = pickOf(l.id);
    // one toggle per lap; a picked lap wears its overlay letter + color.
    // A real button with aria-pressed, so it is reachable and its state is
    // readable without seeing the color (issue #70).
    const pickChip = pick
      ? `<button type="button" class="pick on" aria-pressed="true" style="color:${pick.color};border-color:${pick.color};background:${pick.color}26" title="Remove from the comparison">${pickLetter(pick)}</button>`
      : `<button type="button" class="pick" aria-pressed="false" title="Add to the comparison (up to ${MAX_PICKS} laps, across sessions)">+</button>`;
    // in a group every sprint member's own lap_number is 0, so the number
    // has to come from the group's ordering
    tr.innerHTML = `
      <td>${pickChip}</td>
      <td>${lapNo(l)}</td>
      ${group ? `<td class="run-when"><button class="lap-act act-open" title="Open this session on its own">${fmtDate(state.sessionsById[l.session_id].started_at)}</button></td>` : ""}
      <td class="lap-time">${fmtLap(l.lap_time)}</td>
      <td>${l.gap_to_best != null && l.gap_to_best > 0 ? "+" + l.gap_to_best.toFixed(3) : (l.is_best ? "best" : "")}</td>
      <td style="color:var(--muted)">${flagIcons(l.flags)}${edited ? `<span class="lap-flag" title="flags edited by you — ✎ to change, Reset edits to undo">✎</span>` : ""}${l.lap_time ? "" : " incomplete"}${l.excluded ? " excluded" : ""}</td>
      <td class="lap-actions">
        <button class="lap-act act-csv" title="Download this ${word}'s telemetry as CSV">⬇</button>
        <button class="lap-act act-flags" title="Edit this ${word}'s flags">✎</button>
        <button class="lap-act act-exclude" title="${l.excluded ? `Restore the ${word} into bests and counts` : `Exclude the ${word} from bests and counts`}">${l.excluded ? "↩" : "🗑"}</button>
        ${group ? `<button class="lap-act act-unmerge" title="Take this session back out of the group">⛓</button>` : ""}
      </td>`;
    $(".pick", tr).onclick = () => pickLap(l.id);
    $(".act-csv", tr).onclick = () => exportCsv(
      `/api/laps/${l.id}/export.csv`,
      `Export ${lapLabel(kind, lapNo(l))}`);
    $(".act-flags", tr).onclick = () => editLapFlags(l);
    $(".act-exclude", tr).onclick = () => toggleLapExcluded(l);
    if (group) {
      $(".act-open", tr).onclick = () => selectSession(l.session_id);
      $(".act-unmerge", tr).onclick = () => removeFromGroup(l.session_id);
    }
    tbody.appendChild(tr);
  }
}

/* Re-fetch every picked lap's channel data (after a manual edit, or because
   the raw-data toggle changed the channel list). */
async function refetchPickData() {
  for (const p of state.picks) {
    p.data = await apiFetch(
      `/api/laps/${p.lapId}/data?channels=${channelList()}&max_points=1500`,
      { what: "reload the lap data" });
    delete p.tuning; delete p.tuningSummary;  // tuning.js refetches on next render
  }
}

/* Re-fetch the session's laps + every picked lap's data after a manual edit,
   keeping the comparison tray (unlike selectSession's auto-pick reset). */
async function reloadSession() {
  const group = state.groupId !== null;
  const payload = await apiFetch(group
    ? `/api/groups/${state.groupId}/laps`
    : `/api/sessions/${state.sessionId}/laps`, { what: "refresh this view" });
  const sessions = group ? payload.sessions : [payload.session];
  state.laps = payload.laps;
  state.sessionsById = Object.fromEntries(sessions.map((x) => [x.id, x]));
  state.session = sessions[0];
  if (group) state.group = payload.group;
  // "Reset edits" exists only while there are edits, and this is the call
  // that can create or clear the last one, so the menu is rebuilt rather
  // than a mounted button being shown or hidden
  if ($("#header-menu")) {
    if (group) wireGroupMenu(payload.group, sessions);
    else wireSessionMenu(payload.session);
  }
  for (const p of state.picks) {
    // lap meta (flags / excluded / is_best) moved for picks of the shown view
    const fresh = state.sessionsById[p.session.id];
    if (fresh) {
      p.session = fresh;
      const lap = payload.laps.find((l) => l.id === p.lapId);
      if (lap) p.lap = lap;
    }
  }
  // channel data refreshed for all: a map right-click can dismiss a contact
  // on a pick from a session other than the displayed one
  await refetchPickData();
  renderPicks();
  loadSessions();  // lap counts / best on the session cards may have moved
}

const lapPatch = (lapId, body, what) => apiFetch(`/api/laps/${lapId}`, {
  what,
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/* checkbox editor over the recorder's dirty-lap markers; stored as a
   read-time override, so Reprocess keeps it and Reset edits undoes it */
async function editLapFlags(lap) {
  const kind = state.session && state.session.route_kind;
  const extra = document.createElement("div");
  extra.className = "flag-editor";
  const current = new Set((lap.flags || "").split(",").filter(Boolean));
  const boxes = {};
  for (const [flag, [icon, desc]] of Object.entries(FLAG_META)) {
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = current.has(flag);
    boxes[flag] = cb;
    label.append(cb, ` ${icon} ${flag}`);
    label.title = desc;
    extra.appendChild(label);
  }
  const detected = (lap.flags_auto || "").split(",").filter(Boolean)
    .map((f) => (FLAG_META[f] ? `${FLAG_META[f][0]} ${f}` : f)).join(", ") || "none";
  const hint = document.createElement("p");
  hint.className = "modal-hint";
  hint.textContent = `Detected by the recorder: ${detected}. Matching it removes your override.`;
  extra.appendChild(hint);
  const ok = await showModal({
    title: `${lapLabel(kind, lapNo(lap))} — flags`,
    message: `Detection is heuristic; correct this ${lapWord(kind)}'s markers here.`
      + " Reprocess keeps your choice.",
    extra, okText: "Save",
  });
  if (!ok) return;
  const flags = Object.keys(boxes).filter((f) => boxes[f].checked).join(",");
  await lapPatch(lap.id, { flags }, "save the flags");
  reloadSession();
}

/* excluded laps stay listed (grayed) but drop out of best/gap and the
   session card's lap count - reversible, so no confirm */
async function toggleLapExcluded(lap) {
  await lapPatch(lap.id, { excluded: !lap.excluded },
                 lap.excluded ? "restore it" : "exclude it");
  reloadSession();
}

async function resetEdits(session) {
  const sure = await uiConfirm("Reset edits",
    "Remove every manual edit on this session — dismissed contact markers, lap flag "
    + "overrides, and excluded laps — and show exactly what the recorder detected?",
    { okText: "Reset", danger: true });
  if (!sure) return;
  await apiFetch(`/api/sessions/${session.id}/edits`,
                 { what: "reset the edits", method: "DELETE" });
  reloadSession();
}

/* ---------------- comparison tray ---------------- */

/* every deliberate pick action turns the whole tray into user intent: from
   then on selectSession stops replacing it (see the auto-pick rule there) */
function promoteManual() {
  for (const p of state.picks) p.auto = false;
}

async function addPick(lap, session, { auto = false } = {}) {
  if (pickOf(lap.id)) return;
  if (state.picks.length >= MAX_PICKS) {
    uiAlert("Comparison full",
      `Up to ${MAX_PICKS} laps can be overlaid — remove one from the tray first.`);
    return;
  }
  const pick = { lapId: lap.id, lap, session, color: nextColor(), data: null, auto };
  state.picks.push(pick);
  if (!auto) promoteManual();
  renderPicks();  // the chip/row shows up right away, data follows
  try {
    const data = await apiFetch(
      `/api/laps/${lap.id}/data?channels=${channelList()}&max_points=1500`,
      { what: "load that lap's data" });
    // rapid clicks race their fetches: only a pick still in the tray may
    // land its data - a removed pick's late response must be dropped
    if (!state.picks.includes(pick)) return;
    pick.data = data;
  } catch {
    // apiFetch already said why; untag so the row doesn't claim a lap that
    // has no trace behind it
    if (state.picks.includes(pick)) removePick(pick);
    return;
  }
  renderPicks();
}

function removePick(pick) {
  const i = state.picks.indexOf(pick);
  if (i >= 0) state.picks.splice(i, 1);
  renderPicks();
}

/* make a pick the reference lap ("A"): Δ, slip, zoom and map extras re-base */
function promoteRef(pick) {
  const i = state.picks.indexOf(pick);
  if (i <= 0) return;
  state.picks.splice(i, 1);
  state.picks.unshift(pick);
  promoteManual();
  renderPicks();
}

function pickLap(lapId) {
  const existing = pickOf(lapId);
  if (existing) {
    promoteManual();  // dropping a lap is deliberate too
    removePick(existing);
    return;
  }
  const lap = state.laps.find((l) => l.id === lapId);
  // the lap's OWN session, not the displayed one: in a group view they differ
  // per row, and the wrong one gives a wrong PNG caption and a bogus
  // cross-route warning
  if (lap) addPick(lap, state.sessionsById[lap.session_id] || state.session);
}

/* overlaying laps from different routes is allowed (route_id null = each
   unidentified session counts as its own route) but the traces live in each
   route's own world coordinates, so nothing will line up. Warn with a modal
   the moment an overlay first crosses routes — once per episode, re-armed
   when the tray is back to a single route — on top of the tray badge. */
let warnedCrossRoute = false;
function crossRoute() {
  return new Set(state.picks.map((p) => p.session.route_id ?? `s${p.session.id}`)).size > 1;
}
function maybeWarnCrossRoute() {
  if (!crossRoute()) { warnedCrossRoute = false; return; }
  if (warnedCrossRoute) return;
  warnedCrossRoute = true;
  uiAlert("⚠ Comparing laps from different routes",
    "The picked laps were recorded on different routes. Positions are world "
    + "coordinates, so the map overlay and the distance-aligned charts will "
    + "not line up — Δ time and racing-line spread are only meaningful "
    + "between laps of the same route.");
}

/* single funnel for "the pick set changed": re-render rows, tray, map, charts.
   A reference change invalidates the zoom window and the hover index — both
   live on the reference lap's distance axis. */
let lastRefId = null;
function renderPicks() {
  const ref = state.picks[0] || null;
  if ((ref ? ref.lapId : null) !== lastRefId) {
    lastRefId = ref ? ref.lapId : null;
    state.zoomRange = null;
    mapCursor.idx = null;
    mapCursor.pin = null;  // the pin is an index into the old reference's arrays
    resetReplay();         // its clock is in the old reference's seconds
  }
  renderLapRows();
  renderTray();
  drawMap();
  drawCharts();
  renderTuning();
  renderRawSection();
  syncReplayControls();  // after the charts: an engaged replay moves their cursor
  maybeWarnCrossRoute();
}

function renderTray() {
  const el = $("#cmp-tray");
  if (!el) return;
  el.innerHTML = "";
  el.style.display = state.picks.length ? "" : "none";
  if (!state.picks.length) return;
  const label = document.createElement("span");
  label.className = "tray-label";
  label.textContent = "Comparing";
  el.appendChild(label);
  // a group's own members are "this view", so their chips keep the short run
  // label — labelling them by session would print the same route name on
  // every chip
  const crossSession = state.picks.some((p) => !state.sessionsById[p.session.id]);
  for (const p of state.picks) {
    const chip = document.createElement("span");
    chip.className = "tray-chip";
    chip.style.borderColor = p.color;
    const sw = document.createElement("span");
    sw.className = "swatch";
    sw.style.background = p.color;
    chip.appendChild(sw);
    const txt = document.createElement("span");
    txt.textContent = `${pickLetter(p)} · ${chipLabel(p, crossSession)} — ${fmtLap(p.lap.lap_time)}`;
    chip.appendChild(txt);
    if (p === state.picks[0]) {
      const tag = document.createElement("span");
      tag.className = "ref-tag";
      tag.title = "Reference lap: Δ time, slip, zoom and map extras are based on it";
      tag.textContent = "ref";
      chip.appendChild(tag);
    } else {
      const star = document.createElement("button");
      star.title = "Make this the reference lap";
      star.textContent = "★";
      star.onclick = () => promoteRef(p);
      chip.appendChild(star);
    }
    const x = document.createElement("button");
    x.title = "Remove from the comparison";
    x.textContent = "×";
    x.onclick = () => { promoteManual(); removePick(p); };
    chip.appendChild(x);
    el.appendChild(chip);
  }
  // overlaying different routes is allowed but rarely what you want
  if (crossRoute()) {
    const warn = document.createElement("span");
    warn.className = "tray-warn";
    warn.textContent = "⚠ laps from different routes — the overlay will not align";
    el.appendChild(warn);
  }
  const clear = document.createElement("button");
  clear.className = "tray-clear";
  clear.textContent = "Clear";
  clear.title = "Empty the comparison tray";
  clear.onclick = () => { state.picks.length = 0; renderPicks(); };
  el.appendChild(clear);
}

/* ---------------- merged run groups ---------------- */

/* Ungrouped sessions this one could be merged with: same route, same car,
   both known. That is the whole rule — the time clustering below only decides
   what gets *suggested*. */
function mergeCandidates(session) {
  if (!session.route_id || session.car_ordinal == null) return [];
  return state.allSessions.filter(
    (s) => s.group_id == null && s.route_id === session.route_id
      && s.car_ordinal === session.car_ordinal);
}

/* One sitting. Measured over a real database, every gap between consecutive
   attempts at the same route in the same car was under 19 minutes, and the
   next gap up was 22 hours — anywhere in that gulf gives identical clusters,
   so this is the value that reads sensibly to a human rather than a fitted
   one. */
const MERGE_GAP_S = 2 * 3600;

function timeClusters(rows) {
  const out = [];
  let cur = [];
  for (const s of [...rows].sort((a, b) => a.started_at - b.started_at)) {
    if (cur.length && s.started_at - cur[cur.length - 1].started_at > MERGE_GAP_S) {
      if (cur.length > 1) out.push(cur);
      cur = [];
    }
    cur.push(s);
  }
  if (cur.length > 1) out.push(cur);
  return out;
}

async function mergeRuns(session) {
  const candidates = mergeCandidates(session);
  if (candidates.length < 2) {
    await uiAlert("Nothing to merge",
      "Merging needs at least two ungrouped sessions on this route in this car.");
    return;
  }
  // preselect the sitting this session belongs to; everything else is listed
  // and one click away
  const sitting = timeClusters(candidates).find(
    (c) => c.some((s) => s.id === session.id)) || [session];
  const chosen = new Set(sitting.map((s) => s.id));

  const extra = document.createElement("div");
  extra.className = "merge-list";
  for (const s of [...candidates].sort((a, b) => b.started_at - a.started_at)) {
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = chosen.has(s.id);
    cb.onchange = () => (cb.checked ? chosen.add(s.id) : chosen.delete(s.id));
    const text = document.createElement("span");
    text.textContent =
      `${fmtDate(s.started_at)} — ${s.lap_count} ${lapWord(s.route_kind, s.lap_count)}, best ${fmtLap(s.best_lap)}`;
    label.append(cb, text);
    extra.appendChild(label);
  }
  // "runs" as in attempts at the route, matching the header button — NOT
  // lapWord(), which would title a circuit's dialog "Merge laps" and promise
  // something this does not do
  const name = await uiPrompt("Merge runs", {
    value: "",
    placeholder: session.route_name || displayName(session),
    message: "Merged sessions share one card and one table, scored against"
      + " each other. Nothing is rewritten — you can ungroup at any time.",
    extra,
    okText: "Merge",
  });
  if (name === null) return;
  if (chosen.size < 2) {
    await uiAlert("Nothing to merge", "Pick at least two sessions.");
    return;
  }
  const { group } = await apiFetch("/api/groups", {
    what: "merge those sessions",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name.trim(), session_ids: [...chosen] }),
  });
  await loadSessions();
  selectGroup(group.id);
}

async function renameGroup(group) {
  const name = await uiPrompt("Rename group", {
    value: group.name || "",
    placeholder: group.display_name,
    message: "Shown on the merged card. Leave empty to fall back to the route name.",
  });
  if (name === null) return;
  await apiFetch(`/api/groups/${group.id}`, {
    what: "rename the group",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name.trim() }),
  });
  await loadSessions();
  selectGroup(group.id);
}

async function ungroup(group) {
  const sure = await uiConfirm("Ungroup",
    "Split this group back into separate sessions? Nothing is deleted — the"
    + " sessions, their telemetry and every manual edit stay exactly as they are.",
    { okText: "Ungroup" });
  if (!sure) return;
  await apiFetch(`/api/groups/${group.id}`,
                 { what: "ungroup those sessions", method: "DELETE" });
  await loadSessions();
  destroyCharts();
  $("#detail").innerHTML =
    `<div class="empty-hint">Ungrouped — the sessions are back in the list.</div>`;
  state.groupId = null;
  state.sessionId = null;
  renderSessionList();
}

async function removeFromGroup(sessionId) {
  const gid = state.groupId;
  let out;
  try {
    out = await apiFetch(`/api/groups/${gid}/sessions/${sessionId}`,
                         { what: "take that session out", method: "DELETE" });
  } catch (err) {
    // the group moved on since this view was rendered; repaint it from the
    // server so the stale row goes away (a dead server has nothing to repaint)
    if (!err.offline) { await loadSessions(); selectGroup(gid); }
    return;
  }
  await loadSessions();
  if (out.pruned) { state.groupId = null; selectSession(sessionId); }
  else selectGroup(gid);
}

async function renameSession(session) {
  const name = await uiPrompt("Rename session", {
    value: session.name || "",
    placeholder: displayName(session),
    message: "Shown in the session list on the left. Leave empty to reset.",
  });
  if (name === null) return;  // cancelled; "" clears back to the fallback name
  await apiFetch(`/api/sessions/${session.id}`, {
    what: "rename the session",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name.trim() }),
  });
  selectSession(session.id);
}

/* Name the route and correct its shape in one dialog. The shape decides
   whether the whole page says "lap" or "run", and the recorder's guess can
   be wrong (a circuit you only ever drove one lap of reads as a sprint until
   you drive two), so an override belongs next to the name. showModal renders
   `extra` above its input, so the picker is built here and read from the
   closure — same pattern as the lap flags editor. */
async function renameRoute(session) {
  if (!session.route_id) {
    await uiAlert("No route identified yet",
      "Routes are fingerprinted from the first completed lap — finish a lap on this route first.");
    return;
  }
  const detected = session.route_kind_auto;
  let kind = session.route_kind || "";
  const extra = document.createElement("div");
  // which course this actually is, drawn from its fastest recorded lap —
  // the one thing a name-this-route dialog was missing
  const map = routeOutline(session.route_id, { lazy: false });
  map.classList.add("big");
  extra.appendChild(map);
  const label = document.createElement("div");
  label.className = "modal-hint";
  label.textContent = detected
    ? `Shape (detected: ${detected === "sprint" ? "sprint" : "circuit"})`
    : "Shape";
  const seg = document.createElement("span");
  seg.className = "seg route-kind";
  for (const [value, text] of [["circuit", "Circuit — laps"],
                               ["sprint", "Sprint — runs"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.classList.toggle("active", kind === value);
    b.onclick = () => {
      // clicking the active choice clears the override back to the guess
      kind = kind === value ? "" : value;
      for (const x of seg.children) x.classList.toggle("active", x === b && kind);
    };
    seg.appendChild(b);
  }
  extra.append(label, seg);

  const name = await uiPrompt("Name route / circuit", {
    value: session.route_name || "",
    message: "Applies to every session recorded on this route.",
    extra,
  });
  if (name === null) return;  // cancelled: neither the name nor the shape changes
  const body = { kind };  // "" clears the override back to the detected shape
  if (name.trim()) body.name = name.trim();
  await apiFetch(`/api/routes/${session.route_id}`, {
    what: "save the route",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await loadSessions();  // the shape renames every card on this route
  selectSession(session.id);
}

/* a route's surface doesn't change: offer to apply a manually chosen track
   type to every session recorded on the same (fingerprint-recognized) route */
async function maybeRetagRoute(session, type) {
  if (!type || !session.route_id) return;
  const all = await apiFetch("/api/sessions", { what: "check the other sessions" });
  const others = all.filter((x) => x.route_id === session.route_id && x.id !== session.id);
  if (!others.length) return;
  const [icon, label] = TRACK_META[type];
  const route = session.route_name || "this route";
  const ok = await uiConfirm(`Tag every session on ${route} as ${icon} ${label}?`,
    `${others.length} other session${others.length > 1 ? "s" : ""} recorded on the same route`
    + " will be retagged too (future sessions inherit it automatically).");
  if (!ok) return;
  await apiFetch(`/api/routes/${session.route_id}`, {
    what: "retag the route",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ track_type: type }),
  });
}

async function renameCar(session) {
  let extra = null;
  if (!session.car_known) {
    // unknown ordinal: naming it locally helps this install, reporting it
    // upstream puts the name in the community list for everyone
    extra = document.createElement("p");
    const a = document.createElement("a");
    a.href = unknownCarIssueUrl(session.car_ordinal);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "report it on GitHub";
    extra.append("This car isn't in the community list yet — also ", a,
      " so everyone gets the name.");
  }
  const name = await uiPrompt("Name car", {
    value: session.car_name || "",
    message: "Applies everywhere this car appears. Leave empty to reset to the built-in name.",
    extra,
  });
  if (name === null) return;  // cancelled; "" reverts to the bundled name
  await apiFetch(`/api/cars/${session.car_ordinal}`, {
    what: "name the car",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name.trim() }),
  });
  selectSession(session.id);
}

async function reprocessSession(session) {
  const sure = await uiConfirm("Reprocess session",
    "Re-run lap detection over this session's stored telemetry? The lap list "
    + "is rebuilt with the current detection logic (recovers laps from events "
    + "recorded before a fix, e.g. World Time Attack). Manual edits — dismissed "
    + "contacts, flag overrides, excluded laps — are kept.",
    { okText: "Reprocess" });
  if (!sure) return;
  // a whole session replayed server-side, with nothing on screen while it
  // runs (issue #74)
  setDetailBusy(true);
  let laps;
  try {
    ({ laps } = await apiFetch(`/api/sessions/${session.id}/reprocess`,
                               { what: "reprocess the session", method: "POST" }));
  } finally {
    setDetailBusy(false);
  }
  await uiAlert("Reprocess complete",
    `${laps} completed ${lapWord(session.route_kind, laps)} found.`);
  // the replay recreates lap rows under recycled rowids: a kept pick could
  // silently point at a different lap - drop this session's picks instead
  state.picks = state.picks.filter((p) => p.session.id !== session.id);
  selectSession(session.id);
  loadSessions();
}

async function deleteSession(session) {
  const sure = await uiConfirm("Delete session",
    `Delete "${displayName(session)}" and all of its telemetry? This cannot be undone.`,
    { okText: "Delete", danger: true });
  if (!sure) return;
  await apiFetch(`/api/sessions/${session.id}`,
                 { what: "delete the session", method: "DELETE" });
  state.picks = state.picks.filter((p) => p.session.id !== session.id);
  state.sessionId = null;
  destroyCharts();
  $("#detail").innerHTML = `<div class="empty-hint">Session deleted.</div>`;
  loadSessions();
}

/* ---------------- track map ---------------- */


/* 3D view state: yaw is user-draggable; the tilt is a fixed axonometric angle */
const map3d = { yaw: -0.9, drag: null };

/* map viewport on top of the fit-to-canvas projection, shared by 2D and 3D:
   wheel zooms about the cursor, dragging pans (2D always, 3D with Shift held —
   a plain 3D drag keeps rotating). zoom 1 = the classic full-fit frame. */
const mapView = { zoom: 1, panX: 0, panY: 0 };

/* every reset of the view (double-click, a new session, 2D/3D) also frees
   the follow camera (analysis-replay.js): the view is the user's again */
function resetMapView() {
  mapView.zoom = 1;
  mapView.panX = 0;
  mapView.panY = 0;
  if (follow.on) {
    follow.on = false;
    follow.ease = null;
    followSync();
  }
}

/* chart cursor -> map marker: drawMap caches its finished frame plus the
   world->canvas projection, so hovering a chart only blits the cache and
   paints a dot where lap A was at that track position. pin = a clicked-in
   position (same index space): the raw table and the map marker fall back to
   it whenever the cursor is off the charts; without one, the old behavior
   (values freeze at the last hovered spot) still applies. */
const mapCursor = { idx: null, pin: null, proj: null, snap: null, dpr: 1 };

function setMapCursor(idx) {
  if (replayOnChartCursor(idx)) return;  // an engaged replay owns the cursor
  if (idx === mapCursor.idx) return;
  mapCursor.idx = idx;
  drawMapMarker();
  updateRawTable(idx ?? mapCursor.pin);
}

/* chart click: pin the hovered spot (click it again to unpin) */
function togglePin(idx) {
  if (idx == null) return;
  mapCursor.pin = mapCursor.pin === idx ? null : idx;
  drawMapMarker();
  updateRawTable(mapCursor.idx ?? mapCursor.pin);
  for (const c of state.charts) c.redraw(); // pin line on every chart
}

/* The hover / pin dots, in draw order, for both renderers: { x, y, r, color,
   fill, ring, width } in CSS pixels. An index lives on the reference lap's
   arrays; every other lap is marked at the same track position (its own
   lower bound on dist), so the dots' spread IS the racing-line difference at
   that spot. filled = live hover, hollow ring = the pinned point (both when
   hovering the pinned spot). */
function mapMarkerDots({ hover = true } = {}) {
  const ref = refPick();
  if (!ref || !mapCursor.proj) return [];
  const dots = [];
  const markAt = (idx, filled) => {
    const ri = Math.min(idx, ref.data.channels.pos_x.length - 1);
    const dist = ref.data.dist[ri];
    const dot = (p, i, r) => {
      const c = p.data.channels;
      const j = Math.min(i, c.pos_x.length - 1);
      const [x, y] = mapCursor.proj(c.pos_x[j], c.pos_y ? c.pos_y[j] : 0, c.pos_z[j], false);
      dots.push({ x, y, r, color: p.color, fill: filled ? p.color : "#0b1520",
                  ring: filled ? "#fff" : p.color, width: filled ? 2 : 2.5 });
    };
    for (const p of state.picks)
      if (p.data && p !== ref) dot(p, lowerBound(p.data.dist, dist), 4.5);
    dot(ref, ri, 6);  // reference last, on top
  };
  if (mapCursor.pin != null) markAt(mapCursor.pin, false);
  if (hover && mapCursor.idx != null) markAt(mapCursor.idx, true);
  return dots;
}

function drawMapMarker() {
  if (pixiMap) return pixiMap.drawMarkers();
  const canvas = $("#trackmap");
  if (!canvas || !mapCursor.snap || !mapCursor.proj) return;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(mapCursor.snap, 0, 0);
  ctx.setTransform(mapCursor.dpr, 0, 0, mapCursor.dpr, 0, 0);
  for (const d of mapMarkerDots()) {
    ctx.save();
    ctx.shadowColor = d.color;
    ctx.shadowBlur = 10;
    ctx.fillStyle = d.fill;
    ctx.strokeStyle = d.ring;
    ctx.lineWidth = d.width;
    ctx.beginPath();
    ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

/* screen-space contact markers of the last drawMap, for right-click hit
   testing (dismiss flow); refilled on every draw. `hitPan` is the pan they
   were laid out at: the follow camera pans the Pixi map without a redraw
   (pixiMap.pan), so a hit test shifts the pointer back by what moved since. */
const hitMarkers = [];
const hitPan = { x: 0, y: 0 };
const HIT_RADIUS_PX = 12;

function nearestMarker(x, y) {
  x -= mapView.panX - hitPan.x;
  y -= mapView.panY - hitPan.y;
  let best = null, bestD = HIT_RADIUS_PX;
  for (const m of hitMarkers) {
    const d = Math.hypot(m.x - x, m.y - y);
    if (d <= bestD) { best = m; bestD = d; }
  }
  return best;
}

/* right-click a contact spark -> "not a contact": the marker stops counting
   and the lap's 💥 flag lifts once no real contact remains (see issue #26) */
function bindMapContext(canvas) {
  canvas.addEventListener("contextmenu", async (e) => {
    const hit = nearestMarker(e.offsetX, e.offsetY);
    if (!hit) return;  // not on a marker: leave the browser menu alone
    e.preventDefault();
    const ok = await uiConfirm("Not a contact?",
      "Dismiss this contact marker? It stops counting toward Contacts (and the lap's "
      + "💥 flag lifts once no real contact remains). Reset edits brings it back.",
      { okText: "Dismiss" });
    if (!ok) return;
    await apiFetch(`/api/laps/${hit.lapId}/dismiss_contact`, {
      what: "dismiss that marker",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ t: hit.t }),
    });
    reloadSession();
  });
}

function updateMapHint() {
  const el = $("#map-hint");
  if (!el) return;
  el.style.display = "";
  const three = state.mapMode === "3d";
  el.textContent = follow.on
    ? (three ? "following · ↔ drag to rotate · scroll to zoom · shift-drag frees the camera"
             : "following · scroll to zoom · drag frees the camera")
    : three
      ? "↔ drag to rotate · scroll to zoom · shift-drag to pan · double-click resets"
      : "scroll to zoom · drag to pan · double-click resets";
}

/* the drag/wheel handlers fire per pointer sample; one redraw per frame is
   all the display can show anyway (issue #71) */
const redrawMap = rafThrottle(() => drawMap());

function bindMapDrag(canvas) {
  canvas.addEventListener("pointerdown", (e) => {
    const rotate = state.mapMode === "3d" && !e.shiftKey;
    if (!rotate) setFollow(false);  // a pan drag takes the camera back
    if (!rotate && mapView.zoom <= 1) return; // nothing to pan at full fit
    map3d.drag = {
      rotate, x: e.clientX, y: e.clientY,
      yaw: map3d.yaw, panX: mapView.panX, panY: mapView.panY,
    };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    const d = map3d.drag;
    if (!d) return;
    if (d.rotate) {
      map3d.yaw = d.yaw + (e.clientX - d.x) * 0.008;
    } else {
      mapView.panX = d.panX + (e.clientX - d.x);
      mapView.panY = d.panY + (e.clientY - d.y);
    }
    redrawMap();
  });
  const stop = () => {
    // the Pixi map thins its lines while a rotate lasts: redraw at full detail
    const rotated = map3d.drag && map3d.drag.rotate;
    map3d.drag = null;
    if (rotated && pixiMap) redrawMap();
  };
  canvas.addEventListener("pointerup", stop);
  canvas.addEventListener("pointercancel", stop);
  // wheel: zoom about the cursor, so what you point at stays put
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const zoom = Math.min(12, Math.max(1, mapView.zoom * Math.exp(-e.deltaY * 0.002)));
    if (zoom === mapView.zoom) return;
    if (follow.on) {  // about the followed car, which drawMap re-centres
      mapView.zoom = zoom;
      if (follow.ease) follow.ease.z1 = null;  // the wheel overrides a lock-on zoom
      redrawMap();
      return;
    }
    const k = zoom / mapView.zoom;
    mapView.panX = e.offsetX - (e.offsetX - mapView.panX) * k;
    mapView.panY = e.offsetY - (e.offsetY - mapView.panY) * k;
    mapView.zoom = zoom;
    if (zoom === 1) { mapView.panX = 0; mapView.panY = 0; }
    redrawMap();
  }, { passive: false });
  canvas.addEventListener("dblclick", () => { resetMapView(); redrawMap(); });
}

/* the map's CSS size, from its column: a fixed 420 leaves a nearly-square map
   on a phone-width column, so below ~760 px it follows the width instead
   (issue #74) */
function mapCssSize(el) {
  const cssW = Math.max(1, el.parentElement.clientWidth - 4);
  return [cssW, Math.round(Math.min(420, Math.max(240, cssW * 0.55)))];
}

/* The world -> screen projection both renderers share (the canvas map and
   the Pixi map, analysis-map.js). Two stages, so a renderer can put the
   second one in a transform:
     raw(x, y, z, ground) -> pre-fit coordinates (2D: the map plane; 3D: the
       rotated, tilted, elevation-lifted plane — depends on map3d.yaw)
     fit + the user viewport -> CSS pixels: (raw * scale + off) * zoom + pan
   P = both stages; at(d, i, ground) = P for sample i of a lap's data. */
function mapProjection(loaded, cssW, cssH, three) {
  // world extent (elevation exaggeration is derived from it)
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity,
      minZ = Infinity, maxZ = -Infinity;
  for (const { data: d } of loaded) {
    const c = d.channels;
    for (let i = 0; i < c.pos_x.length; i++) {
      minX = Math.min(minX, c.pos_x[i]); maxX = Math.max(maxX, c.pos_x[i]);
      minZ = Math.min(minZ, c.pos_z[i]); maxZ = Math.max(maxZ, c.pos_z[i]);
      const y = c.pos_y ? c.pos_y[i] : 0;
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
  }
  const horiz = Math.max(maxX - minX, maxZ - minZ, 1);
  const yRange = maxY - minY;
  // robust elevation band: airborne spikes (cross-country jumps) must not
  // dictate the vertical scale, so exaggeration comes from the p5-p95 band
  // and anything above it is capped at 1.8x the band height
  let yLo = minY, yBand = yRange;
  if (three) {
    const ys = [];
    for (const { data: d } of loaded) if (d.channels.pos_y) ys.push(...d.channels.pos_y);
    if (ys.length) {
      ys.sort((a, b) => a - b);
      yLo = ys[Math.floor(0.05 * (ys.length - 1))];
      yBand = ys[Math.floor(0.95 * (ys.length - 1))] - yLo;
    }
    if (yBand <= 0.3 && yRange > 1) { yLo = minY; yBand = yRange; } // flat + jumps
  }
  // scale elevation so its display span reads at ~18% of the track extent
  const exag = yBand > 0.3 ? (0.18 * horiz) / yBand : 0;
  const yDisp = (y) => Math.min(Math.max(0, y - yLo), yBand * 1.8) * exag;

  const cosY = Math.cos(map3d.yaw), sinY = Math.sin(map3d.yaw);
  const raw = three
    ? (x, y, z, ground) => {
        // rotate the 2D map plane (x, -z) so the 3D view keeps the same
        // handedness as 2D - rotating (x, z) would mirror the track
        const u = x, v = -z;
        const xr = u * cosY - v * sinY, zr = u * sinY + v * cosY;
        return [xr, zr * 0.52 - (ground ? 0 : yDisp(y)) * 0.9];
      }
    : (x, y, z) => [x, -z];

  // fit-to-canvas over every point that may be drawn (ground + elevated in 3D)
  let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
  for (const { data: d } of loaded) {
    const c = d.channels;
    for (let i = 0; i < c.pos_x.length; i++) {
      const y = c.pos_y ? c.pos_y[i] : 0;
      for (const g of three ? [true, false] : [false]) {
        const [sx, sy] = raw(c.pos_x[i], y, c.pos_z[i], g);
        pMinX = Math.min(pMinX, sx); pMaxX = Math.max(pMaxX, sx);
        pMinY = Math.min(pMinY, sy); pMaxY = Math.max(pMaxY, sy);
      }
    }
  }
  const pad = 24;
  const scale = Math.min((cssW - 2 * pad) / Math.max(1e-6, pMaxX - pMinX),
                         (cssH - 2 * pad) / Math.max(1e-6, pMaxY - pMinY));
  const offX = (cssW - (pMaxX - pMinX) * scale) / 2 - pMinX * scale;
  const offY = (cssH - (pMaxY - pMinY) * scale) / 2 - pMinY * scale;
  const P = (x, y, z, ground) => {
    const [sx, sy] = raw(x, y, z, ground);
    // the user viewport (wheel zoom + pan) sits on top of the full fit
    return [(sx * scale + offX) * mapView.zoom + mapView.panX,
            (sy * scale + offY) * mapView.zoom + mapView.panY];
  };
  const at = (d, i, ground) => {
    const c = d.channels;
    return P(c.pos_x[i], c.pos_y ? c.pos_y[i] : 0, c.pos_z[i], ground);
  };
  return { raw, P, at, scale, offX, offY, yRange };
}

/* chart drag-zoom window -> the matching index range on the reference trace
   (dist is the charts' shared x-array, ascending by construction) */
function zoomIndexRange(A) {
  if (!state.zoomRange || !A.dist || !A.dist.length) return null;
  const [lo, hi] = state.zoomRange;
  let i0 = 0, i1 = A.dist.length - 1;
  while (i0 < i1 && A.dist[i0] < lo) i0++;
  while (i1 > i0 && A.dist[i1] > hi) i1--;
  return i0 < i1 ? [i0, i1] : null;
}

/* The start/finish line (issue #107): a chequered bar across the track at
   lap A's first sample, plus a second one at its last sample when the run
   ends somewhere else (point-to-point — sprint, dirt, touge, cross-country).
   A circuit and a WTA lap end where they started, so they get one bar.
   Same test as the route fingerprint's start radius (store.py's
   ROUTE_START_RADIUS_M).

   Each bar is built in world space — perpendicular to the drive heading
   ~10 m in (or ~10 m before the end), at the car's elevation — then
   projected, so it lies across the road at any 3D yaw and foreshortens with
   the tilt. Its length is a screen size turned back into meters, growing a
   little with the zoom (clamped), so it reads at zoom 1 and is no wall at
   zoom 12. A bar is { outline: quad, cells: [quad…] } — paint the outline
   dark, then the light cells over it; a quad is [x0,y0, … x3,y3]. A lap that
   barely moves has no heading and no bars: the start dot stands in. */
const START_COLOR = "#34d399";
const CHEQUER_DARK = "#0b1520";
const CHEQUER_LIGHT = "#f8fafc";
const ROUTE_START_RADIUS_M = 120;
const FINISH_HEADING_M = 10;   // how far in the bar's heading is sampled
const FINISH_CELLS = 6;        // squares across the bar, in two rows
const finishBarPx = () => Math.min(40, 24 * Math.pow(mapView.zoom, 0.3));

function mapStartFinish(A, proj) {
  const c = A.channels, n = c.pos_x.length;
  const y = (i) => (c.pos_y ? c.pos_y[i] : 0);
  // the unit heading from sample i0 towards the first sample >= 10 m away
  const heading = (i0, step) => {
    for (let j = i0 + step; j >= 0 && j < n; j += step) {
      const dx = c.pos_x[j] - c.pos_x[i0], dz = c.pos_z[j] - c.pos_z[i0];
      const len = Math.hypot(dx, dz);
      if (len >= FINISH_HEADING_M) return step > 0 ? [dx / len, dz / len] : [-dx / len, -dz / len];
    }
    return null;
  };
  const metersPerPx = 1 / (proj.scale * mapView.zoom);
  const bar = (i, dir) => {
    if (!dir) return null;
    const [fx, fz] = dir, ux = -fz, uz = fx;  // across the road
    const cell = (finishBarPx() * metersPerPx) / FINISH_CELLS;
    const half = (cell * FINISH_CELLS) / 2;
    const x0 = c.pos_x[i], z0 = c.pos_z[i], y0 = y(i);
    // the world point `a` cells across and `b` rows along from the bar's corner
    const pt = (a, b) => proj.P(x0 + ux * (a * cell - half) + fx * (b - 1) * cell, y0,
                                z0 + uz * (a * cell - half) + fz * (b - 1) * cell, false);
    const quad = (a0, b0, a1, b1) => [...pt(a0, b0), ...pt(a1, b0), ...pt(a1, b1), ...pt(a0, b1)];
    const cells = [];
    for (let row = 0; row < 2; row++) {
      for (let k = row % 2; k < FINISH_CELLS; k += 2) cells.push(quad(k, row, k + 1, row + 1));
    }
    return { outline: quad(0, 0, FINISH_CELLS, 2), cells };
  };
  const [sx, sy] = proj.at(A, 0, false);
  const pointToPoint = n > 1 && Math.hypot(c.pos_x[n - 1] - c.pos_x[0],
                                           c.pos_z[n - 1] - c.pos_z[0]) > ROUTE_START_RADIUS_M;
  return {
    sx, sy,
    start: bar(0, heading(0, 1)),
    finish: pointToPoint ? bar(n - 1, heading(n - 1, -1)) : null,
    arrow: mapStartArrow(A, proj.at).arrow,
  };
}

/* the drive direction at the start: a stem and arrowhead pointing along the
   first stretch of the lap (sampled in screen space, so it follows the 3D
   projection too). `arrow` is null when the lap barely moves. */
function mapStartArrow(A, at) {
  const [sx, sy] = at(A, 0, false);
  const nPts = A.channels.pos_x.length;
  let j = 1;
  while (j < nPts - 1) {
    const [px, py] = at(A, j, false);
    if (Math.hypot(px - sx, py - sy) >= 14) break;
    j++;
  }
  const [hx, hy] = at(A, j, false);
  if (Math.hypot(hx - sx, hy - sy) <= 2) return { sx, sy, arrow: null };
  const ang = Math.atan2(hy - sy, hx - sx);
  const ax = sx + Math.cos(ang) * 24, ay = sy + Math.sin(ang) * 24;
  return {
    sx, sy, arrow: {
      stem: [sx + Math.cos(ang) * 9, sy + Math.sin(ang) * 9, ax, ay],
      head: [ax + Math.cos(ang) * 9, ay + Math.sin(ang) * 9,
             ax + Math.cos(ang + 2.4) * 6.5, ay + Math.sin(ang + 2.4) * 6.5,
             ax + Math.cos(ang - 2.4) * 6.5, ay + Math.sin(ang - 2.4) * 6.5],
    },
  };
}

/* jump flights (takeoff -> touchdown, detected server-side) and collision
   points (contact spikes), in screen space and draw order, for both
   renderers - drawn over the ribbon so they read against any coloring. The
   reference lap's are full-strength, every other pick's dimmer (they'd drown
   the overlay in sparks otherwise); every hit also lands in hitMarkers, so
   right-click dismissal works on any picked lap. Landing spikes are part of
   the jump glyph (hard = glow + impact ring), not their own spark - not
   contact. Empty with the contact layer switched off in Settings. */
function mapGlyphs(loaded, ref, P) {
  const jumps = [], hits = [];
  if (!getSettings().contactLayer) return { jumps, hits };
  const addJumps = (d, color) => {
    for (const j of d.jumps || []) {
      const [x0, y0] = P(j.x0, j.y0 ?? 0, j.z0, false);
      const [x1, y1] = P(j.x1, j.y1 ?? 0, j.z1, false);
      jumps.push({ x0, y0, x1, y1, color, hard: j.hard });
    }
  };
  const addHits = (d, fill, r) => {
    for (const h of d.collisions || []) {
      if (h.landing) continue;   // drawn as its jump's touchdown, not a spark
      if (h.dismissed) continue; // user said "not a contact"
      const [x, y] = P(h.x, h.y ?? 0, h.z, false);
      hitMarkers.push({ x, y, lapId: d.lap.id, t: h.t });
      hits.push({ x, y, fill, r });
    }
  };
  for (const p of loaded) if (p !== ref) addJumps(p.data, "#7f6f4b");
  if (ref) addJumps(ref.data, "#f59e0b");
  for (const p of loaded) if (p !== ref) addHits(p.data, "#7f5b5b", 6);
  if (ref) addHits(ref.data, "#ef4444", 7);
  return { jumps, hits };
}

/* a lone lap keeps the telemetry gradient (speed / slip): one value per
   sample, its hue (common.js's ramps) and saturation, and the legend that
   explains it */
function mapGradient(A) {
  if (state.colorMode === "speed") {
    const vals = A.channels.speed_kmh;
    const lo = Math.min(...vals), hi = Math.max(...vals);
    $("#legend-scale").innerHTML =
      `<span class="swatch" style="background:hsl(220,80%,55%)"></span> ${speedFromKmh(lo).toFixed(0)} ` +
      `→ <span class="swatch" style="background:hsl(0,80%,55%)"></span> ${speedFromKmh(hi).toFixed(0)} ${speedUnit()}`;
    return { vals, hue: (v) => speedHue(v, lo, hi), sat: 0.8 };
  }
  $("#legend-scale").innerHTML =
    `<span class="swatch" style="background:hsl(120,75%,55%)"></span> grip ` +
    `→ <span class="swatch" style="background:hsl(0,75%,55%)"></span> sliding`;
  return {
    vals: A.channels.slip_front.map((f, i) => Math.max(f, A.channels.slip_rear[i])),
    hue: slipHue, sat: 0.75,
  };
}

/* the side stats: one cell per picked lap plus the reference lap's facts */
function renderMapSide(A, yRange) {
  // driven length from integrated speed - FH6's DistanceTraveled is a
  // track-position parameter on real circuits, not meters
  let drivenM = 0;
  for (let i = 1; i < A.t.length; i++)
    drivenM += (A.channels.speed_kmh[i] + A.channels.speed_kmh[i - 1]) / 7.2 * (A.t[i] - A.t[i - 1]);

  const side = $("#map-side");
  // landings (jump touchdowns) and user-dismissed spikes don't count
  const contacts = (A.collisions || []).filter((h) => !h.landing && !h.dismissed).length;
  const jumps = A.jumps || [];
  const hard = jumps.filter((j) => j.hard).length;
  // one cell per picked lap (letter + color match tray, map and charts);
  // letters and numbers only - session names stay in the tray, which
  // renders them via textContent (user-named sessions must not hit innerHTML)
  const lapCells = state.picks.map((p) => `
      <div><div class="label"><span class="swatch" style="background:${p.color}"></span> ${pickLetter(p)} · ${lapLabel(p.session.route_kind, lapNo(p.lap))}</div>
      <div class="value">${fmtLap(p.lap.lap_time)}</div></div>`).join("");
  side.innerHTML = `<div class="lap-grid" style="text-align:left">
      ${lapCells}
      <div><div class="label">Samples</div><div class="value">${A.n_frames}</div></div>
      <div><div class="label">Driven</div><div class="value">${distFromM(drivenM).toFixed(2)} ${distUnit()}</div></div>
      <div><div class="label">Elevation range</div><div class="value">${yRange > 0.3 ? yRange.toFixed(0) + " m" : "flat"}</div></div>
      <div><div class="label">Contacts</div><div class="value">${contacts ? `<span style="color:#ef4444">${contacts}</span>` : "0"}</div></div>
      ${jumps.length ? `<div><div class="label">Jumps</div><div class="value">${jumps.length}${hard ? `<span style="color:#f59e0b;font-size:0.9rem" title="${hard} hard landing${hard > 1 ? "s" : ""} — not contact"> (${hard} 🛬)</span>` : ""}</div></div>` : ""}
    </div>`;
}

/* Everything the map says outside its pixels (aria-label, cursor, colour
   select, legend, side stats) is set here for both renderers; the pixels are
   the Pixi map (analysis-map.js) or, with ?canvas or no renderer, drawCanvasMap. */
function drawMap() {
  const canvas = $("#trackmap");
  if (!canvas) return;
  const [cssW, cssH] = mapCssSize(canvas);
  const loaded = state.picks.filter((p) => p.data);
  // the drawing is the only place this is said (issue #70)
  canvas.setAttribute("aria-label", loaded.length
    ? `Track map of ${loaded.length} tagged `
      + `${lapWord(state.session && state.session.route_kind, loaded.length)}`
      + `, ${state.mapMode === "3d" ? "3D" : "2D"} view`
    : "Track map — no laps tagged yet");
  const ref = refPick();
  const multi = state.picks.length >= 2;  // overlay mode: solid distinct colors
  const three = state.mapMode === "3d";
  canvas.style.cursor = three || mapView.zoom > 1 ? "grab" : "default";
  // the speed/slip gradient only exists for a lone lap; in an overlay the
  // colors identify laps (issue #30), so the select disappears entirely — a
  // merely-disabled control still looked clickable and confused people
  const colorWrap = $("#color-wrap");
  if (colorWrap) colorWrap.style.display = multi ? "none" : "";
  if (!ref) { // the side stats and color legend describe the reference lap -
    $("#map-side").innerHTML = "";      // don't let them show a lap that was untagged
    $("#legend-scale").innerHTML = "";
  }
  const proj = loaded.length ? mapProjection(loaded, cssW, cssH, three) : null;
  let grad = null;
  if (ref) {
    if (multi) $("#legend-scale").innerHTML = "";
    else grad = mapGradient(ref.data);
    renderMapSide(ref.data, proj.yRange);
  }
  const scene = { cssW, cssH, loaded, ref, multi, three, proj, grad };
  if (pixiMap && proj) followAim(proj.P, cssW, cssH);  // before anything is laid out
  hitPan.x = mapView.panX;
  hitPan.y = mapView.panY;
  if (pixiMap) {
    // the hover dots project through this; hitMarkers refill in draw()
    mapCursor.proj = proj ? proj.P : null;
    hitMarkers.length = 0;
    pixiMap.draw(scene);
  } else {
    drawCanvasMap(canvas, scene);
  }
}

function drawCanvasMap(canvas, { cssW, cssH, loaded, ref, three, proj, grad }) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
  // only on a real size change: a drag redraws at pointer rate, and each
  // reassignment reallocates the backing store — ~8 MB at 1200 px x dpr 2
  // (issue #71). The transform survives now, so reset it by hand.
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h;
    canvas.style.width = cssW + "px";
    canvas.style.height = cssH + "px";
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  mapCursor.proj = null; // stale until this draw completes
  hitMarkers.length = 0; // refilled by drawHits below
  if (!loaded.length) return;
  const { P, at } = proj;

  const polyline = (d, ground, stroke, width) => {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.beginPath();
    for (let i = 0; i < d.channels.pos_x.length; i++) {
      const [X, Y] = at(d, i, ground);
      i === 0 ? ctx.moveTo(X, Y) : ctx.lineTo(X, Y);
    }
    ctx.stroke();
  };

  if (three) {
    // ground shadow + elevation posts first, so the ribbon reads as floating;
    // the reference gets the full treatment, the rest a faint ground line
    for (const p of loaded) if (p !== ref)
      polyline(p.data, true, "rgba(91,102,117,0.22)", 1.2);
    if (ref) {
      polyline(ref.data, true, "rgba(0,0,0,0.5)", 3);
      ctx.strokeStyle = "rgba(123,135,148,0.18)";
      ctx.lineWidth = 1;
      for (let i = 0; i < ref.data.channels.pos_x.length; i += 14) {
        const [gx, gy] = at(ref.data, i, true), [ax, ay] = at(ref.data, i, false);
        ctx.beginPath(); ctx.moveTo(gx, gy); ctx.lineTo(ax, ay); ctx.stroke();
      }
    }
  }

  // non-reference traces: each in its tray color, under the reference
  for (const p of loaded) if (p !== ref) polyline(p.data, false, p.color, 2);

  if (ref) {
    const A = ref.data;
    const zi = zoomIndexRange(A);
    if (zi) {  // halo under the zoomed stretch so it pops against any colors
      ctx.save();
      ctx.strokeStyle = hexRgba(PICK_COLORS[0], 0.30);
      ctx.lineWidth = 11;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let i = zi[0]; i <= zi[1]; i++) {
        const [X, Y] = at(A, i, false);
        i === zi[0] ? ctx.moveTo(X, Y) : ctx.lineTo(X, Y);
      }
      ctx.stroke();
      ctx.restore();
    }
    if (grad) {
      const { vals, hue, sat } = grad;
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      let prev = at(A, 0, false);
      for (let i = 1; i < A.channels.pos_x.length; i++) {
        const cur = at(A, i, false);
        // everything outside the zoom window fades so the span reads instantly
        ctx.globalAlpha = zi && (i <= zi[0] || i > zi[1]) ? 0.22 : 1;
        ctx.strokeStyle = `hsl(${hue(vals[i])}, ${sat * 100}%, 55%)`;
        ctx.beginPath();
        ctx.moveTo(prev[0], prev[1]);
        ctx.lineTo(cur[0], cur[1]);
        ctx.stroke();
        prev = cur;
      }
      ctx.globalAlpha = 1;
    } else {
      // overlay: the reference wears its solid tray color, on top and wider
      polyline(A, false, ref.color, 3);
    }
    if (zi) {  // span endpoints: filled = where the window starts, hollow = ends
      const zc = PICK_COLORS[0];
      for (const [idx, fill, ring] of [[zi[0], zc, "#fff"], [zi[1], "#0b1520", zc]]) {
        const [X, Y] = at(A, idx, false);
        ctx.save();
        ctx.shadowColor = zc;
        ctx.shadowBlur = 8;
        ctx.fillStyle = fill;
        ctx.strokeStyle = ring;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(X, Y, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
    const { sx, sy, start, finish, arrow } = mapStartFinish(A, proj);
    const quad = (q) => {
      ctx.beginPath();
      ctx.moveTo(q[0], q[1]);
      for (let k = 2; k < 8; k += 2) ctx.lineTo(q[k], q[k + 1]);
      ctx.closePath();
    };
    for (const bar of [start, finish]) {
      if (!bar) continue;
      ctx.fillStyle = CHEQUER_DARK;
      ctx.strokeStyle = CHEQUER_DARK;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      quad(bar.outline);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = CHEQUER_LIGHT;
      for (const q of bar.cells) { quad(q); ctx.fill(); }
    }
    if (!start) {  // no heading to lay a bar across: the start dot stands in
      ctx.fillStyle = START_COLOR;
      ctx.beginPath();
      ctx.arc(sx, sy, 6, 0, Math.PI * 2);
      ctx.fill();
    }
    if (arrow) {
      const { stem, head } = arrow;
      ctx.strokeStyle = START_COLOR;
      ctx.fillStyle = START_COLOR;
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(stem[0], stem[1]);
      ctx.lineTo(stem[2], stem[3]);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(head[0], head[1]);
      ctx.lineTo(head[2], head[3]);
      ctx.lineTo(head[4], head[5]);
      ctx.closePath();
      ctx.fill();
    }
  }

  const { jumps, hits } = mapGlyphs(loaded, ref, P);
  for (const j of jumps) drawJump(ctx, j.x0, j.y0, j.x1, j.y1, { color: j.color, hard: j.hard });
  for (const { x, y, fill, r } of hits) {
    ctx.save();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.fillStyle = fill;
    ctx.shadowColor = fill;
    ctx.shadowBlur = 8;
    // 4-point spark
    ctx.beginPath();
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4;
      const rr = k % 2 ? r * 0.4 : r;
      const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr;
      k === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // cache the finished frame + projection for the chart-cursor marker
  mapCursor.proj = P;
  mapCursor.dpr = dpr;
  if (!mapCursor.snap) mapCursor.snap = document.createElement("canvas");
  const snap = mapCursor.snap;
  // same reason as the visible canvas above: resize only when it really
  // changed, and clear by hand because assigning width no longer does it
  if (snap.width !== canvas.width || snap.height !== canvas.height) {
    snap.width = canvas.width;
    snap.height = canvas.height;
  }
  const sctx = snap.getContext("2d");
  sctx.clearRect(0, 0, snap.width, snap.height);
  sctx.drawImage(canvas, 0, 0);
  if (mapCursor.idx != null || mapCursor.pin != null) drawMapMarker();
}

/* ---------------- export (issue #29) ---------------- */

/* mirror of the backend's _safe_filename, so a PNG and its lap's CSV sort
   together in a download folder */
function safeFilename(name) {
  return name.replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^[ .]+|[ .]+$/g, "") || "export";
}

/* A hidden <a download>, not `window.location`. On success both save the file
   from Content-Disposition; on an error response `window.location` navigated
   the browser to a JSON error page, throwing away the comparison tray, the
   zoom window and the pin (issue #74). */
function downloadUrl(url) {
  const a = document.createElement("a");
  a.href = url;
  a.download = "";   // the filename still comes from Content-Disposition
  a.click();
}

/* How many columns an export carries (issue #90). Both answers are
   legitimate: 19 columns open in a spreadsheet and are what a lap report
   needs, 107 are what you want when you came for tire temps and mean to
   parse the file yourself. The app already holds all of it — the raw panels
   were just the only way to read it, one frame at a time.

   Neither variant is right often enough to be the silent default, and a
   Settings switch would put the choice somewhere nobody looking for their
   tire temps would think to look. So the download asks, at the moment of
   asking, with the cost (file size) stated next to the option that carries
   it. */
const EXPORT_CURATED_COLS = 19;   // = _EXPORT_HEADER in app/api/routes.py
// the all-fields variant is the curated ones plus every packet value, so it
// counts itself off RAW_FIELDS rather than hardcoding a number that would go
// stale the first time the packet gains a field
const EXPORT_RAW_COLS = EXPORT_CURATED_COLS
  + RAW_FIELDS.reduce((total, [, count]) => total + count, 0);

const EXPORT_VARIANTS = [
  ["curated", "Curated channels",
   `${EXPORT_CURATED_COLS} columns — speed, inputs, G, slip, boost, position. `
   + "Opens in a spreadsheet as-is, and is what Import CSV reads."],
  ["raw", "Every packet field",
   `${EXPORT_RAW_COLS} columns — the curated ones plus every field FH6 sends, `
   + "raw and unconverted: tire temps, per-wheel slip and suspension, fuel, "
   + "torque. About 5× the file size."],
];

/* remembered for the page's lifetime, not stored: exporting eight laps in a
   row should not be eight identical decisions, but this is a per-download
   choice, not a preference — Settings stays out of it */
let lastExportVariant = "curated";

/* Ask which variant, then download it. Cancelling downloads nothing. */
async function exportCsv(url, title) {
  const extra = document.createElement("div");
  extra.className = "export-choice";
  extra.setAttribute("role", "radiogroup");
  extra.setAttribute("aria-label", "Columns to export");
  const radios = [];
  for (const [value, label, hint] of EXPORT_VARIANTS) {
    const row = document.createElement("label");
    const rb = document.createElement("input");
    rb.type = "radio";
    rb.name = "export-columns";
    rb.value = value;
    rb.checked = value === lastExportVariant;
    radios.push(rb);
    const text = document.createElement("span");
    text.className = "export-choice-text";
    const name = document.createElement("span");
    name.className = "export-choice-name";
    name.textContent = label;
    const sub = document.createElement("span");
    sub.className = "export-choice-hint";
    sub.textContent = hint;
    text.append(name, sub);
    row.append(rb, text);
    extra.appendChild(row);
  }
  const ok = await showModal({
    title,
    message: "Full-rate telemetry, every recorded frame. Which columns?",
    extra, okText: "Download",
    focus: radios.find((r) => r.checked) || radios[0],
  });
  if (!ok) return;
  const picked = radios.find((r) => r.checked);
  lastExportVariant = picked ? picked.value : "curated";
  // the two variants also land under different filenames, so a curated
  // export is never quietly overwritten by an all-fields one
  downloadUrl(lastExportVariant === "raw" ? `${url}?raw=1` : url);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* the map canvas is already the shareable artifact - snapshot the clean
   frame (no hover dot, dismissed contacts already absent: the canvas map's
   cached mapCursor.snap, or the Pixi map's extract of everything but its
   marker layer) and composite a caption bar under it. The canvas itself is
   transparent over the page background, so the PNG needs its own fill. */
function exportMapPng() {
  const ref = refPick();
  if (!ref) {
    uiAlert("Nothing to export", "Tag a lap to draw its racing line first.");
    return;
  }
  const s = ref.session;      // the caption belongs to the reference lap's
  const lapMeta = ref.lap;    // own session, not the one being browsed
  const css = getComputedStyle(document.documentElement);
  const color = (name, fallback) => (css.getPropertyValue(name) || fallback).trim();
  // the map without its hover / pin dots, at the device pixel size
  let snap, dpr;
  if (pixiMap) {
    ({ snap, dpr } = pixiMap.snapshot(color("--bg", "#06080c")));
  } else {
    if (!mapCursor.snap) drawMap();
    snap = mapCursor.snap;
    dpr = mapCursor.dpr || 1;
  }
  const pad = 12, lineH = 21, capH = pad + 2 * lineH + pad / 2;
  const out = document.createElement("canvas");
  out.width = snap.width;
  out.height = snap.height + Math.round(capH * dpr);
  const ctx = out.getContext("2d");
  ctx.fillStyle = color("--bg", "#06080c");
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(snap, 0, 0);

  ctx.scale(dpr, dpr);
  ctx.textBaseline = "top";
  const yCap = snap.height / dpr + pad;
  const pi = s.car_pi ? ` ${s.car_class_letter} ${s.car_pi}` : "";
  ctx.fillStyle = color("--text", "#e8eef6");
  ctx.font = "600 15px 'Segoe UI', system-ui, sans-serif";
  ctx.fillText(`${displayName(s)} — ${s.car_name}${pi}`, pad, yCap);
  const tags = [TRACK_META[s.track_type]?.[1], CONDITION_META[s.conditions]?.[1]]
    .filter(Boolean).join(" · ");
  // every picked lap, in tray order; laps from other sessions carry their
  // session's name so a cross-session overlay stays readable
  const lapsTxt = state.picks.map((p) => {
    const t = `${lapLabel(p.session.route_kind, lapNo(p.lap))} — ${fmtLap(p.lap.lap_time)}`;
    return p.session.id !== s.id ? `${shortName(p.session)} ${t}` : t;
  }).join("  ·  ");
  ctx.fillStyle = color("--muted", "#8494a7");
  ctx.font = "13px 'Segoe UI', system-ui, sans-serif";
  ctx.fillText(lapsTxt + (tags ? `  ·  ${tags}` : ""), pad, yCap + lineH);

  const time = lapMeta.lap_time ? `_${fmtLap(lapMeta.lap_time).replace(":", "-")}` : "";
  const name = `lapscope_${safeFilename(displayName(s))}_lap${lapNo(lapMeta)}${time}`
    + (state.picks.length > 1 ? `_overlay${state.picks.length}` : "") + ".png";
  out.toBlob((blob) => { if (blob) downloadBlob(blob, name); }, "image/png");
}

/* ---------------- comparison charts ---------------- */

function interp(xs, ys, xq) {
  const out = new Array(xq.length);
  let i = 0;
  for (let k = 0; k < xq.length; k++) {
    const x = xq[k];
    while (i < xs.length - 2 && xs[i + 1] < x) i++;
    if (x <= xs[0]) out[k] = ys[0];
    else if (x >= xs[xs.length - 1]) out[k] = ys[ys.length - 1];
    else {
      const span = xs[i + 1] - xs[i];  // 0 on plateaued dist (parked frames):
      out[k] = span > 0                // 0/0 would put a NaN gap in the chart
        ? ys[i] + (ys[i + 1] - ys[i]) * ((x - xs[i]) / span)
        : ys[i];
    }
  }
  return out;
}

const AXIS = { stroke: "#7b8794", grid: { stroke: "#242e3b" }, ticks: { stroke: "#242e3b" } };

/* drag-zoom on any chart -> the same x-window on every chart, and the zoomed
   stretch of track highlighted on the map (double-click resets both). uPlot
   fires setScale for our own propagation too, hence the re-entry guard. */
let zoomSyncing = false;
function syncZoom(u) {
  const ref = refPick();
  if (zoomSyncing || !ref) return;
  const x = ref.data.dist;
  const { min, max } = u.scales.x;
  if (min == null || max == null || !x.length) return;
  zoomSyncing = true;
  for (const c of state.charts) if (c !== u) c.setScale("x", { min, max });
  zoomSyncing = false;
  const range = min <= x[0] && max >= x[x.length - 1] ? null : [min, max];
  if (JSON.stringify(range) !== JSON.stringify(state.zoomRange)) {
    state.zoomRange = range;
    drawMap();
    syncReplayControls();  // the zoom span is the playable window
  }
}

/* dashed vertical marker on every chart at the pinned track position */
function drawPinLine(u) {
  const ref = refPick();
  if (mapCursor.pin == null || !ref || !ref.data.dist.length) return;
  const x = ref.data.dist[Math.min(mapCursor.pin, ref.data.dist.length - 1)];
  const cx = u.valToPos(x, "x", true);
  if (cx < u.bbox.left || cx > u.bbox.left + u.bbox.width) return; // zoomed out of view
  const ctx = u.ctx;
  ctx.save();
  ctx.strokeStyle = "rgba(255,255,255,0.55)";
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx, u.bbox.top);
  ctx.lineTo(cx, u.bbox.top + u.bbox.height);
  ctx.stroke();
  ctx.restore();
}

function makeChart(el, title, xVals, seriesDefs, height = 150, extraHooks = {}) {
  const opts = {
    title, width: el.clientWidth, height,
    cursor: { sync: { key: "fc" } },
    // hovering any chart marks the matching spot on the track map (the
    // charts all share lap A's x-array, so the cursor idx maps 1:1)
    hooks: {
      setCursor: [(u) => setMapCursor(u.cursor.idx ?? null)],
      setScale: [(u, key) => { if (key === "x") syncZoom(u); }],
      draw: [drawPinLine],
      ready: [(u) => {
        // click pins the hovered spot; a drag is uPlot's zoom, not a click,
        // and the second click of a double is skipped (dblclick = reset both)
        let downX = null;
        u.over.addEventListener("mousedown", (e) => { downX = e.clientX; });
        u.over.addEventListener("pointermove", replayChartHover);
        u.over.addEventListener("click", (e) => {
          if (e.detail > 1) return;
          if (downX != null && Math.abs(e.clientX - downX) > 3) return;
          togglePin(u.cursor.idx ?? null);
        });
        u.over.addEventListener("dblclick", () => {
          if (mapCursor.pin == null) return;
          mapCursor.pin = null;
          drawMapMarker();
          for (const c of state.charts) c.redraw();
        });
      }],
    },
    scales: { x: { time: false } },
    // x is DistanceTraveled progress: on real FH6 circuits it is a per-route
    // track-position parameter, not literal meters - ideal for aligning laps,
    // wrong to label as a length
    axes: [
      { ...AXIS, label: "track position" },
      { ...AXIS },
    ],
    series: [
      { label: "dist" },
      ...seriesDefs.map((s) => ({ width: 1.6, ...s })),
    ],
  };
  // a caller's hooks run after the shared ones (pin line, map cursor, zoom)
  for (const [name, fns] of Object.entries(extraHooks))
    opts.hooks[name] = [...(opts.hooks[name] || []), ...fns];
  const data = [xVals, ...seriesDefs.map((s) => s._vals)];
  state.charts.push(new uPlot(opts, data, el));
}

/* Above every early return that follows, and called by anything that tears
   the detail pane down: an instance whose root was removed with innerHTML
   stays registered in uPlot's "fc" cursor-sync group and keeps its own
   listeners, so a delete used to leave four live charts pointing at detached
   DOM until the next successful draw (issue #74). */
function destroyCharts() {
  for (const c of state.charts) c.destroy();
  state.charts = [];
}

function drawCharts() {
  destroyCharts();
  const holder = $("#charts");
  if (!holder) return;
  holder.innerHTML = "";

  const ref = refPick();
  if (!ref) {
    holder.innerHTML =
      `<div class="empty-hint">Tag laps in the table above (or ＋ on a session card) to compare.</div>`;
    $("#cmp-label").textContent = "";
    return;
  }
  const A = ref.data;
  // every non-reference pick, interpolated onto the reference's
  // track-position axis once (the charts all share that x-array)
  const others = state.picks.slice(1).filter((p) => p.data);
  const multi = others.length > 0;
  const cache = new Map();
  for (const p of others) {
    const c = {};
    for (const name of ["speed_kmh", "throttle", "brake", "steer", "lap_time"])
      c[name] = interp(p.data.dist, p.data.channels[name], A.dist);
    cache.set(p, c);
  }
  $("#cmp-label").textContent = multi ? "— Δ and slip vs A (reference)" : "";

  const x = A.dist;
  const onA = (name) => A.channels[name];

  const div = () => {
    const el = document.createElement("div");
    holder.appendChild(el);
    return el;
  };

  if (multi) {
    const tA = onA("lap_time");
    makeChart(div(), "Δ time vs A — above 0 = behind A", x, others.map((p) => ({
      label: `Δ ${pickLetter(p)}`, stroke: p.color,
      fill: others.length === 1 ? `${p.color}14` : undefined,
      _vals: cache.get(p).lap_time.map((tP, i) => tP - tA[i]),
    })), 170);
  }

  const toSpeed = (arr) => arr.map(speedFromKmh);
  makeChart(div(), `Speed (${speedUnit()})`, x, [
    { label: "A", stroke: ref.color, _vals: toSpeed(onA("speed_kmh")) },
    ...others.map((p) => ({
      label: pickLetter(p), stroke: p.color, width: 1.2, _vals: toSpeed(cache.get(p).speed_kmh),
    })),
  ]);

  // with several laps the channel colors (green/red) would collide with the
  // lap colors, so the overlay encodes the channel in the line style instead
  makeChart(div(),
    multi ? "Throttle (solid) / Brake (dashed) (%)" : "Throttle / Brake (%)", x,
    multi
      ? [ref, ...others].flatMap((p) => {
          const thr = p === ref ? onA("throttle") : cache.get(p).throttle;
          const brk = p === ref ? onA("brake") : cache.get(p).brake;
          return [
            { label: `thr ${pickLetter(p)}`, stroke: p.color, width: 1.2, _vals: thr },
            { label: `brk ${pickLetter(p)}`, stroke: p.color, dash: [5, 5], width: 1.1, _vals: brk },
          ];
        })
      : [
          { label: "thr A", stroke: "#34d399", _vals: onA("throttle") },
          { label: "brk A", stroke: "#f87171", _vals: onA("brake") },
        ]);

  makeChart(div(), "Steering (%)", x, [
    { label: "A", stroke: multi ? ref.color : "#93a3b8", _vals: onA("steer") },
    ...others.map((p) => ({
      label: pickLetter(p), stroke: p.color, width: 1.2, _vals: cache.get(p).steer,
    })),
  ], 120);

  makeChart(div(),
    `Tire combined slip (front / rear${multi ? ", A only" : ""}) — 1.0 = grip limit`, x, [
    { label: "front", stroke: "#fbbf24", _vals: onA("slip_front") },
    { label: "rear", stroke: "#f87171", _vals: onA("slip_rear") },
  ], 140);

  // a rebuild (unit change, Tuning toggle, a pick added) keeps the drag-zoom
  // window the map and the replay are still showing. One chart is enough:
  // its setScale hook (syncZoom) carries the window to every other one.
  const z = state.zoomRange;
  if (z && state.charts.length) state.charts[0].setScale("x", { min: z[0], max: z[1] });
}

/* ---------------- raw data at cursor (Settings → Raw data) ---------------- */

/* One table row per raw_* channel (RAW_FIELDS in common.js mirrors the
   packet), one value column per picked lap in tray order/colors. The table is
   rebuilt when the pick set changes; cells fill on chart hover. */
const rawView = { rows: [], cols: [], lastIdx: null };

const rawLoaded = (p) => p.data && p.data.channels.raw_speed;

function renderRawSection() {
  const sec = $("#raw-section");
  if (!sec) return;
  rawView.rows = [];
  rawView.cols = getSettings().rawAnalysis ? state.picks.filter(rawLoaded) : [];
  rawView.lastIdx = null;
  sec.style.display = rawView.cols.length ? "" : "none";
  const holder = $("#raw-table");
  $("#raw-pos").textContent = "";
  holder.innerHTML = "";
  if (!rawView.cols.length) return;

  const table = document.createElement("table");
  const head = table.insertRow();
  head.appendChild(document.createElement("th"));
  for (const p of rawView.cols) {
    const th = document.createElement("th");
    th.textContent = `${pickLetter(p)} · ${lapLabel(p.session.route_kind, lapNo(p.lap))}`;
    th.style.color = p.color;
    head.appendChild(th);
  }
  for (const [name, count, unit, dec] of RAW_FIELDS) {
    const rows = count === 1 ? [[`raw_${name}`, name]]
      : RAW_WHEELS.map((w) => [`raw_${name}_${w}`, `${name} ${w.toUpperCase()}`]);
    for (const [ch, label] of rows) {
      const tr = table.insertRow();
      const lab = tr.insertCell();
      lab.textContent = label;
      if (unit) {
        const u = document.createElement("em");
        u.textContent = unit;
        lab.appendChild(u);
      }
      const cells = rawView.cols.map(() => {
        const td = tr.insertCell();
        td.textContent = "—";
        return td;
      });
      rawView.rows.push({ ch, dec, cells });
    }
  }
  holder.appendChild(table);
  const idx = mapCursor.idx ?? mapCursor.pin;
  if (idx != null) updateRawTable(idx);
}

/* Fill every cell with the values at the hovered track position. The cursor
   index lives on the reference lap's arrays; other laps are read at their own
   nearest sample of that dist (same rule as drawMapMarker's dots). idx null =
   the cursor left the charts: keep the last values on screen. */
function updateRawTable(idx) {
  if (idx == null || idx === rawView.lastIdx || !rawView.rows.length) return;
  const ref = refPick();
  if (!ref || !rawLoaded(ref)) return;
  rawView.lastIdx = idx;
  const ri = Math.min(idx, ref.data.dist.length - 1);
  const dist = ref.data.dist[ri];
  const pinned = mapCursor.idx == null && idx === mapCursor.pin;
  $("#raw-pos").textContent = `— @ track position ${Math.round(dist)}${pinned ? " · pinned" : ""}`;
  const at = rawView.cols.map((p) =>
    p === ref ? ri : Math.min(lowerBound(p.data.dist, dist), p.data.dist.length - 1));
  for (const row of rawView.rows) {
    for (let c = 0; c < rawView.cols.length; c++) {
      const arr = rawView.cols[c].data.channels[row.ch];
      row.cells[c].textContent = arr ? fmtRaw(arr[at[c]], row.dec) : "—";
    }
  }
}

/* The toggle can arrive when the picks were fetched without raw channels —
   refetch once, then build the table. */
async function syncRawSection() {
  if (getSettings().rawAnalysis && state.picks.some((p) => p.data && !rawLoaded(p))) {
    await refetchPickData();
    renderTuning();  // the refetch dropped p.tuning (and any tuning fetch in flight)
  }
  renderRawSection();
}

/* Import CSV: the file's raw text is the request body (text/csv - no
   multipart, matching the backend's no-new-dependency route); the rebuilt
   session is selected as soon as the server is done */
function bindImport() {
  const input = $("#import-file");
  $("#btn-import").onclick = () => input.click();
  input.onchange = async () => {
    const file = input.files[0];
    input.value = ""; // so the same file can be re-imported
    if (!file) return;
    // reading a full-rate CSV and posting it takes real seconds: say so, and
    // take the button out of the running so a second click can't start a
    // duplicate import (issue #74)
    const btn = $("#btn-import");
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Importing…";
    try {
      const out = await apiFetch(
        `/api/import/csv?name=${encodeURIComponent(file.name.replace(/\.csv$/i, ""))}`, {
          what: "import that file",
          method: "POST",
          headers: { "Content-Type": "text/csv" },
          body: await file.text(),
        });
      await loadSessions();
      selectSession(out.session_id);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  };
}

/* Dragging a window edge fires `resize` far faster than the ~13 ms a redraw
   costs, and drawCharts() destroys and reconstructs every uPlot instance
   and re-interpolates every non-reference pick. Coalesce to one frame, and
   resize the charts in place instead of rebuilding them (issue #71). */
window.addEventListener("resize", rafThrottle(() => {
  drawMap();
  for (const c of state.charts)
    c.setSize({ width: c.root.parentElement.clientWidth, height: c.height });
  resizeTuning();
}));
// live-apply unit / layer / accent changes from the settings panel
onSettingsChange(() => {
  const pal = accentPickPalette();
  if (pal.join() !== PICK_COLORS.join()) { // accent switch: recolor picks in place
    for (const p of state.picks) {
      const i = PICK_COLORS.indexOf(p.color);
      if (i >= 0) p.color = pal[i];
    }
    PICK_COLORS = pal;
    renderLapRows();
    renderTray();
  }
  drawMap(); drawCharts(); renderTuning(); syncRawSection();
});
bindImport();
bindBrowse();
// resolves once the map's renderer is settled: Pixi, or the canvas fallback
// (tools/capture_media.py waits on it before shooting the map)
const pixiMapBoot = bootPixiMap();
loadSessions();
setVisibleInterval(loadSessions, 15000); // pick up newly finished sessions
