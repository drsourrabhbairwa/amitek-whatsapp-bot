/**
 * Lead owners: which employee a lead number belongs to.
 *
 * Each employee sends bulk WhatsApp from BlueTick to their own list of numbers. Give the bot each list once:
 *   EMPLOYEE Rajat 98xxxxxxxx          (Rajat's own WhatsApp: where his alerts go)
 *   ASSIGN Rajat 98xxxxxxxx, 97xxxxxxxx, ...   (the numbers Rajat messages)
 * Type these in the app's Chat screen, or send them on WhatsApp from the main salesperson's number.
 * When one of Rajat's numbers writes in, the alerts and reminders for that lead go to Rajat (marked "Rajat's lead").
 * A number that is already in another employee's list stays with the first employee and is reported as a
 * duplicate (DUPLICATES lists them).
 *
 * Code.gs calls into this file from handleInbound_, salesCommand_, teamPhones_, recipientsFor_, label_ and setup().
 */

var OWNER_SHEETS = { employees: 'Employees', owners: 'Lead Owners' };
var EMPLOYEE_COLS = ['Name', 'WhatsApp', 'Added'];
var OWNER_COLS = ['Phone', 'Employee', 'Also In', 'Added', 'Added By'];

var OWNER_HELP = [
  '*Who handles which lead*',
  'EMPLOYEE Rajat 98xxxxxxxx - add an employee and the WhatsApp number their alerts go to',
  'ASSIGN Rajat 98xxxxxxxx, 97xxxxxxxx, ... - the numbers Rajat sends bulk WhatsApp to (paste as many as you like)',
  'EMPLOYEES - everyone, with how many numbers each has',
  'WHO 98xxxxxxxx - whose lead a number is',
  'DUPLICATES - numbers that are in more than one employee\'s list',
  'REMOVE 98xxxxxxxx, ... - take numbers off their employee (to move one: REMOVE it, then ASSIGN it again)'
].join('\n');

/** Called by setup(): makes the Employees and Lead Owners tabs. */
function ownersSetup() {
  growSheet_(OWNER_SHEETS.employees, EMPLOYEE_COLS);
  growSheet_(OWNER_SHEETS.owners, OWNER_COLS);
}

// ===================================================================== data
var employeesCache_ = null, ownerMapCache_ = null;

/** {lowercase name: {name, phone, row}} from the Employees tab. */
function employees_() {
  if (employeesCache_) return employeesCache_;
  var out = {};
  rowsAsObjects_(growSheet_(OWNER_SHEETS.employees, EMPLOYEE_COLS), EMPLOYEE_COLS).forEach(function (r) {
    var name = String(r['Name'] || '').trim();
    if (name) out[name.toLowerCase()] = { name: name, phone: normPhone_(r['WhatsApp']), row: r._row };
  });
  return employeesCache_ = out;
}

function hasName_(list, name) {
  return String(list || '').split(/\s*,\s*/).some(function (x) { return x && x.toLowerCase() === String(name).toLowerCase(); });
}

/** {phone: {employee, also, row}} from the Lead Owners tab. The first row of a number decides who owns it. */
function ownerMap_() {
  if (ownerMapCache_) return ownerMapCache_;
  var out = {};
  rowsAsObjects_(growSheet_(OWNER_SHEETS.owners, OWNER_COLS), OWNER_COLS).forEach(function (r) {
    var p = normPhone_(r['Phone']), emp = String(r['Employee'] || '').trim();
    if (!p || !emp) return;
    var o = out[p];
    if (!o) out[p] = { employee: emp, also: String(r['Also In'] || '').trim(), row: r._row };
    else if (emp.toLowerCase() !== o.employee.toLowerCase() && !hasName_(o.also, emp)) o.also = o.also ? o.also + ', ' + emp : emp;
  });
  return ownerMapCache_ = out;
}

/** The employee whose list has this number: {name, phone, also}, or null. */
function ownerOf_(phone) {
  var o = ownerMap_()[normPhone_(phone)];
  if (!o) return null;
  var e = employees_()[o.employee.toLowerCase()] || {};
  return { name: e.name || o.employee, phone: e.phone || '', also: o.also };
}

/** Employees' WhatsApp numbers: they count as team (their messages are commands, never leads). */
function ownerPhones_() {
  var e = employees_();
  return Object.keys(e).map(function (k) { return e[k].phone; }).filter(function (p) { return MOBILE_RE.test(p); });
}

/** A number written with its own country code from outside India ("+234 801 234 5678", "00254..."): digits, or '' if not one. */
function intlPhone_(s) {
  var t = String(s || '').trim();
  if (!/^(\+|00)/.test(t)) return '';
  var d = t.replace(/\D/g, '');
  if (t.charAt(0) !== '+') d = d.slice(2);
  if (d.indexOf('91') === 0) return '';  // India is handled by MOBILE_RE, so a bad +91 number stays rejected
  return d.length >= 9 && d.length <= 15 ? d : '';
}

/** Mobile numbers in pasted text: commas, new lines or spaces between them; "+91 98123 45678" is one number.
 *  Indian mobiles (91 + 10 digits) and numbers with another country code (Africa, etc.) are accepted. */
function phonesIn_(text) {
  var phones = [], bad = [];
  String(text || '').split(/[,;\n|\/]+/).forEach(function (piece) {
    piece = piece.trim();
    if (!piece) return;
    var whole = normPhone_(piece);
    if (MOBILE_RE.test(whole)) { phones.push(whole); return; }
    var intl = intlPhone_(piece);
    if (intl) { phones.push(intl); return; }
    piece.split(/\s+/).forEach(function (w) {
      if (!/\d/.test(w)) return;
      var p = normPhone_(w);
      if (MOBILE_RE.test(p)) phones.push(p);
      else if (intlPhone_(w)) phones.push(intlPhone_(w));
      else bad.push(w);
    });
  });
  return { phones: phones, bad: bad };
}

