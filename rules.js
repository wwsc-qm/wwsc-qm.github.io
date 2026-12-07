/*
 * WWSC lorry scan rules, version 2.
 *
 * This same file is used twice: by the scanner app (rules.js) and by the
 * Apps Script server (Rules.gs). Keep the two copies identical, so the phone's
 * instant answer and the server's final answer never drift apart.
 *
 * One principle decides every case: refuse only when the physical action would
 * be wrong; otherwise record it and flag it. A skipped step never stops a
 * lorry, but it shows up in the trip report.
 *
 * Results:
 *   OK      recorded, nothing to note
 *   Flag    recorded, with a note for the report
 *   Repeat  already done; saved for the record, changes nothing
 *   Refused not done; saved for the record. Some refusals can be overridden
 *           ("Load anyway"), which records the scan as a Flag.
 */

var RULE_MESSAGES = {
  UNKNOWN_CODE: 'Not in the tag register. Check the code, or create the tag first.',
  TAG_RETIRED: 'This tag is retired. Ask an Admin.',
  TAG_WAS_LOST: 'Recorded. This tag was marked Lost: tell an Admin it has turned up.',
  TRIP_CLOSED: 'This trip is closed. Choose an open trip.',
  STOP_NOT_ON_ROUTE: 'This stop is not on the trip route.',
  BAD_ACTION: 'Choose Load or Unload.',
  ALREADY_LOADED: 'Already loaded on this lorry.',
  ALREADY_UNLOADED: 'Already unloaded here.',
  NOT_FOR_ROUTE: 'This lorry does not go to {site} after this stop.',
  NOT_FOR_ROUTE_ANYWAY: 'Loaded anyway, although this lorry does not go to {site}.',
  MOVED_FROM_TRIP: 'Was still on {trip}. Now on this lorry.',
  WRONG_SITE: 'This is a {site} tag. It stays on the lorry.',
  WRONG_SITE_ANYWAY: 'Unloaded anyway, although this is a {site} tag.',
  OTHER_LORRY: 'Loaded on {trip}, not this lorry. Recorded as unloaded here.',
  NOT_LOADED: 'No load scan for this tag. Recorded as unloaded anyway.',
  NOT_CHECKED_IN: 'Not checked in at the QM counter. Send it to QM first.',
  WRONG_STOREROOM: 'Checked in at {store}, not here.',
  GOES_BACK_TO: 'Goes back to {store}. It stays on the lorry.',
  GOES_BACK_TO_ANYWAY: 'Unloaded anyway, although it goes back to {store}.'
};

function ruleMsg(code, vars) {
  return String(RULE_MESSAGES[code] || code || '').replace(/\{(\w+)\}/g, function (m, k) {
    return vars && vars[k] != null ? vars[k] : '';
  });
}

/** The site prefix of a tag code: "NMD-0021" gives "NMD". */
function codeSite(code) {
  var m = String(code || '').match(/^([A-Z]+)-\d+$/);
  return m ? m[1] : '';
}

/** Cleans what a camera or a keyboard produced: "nmd-21 " gives "NMD-0021". */
function normaliseCode(raw) {
  var s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  var m = s.match(/^([A-Z]+)-?(\d+)$/);
  if (m && m[2].length <= 4) return m[1] + '-' + ('0000' + m[2]).slice(-4);
  return s;
}

/**
 * Updates where a tag is after one scan. Only OK and Flag scans move a tag.
 * state[code] = { onTrip, loadStop, loadAt, loadBy, unloadTrip, unloadStop, unloadAt, unloadBy }
 */
function applyScan(states, s) {
  if (s.result !== 'OK' && s.result !== 'Flag') return;
  var cur = states[s.code] || {};
  var next = {};
  for (var k in cur) next[k] = cur[k];
  if (s.action === 'Load') {
    next.onTrip = s.trip; next.loadStop = s.stop; next.loadAt = s.at; next.loadBy = s.by;
  } else if (s.action === 'Unload') {
    next.onTrip = ''; next.unloadTrip = s.trip; next.unloadStop = s.stop; next.unloadAt = s.at; next.unloadBy = s.by;
  } else return;
  states[s.code] = next;
}

/**
 * Works out where every tag is from the scan history.
 * scans: [{ id, trip, code, action ('Load' | 'Unload' | 'Undo'), stop, result, by, at (ms), ref }]
 * An Undo row cancels the scan named in its ref.
 */
function tagStates(scans) {
  var undone = {};
  scans.forEach(function (s) { if (s.action === 'Undo' && s.ref) undone[s.ref] = true; });
  var live = scans.filter(function (s) {
    return (s.action === 'Load' || s.action === 'Unload') && (s.result === 'OK' || s.result === 'Flag') && !undone[s.id];
  });
  live = live.map(function (s, i) { return { s: s, i: i }; })
    .sort(function (a, b) { return (a.s.at - b.s.at) || (a.i - b.i); })
    .map(function (x) { return x.s; });
  var states = {};
  live.forEach(function (s) { applyScan(states, s); });
  return states;
}

