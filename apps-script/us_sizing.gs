// ------------------------------------------------------------
//  US sizing tab <-> "US Calc" sheet.
//  Add this as a new file ("US sizing.gs") in the Trading plan Apps Script project,
//  and add ONE line to doPost in "IBKR sync.gs", right after the 'fc' line:
//
//    if (body.action === 'usSizingGet' || body.action === 'usSizingPush') { return ibkrJson_(usSizing_(body)); }
//
//  Then Deploy > Manage deployments > pencil > Version: New version > Deploy.
//  Only touches US Calc columns A (new rows only) and C:G (plain values). Formulas in H onward are never written.
// ------------------------------------------------------------
var US_SIZING = { SHEET: 'US Calc', FIRST_ROW: 2, VERSION: '2026-12-01-ussizing' };

function usSizing_(body) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(US_SIZING.SHEET);
  if (!sh) throw new Error('Sheet "' + US_SIZING.SHEET + '" not found');
  var last = Math.max(sh.getLastRow(), US_SIZING.FIRST_ROW);
  var n = last - US_SIZING.FIRST_ROW + 1;
  var vals = sh.getRange(US_SIZING.FIRST_ROW, 1, n, 7).getValues();        // A:G
  var forms = sh.getRange(US_SIZING.FIRST_ROW, 3, n, 5).getFormulas();     // C:G formulas

  if (body.action === 'usSizingGet') {
    var rows = [];
    for (var i = 0; i < n; i++) {
      var tk = String(vals[i][1] || '').trim().toUpperCase();
      if (!tk) continue;
      rows.push({ row: US_SIZING.FIRST_ROW + i, setup: String(vals[i][0] || ''), ticker: tk,
                  C: vals[i][2], D: vals[i][3], E: vals[i][4], F: vals[i][5], G: vals[i][6] });
    }
    return { ok: true, version: US_SIZING.VERSION, rows: rows };
  }

  // usSizingPush
  var dry = body.dryRun !== false;
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var used = {};          // rows already claimed in this push
    var changes = [];
    (body.rows || []).forEach(function (r) {
      var sym = String(r.ticker || '').trim().toUpperCase();
      var nums = [r.C, r.D, r.E, r.F, r.G].map(Number);
      if (!sym || nums.some(function (v) { return !isFinite(v) || v <= 0; })) { changes.push({ ticker: sym, error: 'Bad numbers' }); return; }
      var idx = -1, isNew = false, i;
      for (i = 0; i < n; i++) { if (String(vals[i][1] || '').trim().toUpperCase() === sym && !used[i]) { idx = i; break; } }
      if (idx < 0) {          // first empty row with no formulas in C:G
        for (i = 0; i < n; i++) {
          if (used[i] || String(vals[i][1] || '').trim() !== '') continue;
          if (forms[i].some(function (f) { return f !== ''; })) continue;
          idx = i; isNew = true; break;
        }
      }
      if (idx < 0) { changes.push({ ticker: sym, error: 'No free row in US Calc (rows with formulas in C:G are skipped)' }); return; }
      used[idx] = true;
      var row = US_SIZING.FIRST_ROW + idx;
      var old = { C: vals[idx][2], D: vals[idx][3], E: vals[idx][4], F: vals[idx][5], G: vals[idx][6] };
      var nw = { C: round2_(nums[0]), D: round2_(nums[1]), E: round2_(nums[2]), F: round2_(nums[3]), G: round2_(nums[4]) };
      changes.push({ ticker: sym, row: row, isNew: isNew, old: old, new: nw });
      if (!dry) {
        if (isNew) {
          sh.getRange(row, 2).setValue(sym);
          if (r.setup === 'Pullback' || r.setup === 'Duration') sh.getRange(row, 1).setValue(r.setup);
        }
        sh.getRange(row, 3, 1, 5).setValues([[nw.C, nw.D, nw.E, nw.F, nw.G]]);
      }
    });
    return { ok: true, version: US_SIZING.VERSION, dryRun: dry, changes: changes };
  } finally {
    lock.releaseLock();
  }
}

function round2_(v) { return Math.round(v * 100) / 100; }