// ===================================================================== commands (app Chat and WhatsApp)
/** Answer to an owner command, or '' when the text is not one. Called first by salesCommand_. */
function ownerCommand_(text, from) {
  var t = String(text || '').trim(), first = t.split(/\s+/)[0] || '';
  var word = first.toUpperCase().replace(/[:.]+$/, '');
  if (['ASSIGN', 'EMPLOYEE', 'EMPLOYEES', 'WHO', 'DUPLICATES', 'REMOVE'].indexOf(word) < 0) return '';
  var rest = t.slice(first.length).trim();
  if (word !== 'WHO' && from && !canPlan_(from)) return 'Only the main salesperson can change who handles which leads.';
  employeesCache_ = null; ownerMapCache_ = null;  // someone may have edited the tabs by hand
  var at = rest.search(/[+\d]/);
  var name = (at < 0 ? rest : rest.slice(0, at)).replace(/[\s:,\-]+$/, '').trim();
  if (word === 'ASSIGN') {
    if (!name || at < 0) return 'Write it like: ASSIGN Rajat 98xxxxxxxx, 97xxxxxxxx\n\n' + OWNER_HELP;
    return assignNumbers_(name, rest.slice(at), from || 'app');
  }
  if (word === 'EMPLOYEE' || word === 'EMPLOYEES') {
    if (!rest) return employeesReport_();
    var phone = at < 0 ? '' : normPhone_(rest.slice(at));
    if (!name || !MOBILE_RE.test(phone)) return 'Write it like: EMPLOYEE Rajat 98xxxxxxxx\n\n' + OWNER_HELP;
    return saveEmployee_(name, phone);
  }
  if (word === 'WHO') return whoReport_(rest);
  if (word === 'DUPLICATES') return duplicatesReport_();
  return removeNumbers_(rest);
}

function saveEmployee_(name, phone) {
  var sh = growSheet_(OWNER_SHEETS.employees, EMPLOYEE_COLS), emps = employees_(), key = name.toLowerCase();
  var taken = Object.keys(emps).filter(function (k) { return k !== key && emps[k].phone === phone; })[0];
  if (taken) return '+' + phone + ' is already saved for ' + emps[taken].name + '.';
  if (emps[key]) {
    sh.getRange(emps[key].row, 2).setNumberFormat('@').setValue(phone);
  } else {
    sh.appendRow([name, '', new Date()]);
    sh.getRange(sh.getLastRow(), 2).setNumberFormat('@').setValue(phone);
  }
  employeesCache_ = null;
  logChange_('', 'owners', 'Employee ' + name + ' -> +' + phone);
  return '✅ ' + name + ' saved. When one of ' + name + '\'s numbers replies, the alert goes to +' + phone + '.\n' +
         'Ask ' + name + ' to send "hi" once to the business WhatsApp number, so the bot can message them freely.\n' +
         'Next: ASSIGN ' + name + ' 98xxxxxxxx, 97xxxxxxxx, ...';
}

function assignNumbers_(name, numbersText, actor) {
  var parsed = phonesIn_(numbersText);
  if (!parsed.phones.length) return 'No mobile numbers found. Write it like: ASSIGN ' + name + ' 98xxxxxxxx, 97xxxxxxxx';
  var emp = employees_()[name.toLowerCase()], who = emp ? emp.name : name;
  var sh = growSheet_(OWNER_SHEETS.owners, OWNER_COLS), map = ownerMap_(), now = new Date();
  var seen = {}, rows = [], mine = 0, repeat = 0, clash = {}, clashN = 0;
  parsed.phones.forEach(function (p) {
    if (seen[p]) { repeat++; return; }
    seen[p] = true;
    var o = map[p];
    if (!o) { rows.push([p, who, '', now, actor]); return; }
    if (o.employee.toLowerCase() === who.toLowerCase()) { mine++; return; }
    clashN++;
    (clash[o.employee] = clash[o.employee] || []).push(p);
    if (!hasName_(o.also, who)) {  // remember that this employee has the number too
      o.also = o.also ? o.also + ', ' + who : who;
      sh.getRange(o.row, 3).setValue(o.also);
    }
  });
  if (rows.length) {
    var start = sh.getLastRow() + 1;
    sh.getRange(start, 1, rows.length, 1).setNumberFormat('@');
    sh.getRange(start, 1, rows.length, OWNER_COLS.length).setValues(rows);
  }
  ownerMapCache_ = null;
  logChange_('', 'owners', 'Assigned ' + rows.length + ' numbers to ' + who + (clashN ? ', ' + clashN + ' duplicates' : ''));
  var out = ['✅ ' + who + ': ' + rows.length + ' new number' + (rows.length === 1 ? '' : 's') + ' added.'];
  if (mine) out.push(mine + ' were already ' + who + '\'s.');
  if (repeat) out.push(repeat + ' were repeated in your list (counted once).');
  if (clashN) {
    out.push('\n⚠️ *' + clashN + ' duplicate' + (clashN === 1 ? '' : 's') + '*: already in another employee\'s list, so they stay with them:');
    Object.keys(clash).forEach(function (e) {
      out.push('• ' + e + ': ' + clash[e].slice(0, 15).map(function (p) { return p.slice(-10); }).join(', ') +
               (clash[e].length > 15 ? ' …and ' + (clash[e].length - 15) + ' more' : ''));
    });
  }
  if (parsed.bad.length) out.push('\nSkipped, not mobile numbers: ' + parsed.bad.slice(0, 10).join(', ') + (parsed.bad.length > 10 ? ' …' : ''));
  if (!emp || !emp.phone) out.push('\nℹ️ ' + who + '\'s WhatsApp is not saved, so their alerts go to the main salesperson. Add it: EMPLOYEE ' + who + ' 98xxxxxxxx');
  return out.join('\n');
}

function employeesReport_() {
  var emps = employees_(), map = ownerMap_(), count = {}, orphan = {}, dup = 0;
  Object.keys(map).forEach(function (p) {
    var k = map[p].employee.toLowerCase();
    count[k] = (count[k] || 0) + 1;
    if (map[p].also) dup++;
    if (!emps[k]) orphan[k] = map[p].employee;
  });
  if (!Object.keys(emps).length && !Object.keys(orphan).length) return 'No employees yet.\n\n' + OWNER_HELP;
  var lines = ['*Employees*'];
  Object.keys(emps).forEach(function (k) {
    lines.push('• ' + emps[k].name + ' (' + (emps[k].phone ? '+' + emps[k].phone : 'no WhatsApp saved') + '): ' + (count[k] || 0) + ' numbers');
  });
  Object.keys(orphan).forEach(function (k) {
    lines.push('• ' + orphan[k] + ' (not saved as an employee, alerts go to the main salesperson): ' + count[k] + ' numbers');
  });
  if (dup) lines.push('\n⚠️ ' + dup + ' numbers are in more than one list. Send DUPLICATES to see them.');
  return lines.join('\n');
}

