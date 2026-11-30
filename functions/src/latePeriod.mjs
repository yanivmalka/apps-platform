// Reporting by e-mail for a day whose payroll report was already sent (reporting-hours) — pure, no Firebase.
// Spec: yanivmalka/Reporting-hours docs/late-report-spec.md. Covered by functions/test/latePeriod.test.mjs.
//
// Mirrors the app: currentPayPeriod (lib/dashboard.ts), isLocked / statusKey / periodTitle (lib/payroll.ts),
// carryTarget (lib/lateReport.ts), WorkReport.lateAdd (lib/reports.ts). Keep the two in step.
//
//  - lockFor      — is the day in a period whose report was sent / paid? → the period, the next open one, deadline.
//  - lateChoice   — the user's choice in the reply: "העברה" → carried to the next report, "עודכן" / "הוסף" → manual.
//  - lockedLines  — the paragraph added to the reminder mail for such a day.
//  - lockedMail   — the auto-reply when a reply for such a day has no choice (nothing is recorded).
//  - earlySendMail — proactive mail when a report is marked sent while days of its period are still open.

import { dayLabel, ownText } from './mailParse.mjs';

const MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];

const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = s => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
function paydayIn(y, m, payday) {
  const t = new Date(Date.UTC(y, m, 1));
  const Y = t.getUTCFullYear();
  const M = t.getUTCMonth();
  return new Date(Date.UTC(Y, M, Math.min(Math.max(1, Math.round(payday) || 1), daysIn(Y, M))));
}

/** The pay period ("month") of a date, by the workplace's payday (= the day after the last reporting day). */
export function payPeriod(payday, date) {
  const t = utc(date);
  const thisMonth = paydayIn(t.getUTCFullYear(), t.getUTCMonth(), payday);
  const start = t >= thisMonth ? thisMonth : paydayIn(t.getUTCFullYear(), t.getUTCMonth() - 1, payday);
  const next = paydayIn(start.getUTCFullYear(), start.getUTCMonth() + 1, payday);
  const end = new Date(next.getTime() - 86_400_000);
  return { start: iso(start), end: iso(end) };
}

/** "נובמבר 2026" — by the month in which the period ends. */
export function periodTitle(p) {
  const [y, m] = p.end.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}
const monthOf = p => periodTitle(p).split(' ')[0];
/** "30.11" */
const short = s => {
  const [, m, d] = s.split('-').map(Number);
  return `${d}.${m}`;
};

const locked = st => Boolean(st && (st.sentAt || st.paidAt));
const nextDay = s => iso(new Date(utc(s).getTime() + 86_400_000));

/**
 * The lock on a day: null when its report was not sent. Otherwise
 * { start, end, title, paid, manual, beforeDeadline, next: { start, end, title } }.
 *   data: { workplaces: [...], payroll: { "<wid>|<start>": { sentAt?, paidAt? } } }
 */
export function lockFor(data, workplaceId, date, today) {
  const w = (Array.isArray(data.workplaces) ? data.workplaces : []).find(x => x?.id === workplaceId);
  if (!w) return null;
  const payroll = data.payroll && typeof data.payroll === 'object' ? data.payroll : {};
  const p = payPeriod(w.payday ?? 1, date);
  const st = payroll[`${w.id}|${p.start}`];
  if (!locked(st)) return null;
  let next = payPeriod(w.payday ?? 1, nextDay(p.end));
  for (let i = 0; i < 24 && locked(payroll[`${w.id}|${next.start}`]); i++) next = payPeriod(w.payday ?? 1, nextDay(next.end));
  return {
    ...p,
    title: periodTitle(p),
    paid: Boolean(st.paidAt),
    manual: Boolean(w.manualPayrollForm),
    beforeDeadline: today <= p.end,
    next: { ...next, title: periodTitle(next) },
  };
}

/** The choice in the reply (anywhere in the user's text): carried / manual / null. */
export function lateChoice(text) {
  const t = ownText(text); // only what the user wrote — the quoted mail lists the options too
  if (/העבר|לדוח\s+הבא/.test(t)) return 'carried';
  if (/עודכן|עדכנתי|הוסף|הוספתי|נוסף|כבר\s+בדוח/.test(t)) return 'manual';
  return null;
}

/** lateAdd for the report, from the choice (the shape of WorkReport.lateAdd in the app). */
export function lateAddFor(choice, lock, now) {
  return choice === 'carried' ? { at: now, how: 'carried', to: lock.next.start } : { at: now, how: 'manual' };
}

/** The confirmation line: where the report went. */
export function lateNote(lateAdd, lock) {
  return lateAdd.how === 'carried'
    ? `הדיווח הועבר לדוח ${lock.next.title} (הדוח של ${lock.title} כבר ${verb(lock)}).`
    : `הדיווח נשאר בדוח ${lock.title}, ומסומן "נוסף אחרי השליחה".`;
}

