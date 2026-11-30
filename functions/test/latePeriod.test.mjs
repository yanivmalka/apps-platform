import { test } from 'node:test';
import assert from 'node:assert/strict';
import { earlySendMail, lateAddFor, lateChoice, lateNote, lockFor, lockedLines, lockedMail, payPeriod } from '../src/latePeriod.mjs';
import { reminderMail } from '../src/mailParse.mjs';
import { recordReply } from '../src/mailRecord.mjs';

const w = { id: 'w1', name: 'הסמינר הישן', payday: 1 };
const sent = { 'w1|2026-11-01': { sentAt: 1 } };
const item = { courseId: 'c1', courseName: 'תכנון אדריכלי', workplaceId: 'w1', workplaceName: 'הסמינר הישן', start: '09:00', end: '12:00', breakMinutes: 0 };

test('pay period — like the app (payday 1 = calendar month; payday 25 = 25.10–24.11)', () => {
  assert.deepEqual(payPeriod(1, '2026-11-30'), { start: '2026-11-01', end: '2026-11-30' });
  assert.deepEqual(payPeriod(25, '2026-11-17'), { start: '2026-10-25', end: '2026-11-24' });
  assert.deepEqual(payPeriod(25, '2026-11-25'), { start: '2026-11-25', end: '2026-12-24' });
  assert.deepEqual(payPeriod(31, '2027-02-15'), { start: '2027-01-31', end: '2027-02-27' });
});

test('lock: only when the report was sent / paid; next open period skips a sent one', () => {
  assert.equal(lockFor({ workplaces: [w], payroll: {} }, 'w1', '2026-11-30', '2026-11-30'), null);
  const l = lockFor({ workplaces: [w], payroll: sent }, 'w1', '2026-11-30', '2026-11-30');
  assert.equal(l.title, 'נובמבר 2026');
  assert.equal(l.beforeDeadline, true);
  assert.equal(l.next.start, '2026-12-01');
  assert.equal(lockFor({ workplaces: [w], payroll: sent }, 'w1', '2026-11-30', '2026-12-01').beforeDeadline, false);
  const both = { ...sent, 'w1|2026-12-01': { sentAt: 2 } };
  assert.equal(lockFor({ workplaces: [w], payroll: both }, 'w1', '2026-11-30', '2026-11-30').next.start, '2027-01-01');
});

test('choice — only from what the user wrote, not from the quoted mail', () => {
  assert.equal(lateChoice('כן העברה'), 'carried');
  assert.equal(lateChoice('9:00-12:00 להעביר לדוח הבא'), 'carried');
  assert.equal(lateChoice('כן עודכן'), 'manual');
  assert.equal(lateChoice('כן, הוסף'), 'manual');
  assert.equal(lateChoice('כן\n\n> כן העברה — התקיים; לדוח דצמבר'), null);
  assert.equal(lateChoice('כן'), null);
});

test('recorded report carries lateAdd; the note says where it went', () => {
  const lock = lockFor({ workplaces: [w], payroll: sent }, 'w1', '2026-11-30', '2026-11-30');
  const lateAdd = lateAddFor('carried', lock, 7);
  assert.deepEqual(lateAdd, { at: 7, how: 'carried', to: '2026-12-01' });
  const { changes } = recordReply(
    { workplaces: [w] },
    { kind: 'held', start: '09:00', end: '12:00', breakMinutes: 0, courseId: 'c1', workplaceId: 'w1', date: '2026-11-30', text: 'כן העברה', receivedAt: 7, lateAdd },
    7,
  );
  assert.deepEqual(changes.reports[0].lateAdd, lateAdd);
  assert.match(lateNote(lateAdd, lock), /דצמבר 2026/);
  assert.match(lateNote(lateAddFor('manual', lock, 7), lock), /נשאר בדוח נובמבר 2026/);
});

test('mails: reminder paragraph, blocked auto-reply, early-send notice', () => {
  const lock = lockFor({ workplaces: [w], payroll: sent }, 'w1', '2026-11-30', '2026-11-30');
  const rem = reminderMail(item, '2026-11-30', 'abc', lockedLines(lock, item)).text;
  assert.match(rem, /הדוח לשכר של נובמבר כבר נשלח/);
  assert.match(rem, /כן העברה/);
  assert.match(rem, /שליחה מחדש של דוח נובמבר/);
  const blocked = lockedMail(item, '2026-11-30', lock);
  assert.match(blocked.subject, /לא נרשם/);
  // a manual-form workplace: "הוסף", no resend
  const manual = lockFor({ workplaces: [{ ...w, manualPayrollForm: true }], payroll: sent }, 'w1', '2026-11-30', '2026-11-30');
  const m = lockedMail(item, '2026-11-30', manual).text;
  assert.match(m, /כן הוסף/);
  assert.doesNotMatch(m, /שליחה מחדש/);
  const early = earlySendMail(w, payPeriod(1, '2026-11-01'), [{ ...item, date: '2026-11-30' }], '2026-11-29');
  assert.match(early.subject, /נשאר מפגש אחד/);
  assert.match(early.text, /לבטל את השליחה/);
  assert.match(early.text, /להעביר לדוח דצמבר/);
});