/**
 * Decides one scan.
 * c = { code, action, stop, override,
 *       tag:   { status } or null (from the tag register),
 *       trip:  { id, name, direction ('Out' | 'Home'), route: [location ids], status ('Open' | 'Closed') },
 *       trips: { id: trip }, locations: { id: { name, kind ('Storeroom' | 'Camp site') } },
 *       state: the tag's current state from tagStates,
 *       line:  the tag's packing list line for this camp { from, to, returnTo } (optional),
 *       requireCheckIn: true when the packing list is in use, so a tag with no line is refused }
 * Returns { result, code, message, overridable }.
 */
function decideScan(c) {
  function R(result, code, vars, overridable, messageCode) {
    return { result: result, code: code || '', message: code ? ruleMsg(messageCode || code, vars) : '', overridable: !!overridable };
  }
  if (!c.tag) return R('Refused', 'UNKNOWN_CODE');
  if (c.tag.status === 'Retired') return R('Refused', 'TAG_RETIRED');
  if (c.action !== 'Load' && c.action !== 'Unload') return R('Refused', 'BAD_ACTION');
  if (!c.trip || c.trip.status !== 'Open') return R('Refused', 'TRIP_CLOSED');
  var idx = c.trip.route.indexOf(c.stop);
  if (idx < 0) return R('Refused', 'STOP_NOT_ON_ROUTE');

  var locs = c.locations || {};
  var st = c.state || {};
  var site = codeSite(c.code);
  var siteLoc = locs[site];
  var siteName = siteLoc ? siteLoc.name : site;
  var isCamp = function (id) { return !!(locs[id] && locs[id].kind === 'Camp site'); };
  var tripName = function (id) { return (c.trips && c.trips[id] && c.trips[id].name) || id; };
  var lost = c.tag.status === 'Lost';
  var line = c.line || null;
  if (c.requireCheckIn && !line) return R('Refused', 'NOT_CHECKED_IN');
  var isStore = function (id) { return !!(locs[id] && locs[id].kind === 'Storeroom'); };
  var storeName = function (id) { return (locs[id] && locs[id].name) || id; };
  var done = function (code, vars) {
    if (code) return R('Flag', code, vars);
    return lost ? R('Flag', 'TAG_WAS_LOST') : R('OK');
  };

  if (c.action === 'Load') {
    if (st.onTrip === c.trip.id) return R('Repeat', 'ALREADY_LOADED');
    // On the way out, a camp-site tag must be going to a stop later on this route.
    if (c.trip.direction === 'Out' && isCamp(site) && c.trip.route.slice(idx + 1).indexOf(site) < 0) {
      return c.override ? R('Flag', 'NOT_FOR_ROUTE', { site: siteName }, false, 'NOT_FOR_ROUTE_ANYWAY') : R('Refused', 'NOT_FOR_ROUTE', { site: siteName }, true);
    }
    if (st.onTrip) return done('MOVED_FROM_TRIP', { trip: tripName(st.onTrip) });
    // On the way out, a box should leave from the storeroom where it was checked in.
    if (line && line.from && c.trip.direction === 'Out' && isStore(c.stop) && c.stop !== line.from) {
      return done('WRONG_STOREROOM', { store: storeName(line.from) });
    }
    return done();
  }

  // Unload
  if (!st.onTrip && st.unloadTrip === c.trip.id && st.unloadStop === c.stop) return R('Repeat', 'ALREADY_UNLOADED');
  // On the way home, a box comes off only at the storeroom it goes back to.
  if (line && line.returnTo && c.trip.direction === 'Home' && isStore(c.stop) && c.stop !== line.returnTo) {
    var store = { store: storeName(line.returnTo) };
    return c.override ? R('Flag', 'GOES_BACK_TO', store, false, 'GOES_BACK_TO_ANYWAY') : R('Refused', 'GOES_BACK_TO', store, true);
  }
  // On the way out, a camp-site tag comes off only at its own camp site.
  if (c.trip.direction === 'Out' && isCamp(c.stop) && isCamp(site) && site !== c.stop) {
    return c.override ? R('Flag', 'WRONG_SITE', { site: siteName }, false, 'WRONG_SITE_ANYWAY') : R('Refused', 'WRONG_SITE', { site: siteName }, true);
  }
  if (st.onTrip === c.trip.id) return done();
  if (st.onTrip) return done('OTHER_LORRY', { trip: tripName(st.onTrip) });
  return done('NOT_LOADED');
}