const verb = lock => (lock.paid ? 'שולם' : lock.manual ? 'הוגש' : 'נשלח');

/** The options, as lines for a mail. `example` — the times for the "actual times" line. */
function optionLines(lock, example) {
  const m = monthOf(lock);
  const n = monthOf(lock.next);
  const manualWord = lock.manual ? 'הוסף' : 'עודכן';
  return [
    `  כן העברה — התקיים; לדוח ${n} (התשלום עליו יגיע עם ${n})`,
    `  כן ${manualWord} — התקיים, ו${lock.manual ? 'כבר הוספתי לטופס שהוגש' : 'כבר עדכנתי את המוסד'} (נשאר בדוח ${m})`,
    `  ${example} העברה — שעות בפועל, לדוח ${n}`,
    '  בוטל מחלה — לא התקיים (אין צורך בבחירה)',
    ...(lock.beforeDeadline && !lock.paid && !lock.manual
      ? ['', `לשליחה מחדש של דוח ${m} עם היום הזה — באפליקציה, עד ${short(lock.end)} (היום האחרון לדיווח). כך התשלום במועד.`]
      : []),
  ];
}

/** The paragraph added to the reminder mail when the day's report was already sent. */
export function lockedLines(lock, item) {
  return [
    `שימו לב: הדוח לשכר של ${monthOf(lock)} כבר ${verb(lock)} — בלי היום הזה.`,
    'בתשובה כתבו גם מה לעשות עם הדיווח, למשל:',
    ...optionLines(lock, `${item.start}-${item.end}`),
  ];
}

/** Auto-reply when the reply had no choice: nothing was recorded; the same code still works. */
export function lockedMail(item, date, lock) {
  return {
    subject: `לא נרשם — הדוח של ${monthOf(lock)} כבר ${verb(lock)}`,
    text: [
      `${item.courseName} · ${item.workplaceName} · ${dayLabel(date)}`,
      '',
      `הדוח לשכר של ${monthOf(lock)} כבר ${verb(lock)} בלי היום הזה, ולכן הדיווח לא נרשם עדיין.`,
      'ענו שוב למייל הזה, עם הבחירה בשורה הראשונה:',
      ...optionLines(lock, `${item.start}-${item.end}`),
      '',
      'אפשר גם לדווח באפליקציה — היא תציע את אותן אפשרויות.',
    ].join('\n'),
  };
}

/**
 * Proactive mail: a report was marked sent while sessions of its period are still open.
 *   items: [{ date, courseName, start, end }] (sorted)
 */
export function earlySendMail(workplace, period, items, today) {
  const lock = {
    ...period,
    paid: false,
    manual: Boolean(workplace.manualPayrollForm),
    beforeDeadline: today <= period.end,
    next: payPeriod(workplace.payday ?? 1, nextDay(period.end)),
  };
  const m = monthOf(period);
  const n = monthOf(lock.next);
  return {
    subject: `הדוח של ${m} ${verb(lock)} — ${items.length === 1 ? 'נשאר מפגש אחד' : `נשארו ${items.length} מפגשים`} לדיווח · ${workplace.name}`,
    text: [
      `הדוח לשכר של ${workplace.name} לחודש ${m} סומן כ${verb(lock)}, אבל בתקופה שלו ${items.length === 1 ? 'נשאר מפגש שעוד לא דווח' : 'נשארו מפגשים שעוד לא דווחו'}:`,
      ...items.map(i => `  ${dayLabel(i.date)} · ${i.courseName} · ${i.start}–${i.end}`),
      '',
      `הדוח ש${lock.manual ? 'הוגש' : 'נשלח'} לא כולל ${items.length === 1 ? 'אותו' : 'אותם'}. מה אפשר לעשות:`,
      ...(lock.beforeDeadline && !lock.manual
        ? [`  • לבטל את השליחה, לדווח ולשלוח שוב עד ${short(period.end)} — התשלום במועד (באפליקציה: דוח השכר ← "ביטול הדוח שנשלח").`]
        : []),
      lock.manual
        ? `  • להוסיף לטופס שהוגש — ובדיווח לבחור "כבר הוסף לטופס".`
        : `  • לעדכן את המוסד בנפרד — ובדיווח לבחור "כבר עדכנתי את המוסד".`,
      `  • להעביר לדוח ${n} — התשלום עליו יגיע עם ${n}.`,
      '',
      'כשתדווחו (באפליקציה או בתשובה למייל התזכורת), תתבקשו לבחור אחת מהדרכים.',
    ].join('\n'),
  };
}