function whoReport_(text) {
  var ps = phonesIn_(text).phones;
  if (!ps.length) return 'Write it like: WHO 98xxxxxxxx';
  return ps.slice(0, 10).map(function (p) {
    var o = ownerOf_(p), lead = getLead_(p);
    return '+' + p + ': ' + (o ? o.name + '\'s lead' + (o.also ? ' (also in ' + o.also + '\'s list)' : '') : 'not in any employee\'s list') +
           (lead ? ' · status ' + (lead['Status'] || '-') : ' · not in the lead list yet');
  }).join('\n');
}

function duplicatesReport_() {
  var map = ownerMap_(), dups = Object.keys(map).filter(function (p) { return map[p].also; });
  if (!dups.length) return '✅ No number is in two employees\' lists.';
  return '⚠️ *' + dups.length + ' numbers are in more than one list*\nThe first employee keeps the lead; the others are in brackets.\n' +
         dups.slice(0, 40).map(function (p) { return '• ' + p.slice(-10) + ' - ' + map[p].employee + ' (also ' + map[p].also + ')'; }).join('\n') +
         (dups.length > 40 ? '\n…and ' + (dups.length - 40) + ' more (Lead Owners tab, column "Also In").' : '') +
         '\nTo give one to someone else: REMOVE the number, then ASSIGN it again.';
}

function removeNumbers_(text) {
  var ps = phonesIn_(text).phones;
  if (!ps.length) return 'Write it like: REMOVE 98xxxxxxxx, 97xxxxxxxx';
  var sh = growSheet_(OWNER_SHEETS.owners, OWNER_COLS), want = {}, found = {}, rows = [];
  ps.forEach(function (p) { want[p] = true; });
  rowsAsObjects_(sh, OWNER_COLS).forEach(function (r) {
    var p = normPhone_(r['Phone']);
    if (want[p]) { rows.push(r._row); found[p] = true; }
  });
  rows.sort(function (a, b) { return b - a; }).forEach(function (r) { sh.deleteRow(r); });
  ownerMapCache_ = null;
  var n = Object.keys(found).length;
  if (n) logChange_('', 'owners', 'Removed ' + n + ' numbers from their employee');
  return n ? '🗑 ' + n + ' number' + (n === 1 ? '' : 's') + ' removed from their employee\'s list.' + (n < ps.length ? ' ' + (ps.length - n) + ' were not in any list.' : '')
           : 'None of these numbers is in an employee\'s list.';
}

// ===================================================================== app screen (Settings > Employees and their leads)
function ownersOverview_() {
  ownerMapCache_ = null; employeesCache_ = null;
  var emps = employees_(), map = ownerMap_(), count = {}, dup = {}, names = {};
  Object.keys(emps).forEach(function (k) { names[k] = emps[k].name; });
  Object.keys(map).forEach(function (p) {
    var k = map[p].employee.toLowerCase();
    count[k] = (count[k] || 0) + 1;
    if (map[p].also) dup[k] = (dup[k] || 0) + 1;
    if (!names[k]) names[k] = map[p].employee;
  });
  return Object.keys(names).map(function (k) {
    return { name: names[k], phone: emps[k] ? emps[k].phone : '', numbers: count[k] || 0, duplicates: dup[k] || 0 };
  });
}

// ===================================================================== replies by employee (report)
/** Wording of a business auto-responder or away message (the customer's WhatsApp Business app writing, not a person). */
var AUTO_REPLY_RE = new RegExp([
  'thank(s| you) for (contacting|reaching|messaging|your message|writing|getting in touch)',
  'we(\'ll| will) (get back|respond|reply|revert)', 'get back to you (shortly|soon|as soon)', 'will (respond|reply|revert) (shortly|soon)',
  'auto[- ]?(reply|response|responder)', 'automated (message|reply|response)', 'this is an automat',
  '(working|business|office) hours', 'currently (unavailable|away|closed|not available)', 'we are (currently )?(away|closed|unavailable)',
  'out of (the )?office', 'संपर्क करने के लिए धन्यवाद'
].join('|'), 'i');

function replyKey_(text) { return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160); }

/** What the owner taught: {auto: [phrases], real: [phrases]}. A phrase is the start of a message (REPLY_RULES setting). */
function replyRules_() {
  var o = {};
  try { o = JSON.parse(setting_('REPLY_RULES') || '{}') || {}; } catch (err) { o = {}; }
  return { auto: o.auto instanceof Array ? o.auto : [], real: o.real instanceof Array ? o.real : [] };
}

/** "auto" (a likely auto-reply) or "real". Taught rules win; then wording; then the same long text from 3+ different numbers. */
function replyKind_(text, sameFrom, rules) {
  var key = replyKey_(text);
  rules = rules || replyRules_();
  var starts = function (list) { return list.some(function (ph) { return ph && key.indexOf(ph) === 0; }); };
  if (starts(rules.real)) return 'real';
  if (starts(rules.auto)) return 'auto';
  if (AUTO_REPLY_RE.test(String(text || ''))) return 'auto';
  return sameFrom >= 3 ? 'auto' : 'real';
}

/** Index of the first Messages row (0-based, from row 2) written at or after `since`; times are in the order they were appended. */
function firstRowSince_(sh, last, since) {
  if (!since || last < 2) return 0;
  var times = sh.getRange(2, 1, last - 1, 1).getValues();
  var i = times.length;
  while (i > 0) {
    var t = asDate_(times[i - 1][0]);
    if (t && t < since) break;   // older than the period: everything before it is too
    i--;
  }
  return i;
}

/** The numbers behind the report: per-employee counts, and every message of the wanted kind (newest first). */
function repliesData_(a) {
  var days = Number(a.days) || 0, wantEmp = String(a.employee || '').toLowerCase().trim(), kind = a.kind === 'auto' ? 'auto' : 'real';
  var since = days ? new Date(Date.now() - days * 86400000) : null;
  var owners = ownerMap_(), leads = allLeadsCached_(), byPhone = {}, rules = replyRules_();
  var ownerName = function (phone) { var o = owners[normPhone_(phone)]; return o ? o.employee : 'Unassigned'; };
  var stats = {};
  var stat = function (name) {
    return stats[name] || (stats[name] = { name: name, leads: 0, hot: 0, optedOut: 0, sent: 0, real: 0, auto: 0, bot: 0, repliedLeads: {} });
  };
  var emps = employees_();
  Object.keys(emps).forEach(function (k) { stat(emps[k].name); });
  leads.forEach(function (l) {
    byPhone[String(l['Phone'])] = l;
    var s = stat(ownerName(l['Phone']));
    s.leads++;
    if (l['Status'] === 'Hot') s.hot++;
    if (l['Status'] === 'Opted out') s.optedOut++;
  });

  // read only the rows of the period (the sheet is in time order), not the whole history
  var sh = sheet_(SHEETS.messages), last = sh.getLastRow();
  var from = firstRowSince_(sh, last, since);
  var rows = last < 2 || from >= last - 1 ? [] : sh.getRange(2 + from, 1, last - 1 - from, 5).getValues();   // Time, Phone, Direction, Sender, Body
  var sameFrom = {};   // text -> how many different numbers sent it
  rows.forEach(function (r) {
    if (r[2] !== 'in' || r[3] !== 'lead') return;
    var k = replyKey_(r[4]);
    if (k.length < 20) return;
    var seen = sameFrom[k] || (sameFrom[k] = { n: 0, by: {} });
    if (!seen.by[r[1]]) { seen.by[r[1]] = 1; seen.n++; }
  });

  var listed = [];
  rows.forEach(function (r) {
    var when = asDate_(r[0]);
    if (since && (!when || when < since)) return;
    var phone = String(r[1]), s = stat(ownerName(phone));
    if (r[2] === 'out') {
      if (r[3] === 'campaign') s.sent++;
      else if (r[3] === 'bot') s.bot++;
      return;
    }
    if (r[2] !== 'in' || r[3] !== 'lead') return;
    var k = replyKey_(r[4]), what = replyKind_(r[4], k.length >= 20 && sameFrom[k] ? sameFrom[k].n : 0, rules);
    if (what === 'auto') s.auto++; else { s.real++; s.repliedLeads[phone] = 1; }
    if (what === kind && (!wantEmp || s.name.toLowerCase() === wantEmp)) listed.push({ r: r, when: when, name: s.name, kind: what });
  });

  var employees = Object.keys(stats).map(function (k) {
    var s = stats[k];
    return { name: s.name, leads: s.leads, hot: s.hot, optedOut: s.optedOut, sent: s.sent, real: s.real, auto: s.auto, bot: s.bot,
             repliedLeads: Object.keys(s.repliedLeads).length };
  }).filter(function (s) { return s.name !== 'Unassigned' || s.leads || s.real || s.auto || s.sent || s.bot; })
    .sort(function (x, y) { return y.real - x.real || y.leads - x.leads || x.name.localeCompare(y.name); });
  var total = { name: 'All', leads: 0, hot: 0, optedOut: 0, sent: 0, real: 0, auto: 0, bot: 0, repliedLeads: 0 };
  employees.forEach(function (e) { Object.keys(total).forEach(function (k) { if (k !== 'name') total[k] += e[k]; }); });
  listed.sort(function (x, y) { return (y.when || 0) - (x.when || 0); });
  return { days: days, kind: kind, employees: employees, total: total, listed: listed, byPhone: byPhone };
}

function replyMessage_(x, byPhone, textMax) {
  var l = byPhone[String(x.r[1])] || {};
  return { phone: String(x.r[1]), name: l['Name'] || l['Business'] || 'Lead', employee: x.name, time: iso_(x.when), kind: x.kind,
           text: String(x.r[4]).slice(0, textMax) };
}

/** The screen's data, kept for 2 minutes so tapping between chips is instant. A new message, a taught rule or a new period starts fresh. */
function repliesReport_(a) {
  var cache = null, key = '';
  try {
    cache = CacheService.getScriptCache();
    key = 'rr_' + (cache.get('rr_ver') || '0') + '_' + sheet_(SHEETS.messages).getLastRow() + '_' + (Number(a.days) || 0) + '_' + String(a.employee || '').toLowerCase().slice(0, 40) + '_' + (a.kind === 'auto' ? 'a' : 'r');
    var hit = cache.get(key);
    if (hit) return JSON.parse(hit);
  } catch (err) { cache = null; }
  var d = repliesData_(a);
  var out = { days: d.days, kind: d.kind, employees: d.employees, total: d.total, count: d.listed.length, common: commonLeadsData_({}).all,
              messages: d.listed.slice(0, 60).map(function (x) { return replyMessage_(x, d.byPhone, 300); }) };
  try { var txt = JSON.stringify(out); if (cache && txt.length < 90000) cache.put(key, txt, 120); } catch (err) { /* only a speed-up */ }
  return out;
}

/** One CSV cell. Text a customer wrote can never act as a spreadsheet formula (a leading = + - @ gets a ' in front);
 *  a phone number (csvPhone_) is written so Excel and Sheets keep every digit instead of showing 2.34816E+12. */
function csvCell_(v) {
  var t;
  if (v && typeof v === 'object' && v.phone) t = '="' + v.phone + '"';
  else { t = String(v == null ? '' : v).replace(/\r?\n/g, ' '); if (/^[=+\-@\t\r]/.test(t) && !/^[+-]?\d[\d .,]*$/.test(t)) t = "'" + t; }
  return /[",]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}
function csvPhone_(p) { return { phone: String(p || '').replace(/\D/g, '') }; }
function csvLine_(arr) { return arr.map(csvCell_).join(','); }

/** A CSV to download: "summary" = one line per employee; "real" / "auto" = the messages (up to 20,000, newest first). */
function repliesExport_(a) {
  var what = a.what === 'summary' ? 'summary' : a.what === 'auto' ? 'auto' : 'real';
  var d = repliesData_({ days: a.days, employee: a.employee, kind: what === 'auto' ? 'auto' : 'real' });
  var label = (Number(a.days) ? 'last-' + Number(a.days) + '-days' : 'all-time');
  var lines;
  if (what === 'summary') {
    lines = [csvLine_(['Employee', 'Leads', 'Hot leads', 'Opted out', 'Sent (campaign)', 'Real customer replies', 'Leads that replied', 'Automatic replies (customer WhatsApp)', 'Bot replies'])];
    d.employees.concat([d.total]).forEach(function (e) {
      lines.push(csvLine_([e.name, e.leads, e.hot, e.optedOut, e.sent, e.real, e.repliedLeads, e.auto, e.bot]));
    });
  } else {
    lines = [csvLine_(['Time', 'Employee', 'Name', 'Phone', 'Type', 'Message'])];
    d.listed.slice(0, 20000).forEach(function (x) {
      var m = replyMessage_(x, d.byPhone, 1000);
      lines.push(csvLine_([fmt_(x.when), m.employee, m.name, csvPhone_(m.phone), what === 'auto' ? 'Automatic reply (customer WhatsApp)' : 'Real reply', m.text]));
    });
  }
  return { filename: 'amitek-' + (what === 'summary' ? 'employee-summary' : what + '-replies') + '-' + label + '.csv', csv: lines.join('\r\n') };
}

/** Numbers that sit in the lists of two or more employees ("common leads"): who has each one, the lead's status, and a count per group of employees. */
function commonLeadsData_(a) {
  var want = String((a && a.employee) || '').toLowerCase().trim();
  var map = ownerMap_(), byPhone = {};
  allLeadsCached_().forEach(function (l) { byPhone[normPhone_(l['Phone'])] = l; });
  var rows = [], groups = {}, all = 0;
  Object.keys(map).forEach(function (p) {
    var o = map[p];
    if (!o.also) return;
    all++;
    var names = [o.employee].concat(String(o.also).split(/\s*,\s*/).filter(Boolean));
    if (want && !names.some(function (n) { return n.toLowerCase() === want; })) return;
    var l = byPhone[p] || null;
    rows.push({ phone: p, name: l ? String(l['Name'] || l['Business'] || '') : '', status: l ? String(l['Status'] || '') : '', inLeads: !!l,
                keeps: o.employee, employees: names, lastIn: l ? iso_(l['Last Inbound']) : '' });
    var g = names.slice().sort(function (x, y) { return x.localeCompare(y); }).join(' + ');
    groups[g] = (groups[g] || 0) + 1;
  });
  rows.sort(function (x, y) { return String(y.lastIn || '').localeCompare(String(x.lastIn || '')) || x.phone.localeCompare(y.phone); });
  var pairs = Object.keys(groups).map(function (k) { return { names: k, count: groups[k] }; })
    .sort(function (x, y) { return y.count - x.count || x.names.localeCompare(y.names); });
  return { all: all, count: rows.length, pairs: pairs, rows: rows };
}

function commonLeads_(a) {
  var d = commonLeadsData_(a);
  return { all: d.all, count: d.count, pairs: d.pairs.slice(0, 20), leads: d.rows.slice(0, 200) };
}

/** CSV of the common leads: one line per number, with every employee who has it. */
function commonExport_(a) {
  var d = commonLeadsData_(a), lines = [csvLine_(['Phone', 'Name', 'Status', 'Stays with', 'Also in the list of', 'All employees', 'Last wrote to us'])];
  d.rows.forEach(function (r) {
    lines.push(csvLine_([csvPhone_(r.phone), r.name, r.status || (r.inLeads ? '' : 'Not in the lead list yet'), r.keeps, r.employees.slice(1).join(', '), r.employees.join(' + '), r.lastIn ? fmt_(asDate_(r.lastIn)) : '']));
  });
  return { filename: 'amitek-common-leads' + (a && a.employee ? '-' + String(a.employee).toLowerCase().replace(/[^a-z0-9]+/g, '-') : '') + '.csv', csv: lines.join('\r\n') };
}

/** Reads every customer message once. kinds: number -> "real" (at least one message a person wrote) or "auto" (only automatic replies);
 *  a number that never wrote is not in it. withLast also gives each number's latest message (a person's if there is one). */
function replyScan_(withLast) {
  var sh = sheet_(SHEETS.messages), last = sh.getLastRow();
  var rows = last < 2 ? [] : sh.getRange(2, 1, last - 1, 5).getValues();   // Time, Phone, Direction, Sender, Body
  var rules = replyRules_(), same = {}, kinds = {}, latest = {}, latestReal = {};
  rows.forEach(function (r) {
    if (r[2] !== 'in' || r[3] !== 'lead') return;
    var k = replyKey_(r[4]);
    if (k.length < 20) return;
    var seen = same[k] || (same[k] = { n: 0, by: {} });
    if (!seen.by[r[1]]) { seen.by[r[1]] = 1; seen.n++; }
  });
  rows.forEach(function (r) {
    if (r[2] !== 'in' || r[3] !== 'lead') return;
    var ph = normPhone_(r[1]), k = replyKey_(r[4]);
    var kind = replyKind_(r[4], k.length >= 20 && same[k] ? same[k].n : 0, rules);
    if (kind === 'real') kinds[ph] = 'real'; else if (!kinds[ph]) kinds[ph] = 'auto';
    if (withLast) {
      var item = { when: asDate_(r[0]), text: String(r[4]) };
      latest[ph] = item;
      if (kind === 'real') latestReal[ph] = item;
    }
  });
  return { kinds: kinds, last: withLast ? { any: latest, real: latestReal } : null };
}

/** Number -> "real" / "auto" for the Leads screen. Kept for 5 minutes, and a new message or a taught rule starts it fresh. */
function replyKindByPhone_() {
  var cache = null, key = '';
  try {
    cache = CacheService.getScriptCache();
    key = 'lk_' + (cache.get('rr_ver') || '0') + '_' + sheet_(SHEETS.messages).getLastRow();
    var hit = cache.get(key);
    if (hit) {
      var o = JSON.parse(hit), m = {};
      String(o.r).split(',').forEach(function (p) { if (p) m[p] = 'real'; });
      String(o.a).split(',').forEach(function (p) { if (p) m[p] = 'auto'; });
      return m;
    }
  } catch (err) { cache = null; }
  var kinds = replyScan_(false).kinds;
  try {
    var r = [], au = [];
    Object.keys(kinds).forEach(function (p) { (kinds[p] === 'real' ? r : au).push(p); });
    var txt = JSON.stringify({ r: r.join(','), a: au.join(',') });
    if (cache && txt.length < 90000) cache.put(key, txt, 300);
  } catch (err) { /* only a speed-up */ }
  return kinds;
}

var REPLY_KIND_LABEL = { real: 'Real customer', auto: 'Auto-reply only', none: 'Never replied' };

/** CSV of the leads on the Leads screen (whatever search, status, employee and reply filter is set), all of them, not only the 60 shown. */
function leadsExport_(a) {
  var f = searchLeads_({ q: a.q, status: a.status, employee: a.employee, reply: a.reply, by: a.by, since: a.since, until: a.until, withLast: true });
  var last = f.scan.last, kinds = f.kinds;
  var lines = [csvLine_(['Employee', 'Name', 'Business', 'Phone', 'Status', 'Customer replied', 'Last customer message', 'Message time', 'Category', 'City', 'Follow-up note'])];
  f.out.forEach(function (l) {
    var ph = normPhone_(l['Phone']), kind = kinds[ph] || 'none';
    var m = (kind === 'real' ? last.real[ph] : last.any[ph]) || null;
    lines.push(csvLine_([f.ownerOfLead(l) || 'Unassigned', l['Name'], l['Business'], csvPhone_(ph), l['Status'], REPLY_KIND_LABEL[kind],
                         m ? m.text.slice(0, 500) : '', m && m.when ? fmt_(m.when) : '', l['Category'], l['City'], l['Follow-up Note']]));
  });
  var who = String(a.employee || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  var name = 'amitek-leads' + (who ? '-' + who : '') + ({ real: '-real-customers', auto: '-auto-reply-only', none: '-never-replied' }[a.reply] || '') + '.csv';
  return { filename: name, csv: lines.join('\r\n'), count: f.out.length };
}

/** Teach the filter: this kind of message is auto (or real) from now on. The phrase is the start of the message. */
function repliesTeach_(a) {
  var to = a.as === 'auto' ? 'auto' : a.as === 'real' ? 'real' : '';
  var phrase = replyKey_(a.text).slice(0, 80);
  if (!to || phrase.length < 3) return { error: 'Nothing to learn from this message' };
  var other = to === 'auto' ? 'real' : 'auto', rules = replyRules_();
  rules[other] = rules[other].filter(function (p) { return p !== phrase; });
  if (rules[to].indexOf(phrase) < 0) rules[to].push(phrase);
  if (rules[to].length > 150) rules[to] = rules[to].slice(-150);
  var sh = sheet_(SHEETS.settings);
  var names = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(function (r) { return r[0]; }) : [];
  var i = names.indexOf('REPLY_RULES'), val = JSON.stringify(rules);
  if (i >= 0) sh.getRange(i + 2, 2).setValue(val); else sh.appendRow(['REPLY_RULES', val, 'Taught in the app: messages starting like these are auto-replies or real replies']);
  settingsCache_ = null;
  logChange_('', 'app', 'Reply rule: "' + phrase + '" is ' + to);
  try { CacheService.getScriptCache().put('rr_ver', Date.now() + '-' + Math.random().toString(36).slice(2, 7), 3600); } catch (err) { /* only a speed-up */ }
  return { message: 'Learned: messages that start like this are now ' + (to === 'auto' ? 'auto-replies' : 'real replies') };
}

// ===================================================================== edit employees and their numbers (app)
/** Every number of the Lead Owners tab as {phone, emp (owner), also [names], added, by}. Rows of one number are merged:
 *  the first row owns it, the others become "also in". */
function ownerRows_() {
  var sh = growSheet_(OWNER_SHEETS.owners, OWNER_COLS), last = sh.getLastRow();
  var vals = last < 2 ? [] : sh.getRange(2, 1, last - 1, OWNER_COLS.length).getValues();
  var out = [], at = {};
  vals.forEach(function (v) {
    var p = normPhone_(v[0]), emp = String(v[1] || '').trim();
    if (!p || !emp) return;
    var also = String(v[2] || '').split(/\s*,\s*/).filter(String), o = at[p];
    if (!o) { o = at[p] = { phone: p, emp: emp, also: [], added: v[3], by: String(v[4] || '') }; out.push(o); }
    else if (emp.toLowerCase() !== o.emp.toLowerCase()) also.push(emp);
    also.forEach(function (x) {
      if (x.toLowerCase() !== o.emp.toLowerCase() && !hasName_(o.also.join(','), x)) o.also.push(x);
    });
  });
  return out;
}

/** Writes the rows back over the tab (new data first, then the leftover old rows are cleared, so a failure never loses the list). */
function ownerRowsSave_(rows) {
  var sh = growSheet_(OWNER_SHEETS.owners, OWNER_COLS), old = Math.max(sh.getLastRow() - 1, 0);
  if (rows.length) {
    sh.getRange(2, 1, rows.length, 1).setNumberFormat('@');
    sh.getRange(2, 1, rows.length, OWNER_COLS.length).setValues(rows.map(function (r) {
      return [r.phone, r.emp, r.also.join(', '), r.added === undefined ? '' : r.added, r.by];
    }));
  }
  if (old > rows.length) sh.getRange(rows.length + 2, 1, old - rows.length, OWNER_COLS.length).clearContent();
  ownerMapCache_ = null;
}

/** {phone: "Name (Business)"} of the leads, to show a name beside a number and to search by name. */
function ownerLeadNames_() {
  var m = {};
  allLeadsCached_().forEach(function (l) {
    var n = String(l['Name'] || '').trim(), b = String(l['Business'] || '').trim();
    var t = n && b && n !== b ? n + ' (' + b + ')' : (n || b);
    if (t) m[String(l['Phone'])] = t;
  });
  return m;
}

/** The numbers of one employee that match: scope all = owned or shared, own = owned, dup = in a duplicate; q = digits or a name. */
function ownerMatch_(rows, name, scope, q, names) {
  var key = String(name || '').toLowerCase(), qq = String(q || '').trim().toLowerCase(), digits = qq.replace(/\D/g, '');
  var byNumber = /^[\d\s+\-]+$/.test(qq) && digits.length >= 3;
  return rows.filter(function (r) {
    var own = r.emp.toLowerCase() === key, shared = r.also.some(function (x) { return x.toLowerCase() === key; });
    if (!own && !shared) return false;
    if (scope === 'own' && !own) return false;
    if (scope === 'dup' && !((own && r.also.length) || shared)) return false;
    if (!qq) return true;
    return byNumber ? r.phone.indexOf(digits) >= 0 : String(names[r.phone] || '').toLowerCase().indexOf(qq) >= 0;
  });
}

/** The rows an action applies to: everything that matches the filter (a.all), or the numbers ticked in the list.
 *  Moving or keeping with "all" never touches numbers other people own, unless the filter is the duplicates one. */
function ownerPick_(rows, a, ownOnly) {
  if (a.all) {
    var scope = ownOnly && a.scope !== 'dup' ? 'own' : (a.scope || 'all');
    return ownerMatch_(rows, a.name, scope, a.q, ownerLeadNames_());
  }
  var want = {};
  (Array.isArray(a.numbers) ? a.numbers.map(function (x) { return String(x).replace(/\D/g, ''); }) : phonesIn_(a.numbers).phones)
      .forEach(function (p) { want[p] = true; });
  return rows.filter(function (r) { return want[r.phone]; });
}

/** Takes the number off this employee's list: the next employee in "also in" gets it, or it is deleted when nobody else has it. */
function ownerTakeOff_(r, name) {
  var key = String(name).toLowerCase();
  if (r.emp.toLowerCase() === key) {
    if (!r.also.length) return 'deleted';
    r.emp = r.also.shift();
    return 'handed over';
  }
  r.also = r.also.filter(function (x) { return x.toLowerCase() !== key; });
  return 'removed';
}

function ownerCleanName_(s) { return String(s || '').replace(/[\s,:]+$/, '').trim(); }

/** Renames the employee on every lead whose "Assigned To" shows the old name (one column read and written). */
function renameAssigned_(from, to) {
  var sh = sheet_(SHEETS.leads), last = sh.getLastRow(), col = LEAD_COLS.indexOf('Assigned To') + 1;
  if (last < 2 || !col) return 0;
  var rg = sh.getRange(2, col, last - 1, 1), vals = rg.getValues(), n = 0;
  vals.forEach(function (v) { if (String(v[0]).toLowerCase() === String(from).toLowerCase()) { v[0] = to; n++; } });
  if (n) rg.setValues(vals);
  return n;
}

var OWNER_ACTIONS = {
  /** One employee's numbers, a page at a time: {total, page, pages, rows: [{phone, owner, also, name}]}. */
  ownersList: function (a) {
    var rows = ownerRows_(), names = ownerLeadNames_(), size = 100;
    var m = ownerMatch_(rows, a.name, a.scope || 'all', a.q, names);
    var pages = Math.max(1, Math.ceil(m.length / size)), page = Math.min(Math.max(parseInt(a.page, 10) || 0, 0), pages - 1);
    return { total: m.length, page: page, pages: pages, rows: m.slice(page * size, page * size + size).map(function (r) {
      return { phone: r.phone, owner: r.emp, also: r.also, name: names[r.phone] || '' }; }) };
  },
  /** Renames an employee and/or changes their own WhatsApp number. */
  ownersEdit: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    var old = ownerCleanName_(a.name), nu = ownerCleanName_(a.newName || a.name), phone = String(a.phone || '').trim();
    if (!old) return { error: 'Choose an employee' };
    if (!nu || /[\d+]/.test(nu)) return { error: 'Type the employee name (letters only)' };
    var emps = employees_(), oldKey = old.toLowerCase(), newKey = nu.toLowerCase(), p = '';
    if (phone) {
      p = normPhone_(phone);
      if (!MOBILE_RE.test(p)) return { error: 'The WhatsApp number does not look right' };
      var taken = Object.keys(emps).filter(function (k) { return k !== oldKey && emps[k].phone === p; })[0];
      if (taken) return { error: '+' + p + ' is already saved for ' + emps[taken].name };
    }
    var rows = ownerRows_();
    if (newKey !== oldKey && (emps[newKey] || rows.some(function (r) { return r.emp.toLowerCase() === newKey; }))) {
      return { error: nu + ' is already an employee. Choose another name, or give the numbers to them (Give to) and delete this one.' };
    }
    var sh = growSheet_(OWNER_SHEETS.employees, EMPLOYEE_COLS), e = emps[oldKey];
    if (e) {
      if (nu !== e.name) sh.getRange(e.row, 1).setValue(nu);
      if (p) sh.getRange(e.row, 2).setNumberFormat('@').setValue(p);
    } else if (p) {
      sh.appendRow([nu, '', new Date()]);
      sh.getRange(sh.getLastRow(), 2).setNumberFormat('@').setValue(p);
    }
    employeesCache_ = null;
    var moved = 0, assigned = 0;
    if (nu !== old) {
      rows.forEach(function (r) {
        var hit = false;
        if (r.emp.toLowerCase() === oldKey) { r.emp = nu; hit = true; }
        r.also = r.also.map(function (x) { if (x.toLowerCase() === oldKey) { hit = true; return nu; } return x; });
        if (hit) moved++;
      });
      if (moved) ownerRowsSave_(rows);
      assigned = renameAssigned_(old, nu);
    }
    logChange_('', 'owners', 'Employee ' + old + (nu !== old ? ' renamed ' + nu : '') + (p ? ' -> +' + p : ''));
    return { message: '✅ Saved. ' + nu + (p ? ' (+' + p + ')' : '') + (moved ? ': ' + moved + ' numbers and ' + assigned + ' leads now show the new name.' : '.'),
             name: nu, employees: ownersOverview_() };
  },
  /** Gives the picked numbers (ticked, or all that match the filter) to another employee. */
  ownersGive: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    var to = employees_()[ownerCleanName_(a.to).toLowerCase()];
    if (!to) return { error: 'Choose the employee to give them to' };
    var rows = ownerRows_(), picked = ownerPick_(rows, a, true), key = to.name.toLowerCase(), n = 0;
    if (!picked.length) return { error: 'Select the numbers first' };
    picked.forEach(function (r) {
      if (r.emp.toLowerCase() === key) return;
      r.emp = to.name;
      r.also = r.also.filter(function (x) { return x.toLowerCase() !== key; });
      n++;
    });
    if (n) ownerRowsSave_(rows);
    logChange_('', 'owners', 'Gave ' + n + ' numbers to ' + to.name);
    return { message: '✅ ' + n + ' number' + (n === 1 ? '' : 's') + ' now belong to ' + to.name + '.' + (picked.length > n ? ' ' + (picked.length - n) + ' were already theirs.' : ''),
             employees: ownersOverview_() };
  },
  /** Keeps the picked duplicate numbers with the employee who has them first, and clears them from the other lists. */
  ownersKeep: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    var rows = ownerRows_(), picked = ownerPick_(rows, a, true), n = 0;
    if (!picked.length) return { error: 'Select the numbers first' };
    picked.forEach(function (r) { if (r.also.length) { r.also = []; n++; } });
    if (n) ownerRowsSave_(rows);
    logChange_('', 'owners', 'Duplicates cleared on ' + n + ' numbers (kept with the first employee)');
    return { message: '✅ ' + n + ' duplicate' + (n === 1 ? '' : 's') + ' cleared: each number stays only with the employee who had it first.' + (picked.length > n ? ' ' + (picked.length - n) + ' were not duplicates.' : ''),
             employees: ownersOverview_() };
  },
  /** Takes the picked numbers off one employee's list. A number also in another list goes to that employee. */
  ownersRemoveFrom: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    var name = ownerCleanName_(a.name), rows = ownerRows_(), picked = ownerPick_(rows, a, false);
    if (!picked.length) return { error: 'Select the numbers first' };
    var gone = {}, del = 0, hand = 0, off = 0;
    picked.forEach(function (r) {
      var res = ownerTakeOff_(r, name);
      if (res === 'deleted') { gone[r.phone] = true; del++; } else if (res === 'handed over') hand++; else off++;
    });
    ownerRowsSave_(rows.filter(function (r) { return !gone[r.phone]; }));
    logChange_('', 'owners', 'Took ' + picked.length + ' numbers off ' + name);
    return { message: '🗑 ' + picked.length + ' number' + (picked.length === 1 ? '' : 's') + ' taken off ' + name + '.' +
                      (hand ? ' ' + hand + ' now belong to the other employee who also had them.' : '') +
                      (off ? ' ' + off + ' were only shared with ' + name + '; they stay with their owner.' : ''),
             employees: ownersOverview_() };
  },
  /** Deletes an employee and takes all of their numbers off (a number also in another list goes to that employee). */
  ownersDelete: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    var name = ownerCleanName_(a.name), key = name.toLowerCase();
    if (!name) return { error: 'Choose an employee' };
    if (a.confirm !== true) return { error: 'Confirm before deleting' };
    var rows = ownerRows_(), gone = {}, n = 0, hand = 0;
    rows.forEach(function (r) {
      if (r.emp.toLowerCase() !== key && !r.also.some(function (x) { return x.toLowerCase() === key; })) return;
      var res = ownerTakeOff_(r, name);
      if (res === 'deleted') gone[r.phone] = true; else if (res === 'handed over') hand++;
      n++;
    });
    if (n) ownerRowsSave_(rows.filter(function (r) { return !gone[r.phone]; }));
    var e = employees_()[key];
    if (e) growSheet_(OWNER_SHEETS.employees, EMPLOYEE_COLS).deleteRow(e.row);
    employeesCache_ = null;
    logChange_('', 'owners', 'Employee ' + name + ' deleted, ' + n + ' numbers taken off');
    return { message: '🗑 ' + name + ' deleted, ' + n + ' numbers taken off' + (hand ? ' (' + hand + ' went to another employee who also had them)' : '') + '.',
             employees: ownersOverview_() };
  },
  repliesReport: function (a) { return repliesReport_(a || {}); },
  repliesExport: function (a) { return repliesExport_(a || {}); },
  repliesTeach: function (a) { return repliesTeach_(a || {}); },
  commonLeads: function (a) { return commonLeads_(a || {}); },
  commonExport: function (a) { return commonExport_(a || {}); },
  leadsExport: function (a) { return leadsExport_(a || {}); },
  ownersStatus: function () { return { employees: ownersOverview_() }; },
  /** Saves an employee (name + their own WhatsApp) and adds the pasted numbers to their list, in any format. */
  ownersSave: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    var name = String(a.name || '').replace(/[\s,:]+$/, '').trim(), phone = String(a.phone || '').trim();
    if (!name || /[\d+]/.test(name)) return { error: 'Type the employee name (letters only)' };
    var out = [];
    if (phone) {
      var p = normPhone_(phone);
      if (!MOBILE_RE.test(p)) return { error: 'The employee WhatsApp number does not look right' };
      var say = saveEmployee_(name, p);
      if (say.charAt(0) !== '✅') return { error: say };
      out.push(say.split('\n')[0]);
    }
    if (String(a.numbers || '').trim()) out.push(assignNumbers_(name, String(a.numbers), 'app'));
    else if (!phone) return { error: 'Paste the numbers, or add the employee WhatsApp number' };
    return { message: out.join('\n\n'), employees: ownersOverview_() };
  },
  ownersRemove: function (a) {
    ownerMapCache_ = null; employeesCache_ = null;
    return { message: removeNumbers_(String(a.numbers || '')), employees: ownersOverview_() };
  }
};

// ===================================================================== incoming customer messages
/** Called by handleInbound_ for every customer message: the lead's "Assigned To" becomes its owner's name. Alerts then
 *  reach the owner through recipientsFor_. Returns the (possibly updated) lead. */
function ownerAssign_(lead) {
  var owner = ownerOf_(String(lead['Phone'] || ''));
  if (!owner || lead['Assigned To'] === owner.name) return lead;
  return upsertLead_(String(lead['Phone']), { 'Assigned To': owner.name }, 'owners');
}
