// Cloud Functions for the apps platform. First: reporting by e-mail for reporting-hours
// (spec: yanivmalka/Reporting-hours docs/fixes-spec-2026-11-17.md §8).
//
// Mailbox reportinghours.app@gmail.com, App Password in the secret GMAIL_APP_PASSWORD.
//   mailSend  (every 15 min) — for each user who enabled it: after their send time, one mail per session of
//             today that is still unreported, with a one-time code in the Reply-To (reportinghours.app+<code>@…).
//             The same run also sends, once, a mail when a payroll report was just marked sent while sessions of its
//             period are still unreported (earlySendNotices — spec docs/late-report-spec.md).
//             A session whose report was already sent: the reminder says so and lists the choices (latePeriod.mjs).
//   mailPoll  (every 5 min)  — reads new mail over IMAP; a reply is accepted only with a valid unused code, from
//             the user's address, with Gmail's DKIM/SPF pass. The reply is recorded right away, in one transaction,
//             in the user's synced data (kv: the report + minutes counter, or the session mark — mailRecord.mjs),
//             like another device would; every device and every grantee sees it on the next sync. A copy stays
//             in mailInbox (status 'recorded'). The sender gets a confirmation.
//
// Data (Firestore):
//   apps/reporting-hours/users/{uid}/mail/plan2    ← written by the app: { enabled, email, sendTime, days: {date: [item]}, version }
//                                         (mail/plan — older app versions; used only while there is no plan2)
//   apps/reporting-hours/users/{uid}/mail/sent     ← { sent: { "<courseId>|<date>": code } }
//   apps/reporting-hours/users/{uid}/mailInbox/{id} ← record of each accepted reply (status 'recorded', reportId)
//   apps/reporting-hours/users/{uid}/kv/…          ← the app's synced data; the reply is written here
//   apps/reporting-hours/mailCodes/{code}          ← server only (no client rule matches)
//
//   taxSend   (callable) — sends the user's tax-coordination form (Cloud Storage) as an attachment to the payroll
//             address saved for that workplace, Cc the user, Reply-To the user (spec §3). Recipients come only from
//             the saved workplace. Daily limit per user in apps/reporting-hours/taxQuota/{uid} (server only).
//             The app marks the year "sent" after a successful call.
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import {
  MAILBOX,
  codeFromAddresses,
  confirmationMail,
  makeCode,
  parseReply,
  rejectionMail,
  reminderMail,
  replyAddress,
  senderOk,
} from './mailParse.mjs';
import { KV, LEGACY_PLAN_DOC, PLAN_DOC, choosePlans, liveCourseIds, offSessionKeys, parseJSON, recordReply } from './mailRecord.mjs';
import { earlySendMail, lateAddFor, lateChoice, lateNote, lockFor, lockedLines, lockedMail, payPeriod } from './latePeriod.mjs';
import { attachmentName, nextQuota, ownTaxPath, taxMail, validYear } from './taxMail.mjs';

initializeApp();
const db = getFirestore();
const GMAIL_APP_PASSWORD = defineSecret('GMAIL_APP_PASSWORD');
const APP = 'apps/reporting-hours';
const TZ = 'Asia/Jerusalem';
const CODE_DAYS = 7;

/** Local date and time in Israel: { date: 'YYYY-MM-DD', time: 'HH:MM' } */
function nowLocal(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}

function transport() {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true,
    auth: { user: MAILBOX, pass: GMAIL_APP_PASSWORD.value() },
  });
}

/** A synced kv value of the user (parsed JSON; fallback when missing / unreadable). */
async function kvValue(uid, name, fallback) {
  const snap = await db.doc(`${APP}/users/${uid}/kv/${KV[name]}`).get();
  return parseJSON(snap.get('v'), fallback);
}

const EARLY_WINDOW_MS = 2 * 86_400_000;

/**
 * A payroll report marked sent in the last 2 days while sessions of its period are still unreported (the plan's
 * items, minus what was reported since) → one mail per report and send (mail/early: { "<wid>|<start>|<sentAt>": at }).
 */
async function earlySendNotices(uid, plan, date, mailerRef) {
  const payroll = await kvValue(uid, 'payroll', {});
  const now = Date.now();
  const fresh = Object.entries(payroll && typeof payroll === 'object' ? payroll : {}).filter(
    ([, st]) => st?.sentAt && !st.paidAt && now - st.sentAt < EARLY_WINDOW_MS,
  );
  if (!fresh.length) return;
  const earlyRef = db.doc(`${APP}/users/${uid}/mail/early`);
  const done = (await earlyRef.get()).get('done') ?? {};
  const todo = fresh.filter(([key, st]) => !done[`${key}|${st.sentAt}`]);
  if (!todo.length) return;
  const workplaces = await kvValue(uid, 'workplaces', []);
  const reported = await reportedKeys(uid);
  const off = offSessionKeys(await kvValue(uid, 'sessions', []));
  for (const [key, st] of todo) {
    const [wid, start] = key.split('|');
    const w = (Array.isArray(workplaces) ? workplaces : []).find(x => x?.id === wid);
    const mark = { [`${key}|${st.sentAt}`]: now };
    if (!w) {
      await earlyRef.set({ done: mark }, { merge: true });
      continue;
    }
    const period = payPeriod(w.payday ?? 1, start);
    const items = Object.entries(plan.days ?? {})
      .filter(([d]) => d >= period.start && d <= period.end && d >= date)
      .flatMap(([d, list]) => (list ?? []).map(i => ({ ...i, date: d })))
      .filter(i => i.workplaceId === wid && !reported.has(`${i.courseId}|${i.date}`) && !off.has(`${i.courseId}|${i.date}`))
      .sort((a, b) => a.date.localeCompare(b.date) || String(a.start).localeCompare(String(b.start)));
    if (items.length) {
      const m = earlySendMail(w, period, items, date);
      mailerRef.m ??= transport();
      await mailerRef.m.sendMail({ from: { name: 'דיווח שעות', address: MAILBOX }, to: plan.email, subject: m.subject, text: m.text });
      logger.info('early-send notice', { uid, key, count: items.length });
    }
    await earlyRef.set({ done: mark }, { merge: true });
  }
}

/** The user's reports (synced kv doc) — to skip sessions that were already reported. */
async function reportedKeys(uid) {
  const snap = await db.doc(`${APP}/users/${uid}/kv/reports~v1`).get();
  const out = new Set();
  try {
    for (const r of JSON.parse(snap.get('v') || '[]')) if (r.courseId) out.add(`${r.courseId}|${r.date}`);
  } catch { /* unreadable — treat as none */ }
  return out;
}

export const mailSend = onSchedule(
  { schedule: 'every 15 minutes', timeZone: TZ, secrets: [GMAIL_APP_PASSWORD], retryCount: 0 },
  async () => {
    const { date, time } = nowLocal();
    const snaps = await db.collectionGroup('mail').get();
    const plans = choosePlans(
      snaps.docs
        .filter(d => (d.id === PLAN_DOC || d.id === LEGACY_PLAN_DOC) && d.ref.path.startsWith(`${APP}/users/`))
        .map(d => ({ uid: d.ref.parent.parent.id, id: d.id, data: d.data() })),
    );
    const mailerRef = { m: null };
    for (const [uid, plan] of plans) {
      if (!plan.enabled || !plan.email) continue;
      try {
        await earlySendNotices(uid, plan, date, mailerRef);
      } catch (e) {
        logger.error('early-send notice failed', { uid, error: String(e) });
      }
      if (time < (plan.sendTime || '21:00')) continue;
      const items = plan.days?.[date] ?? [];
      if (!items.length) continue;
      const sentRef = db.doc(`${APP}/users/${uid}/mail/sent`);
      const sent = (await sentRef.get()).get('sent') ?? {};
      const reported = await reportedKeys(uid);
      // canceled / removed / moved since the app wrote the plan — no reminder
      const off = offSessionKeys(await kvValue(uid, 'sessions', []));
      // a course deleted / trashed since the plan was written — no reminder
      const live = liveCourseIds(await kvValue(uid, 'courses', []));
      // a session whose payroll report was already sent — the reminder says so and lists the choices
      const lockData = { workplaces: await kvValue(uid, 'workplaces', []), payroll: await kvValue(uid, 'payroll', {}) };
      for (const item of items) {
        const key = `${item.courseId}|${date}`;
        if (sent[key] || reported.has(key)) continue;
        if (off.has(key) || (live && !live.has(item.courseId))) {
          logger.info('reminder skipped — session not taking place', { uid, key });
          continue;
        }
        const code = makeCode();
        await db.doc(`${APP}/mailCodes/${code}`).set({
          uid, email: plan.email.toLowerCase(), date, item, used: false,
          expires: Date.now() + CODE_DAYS * 86_400_000, created: Date.now(),
        });
        const lock = lockFor(lockData, item.workplaceId, date, date);
        const m = reminderMail(item, date, code, lock ? lockedLines(lock, item) : null);
        mailerRef.m ??= transport();
        await mailerRef.m.sendMail({
          from: { name: 'דיווח שעות', address: MAILBOX }, to: plan.email, replyTo: replyAddress(code),
          subject: m.subject, text: m.text,
        });
        await sentRef.set({ sent: { [key]: code } }, { merge: true });
        logger.info('reminder sent', { uid, key });
      }
    }
  },
);

export const mailPoll = onSchedule(
  { schedule: 'every 5 minutes', timeZone: TZ, secrets: [GMAIL_APP_PASSWORD], retryCount: 0 },
  async () => {
    const client = new ImapFlow({
      host: 'imap.gmail.com', port: 993, secure: true, logger: false,
      auth: { user: MAILBOX, pass: GMAIL_APP_PASSWORD.value() },
    });
    await client.connect();
    const mailer = transport();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ seen: false }, { uid: true });
      for (const msgUid of uids || []) {
        const msg = await client.fetchOne(String(msgUid), { source: true }, { uid: true });
        try {
          await handleReply(await simpleParser(msg.source), mailer);
        } catch (e) {
          logger.error('reply failed', { msgUid, error: String(e) });
        }
        await client.messageFlagsAdd(String(msgUid), ['\\Seen'], { uid: true });
      }
    } finally {
      lock.release();
      await client.logout();
    }
  },
);

function header(parsed, name) {
  const v = parsed.headers.get(name);
  if (v == null) return [];
  return (Array.isArray(v) ? v : [v]).map(x => (typeof x === 'string' ? x : x?.text ?? x?.value?.[0]?.address ?? ''));
}

async function handleReply(parsed, mailer) {
  const from = parsed.from?.value?.[0]?.address?.toLowerCase() ?? '';
  if (!from || from === MAILBOX) return;
  const recipients = [
    ...(parsed.to?.value ?? []).map(a => a.address),
    ...(parsed.cc?.value ?? []).map(a => a.address),
    ...header(parsed, 'delivered-to'),
    ...header(parsed, 'x-original-to'),
  ];
  const reply = async (m, code) =>
    mailer.sendMail({
      from: { name: 'דיווח שעות', address: MAILBOX }, to: from,
      replyTo: code ? replyAddress(code) : undefined,
      subject: m.subject, text: m.text,
      inReplyTo: parsed.messageId, references: parsed.messageId,
    });

  const code = codeFromAddresses(recipients);
  const codeRef = code ? db.doc(`${APP}/mailCodes/${code}`) : null;
  const c = codeRef ? (await codeRef.get()).data() : null;
  if (!c || c.used || c.expires < Date.now()) {
    logger.warn('reply rejected: code', { from, code });
    // Answer only the user themselves (a used / expired code); anything else (spam, strangers) — silence.
    if (c && c.email === from) await reply(rejectionMail('code'));
    return;
  }
  const authResults = header(parsed, 'authentication-results').join('; ');
  if (!senderOk(from, c.email, authResults)) {
    // Not the user — no answer to a stranger beyond silence; just log it.
    logger.warn('reply rejected: sender', { from, code });
    return;
  }
  const text = (parsed.text || '').slice(0, 4000);
  const result = parseReply(text, c.item);
  if (result.kind === 'unknown') {
    await reply(rejectionMail('unknown'), code);
    return;
  }
  const receivedAt = Date.now();
  const today = nowLocal().date;
  let blocked = null;
  let late = null;
  await db.runTransaction(async tx => {
    blocked = null;
    late = null;
    const fresh = await tx.get(codeRef);
    if (fresh.get('used')) throw new Error('code already used');
    // The user's synced data (reads first — a transaction writes only after all its reads).
    const kvRef = id => db.doc(`${APP}/users/${c.uid}/kv/${id}`);
    const names = ['reports', 'sessions', 'accumulated', 'workplaces', 'payBasis', 'leftoverMode', 'payroll'];
    const snaps = await Promise.all(names.map(n => tx.get(kvRef(KV[n]))));
    const data = Object.fromEntries(names.map((n, i) => [n, parseJSON(snaps[i].get('v'), undefined)]));
    // The day's payroll report was already sent: a report needs the user's choice (carry / manual) — without it
    // nothing is recorded and the code stays usable (latePeriod.mjs). A cancellation needs no choice.
    const lock = result.kind === 'canceled' ? null : lockFor(data, c.item.workplaceId, c.date, today);
    let lateAdd = null;
    if (lock) {
      const choice = lateChoice(text);
      if (!choice) {
        blocked = lock;
        tx.create(db.collection(`${APP}/users/${c.uid}/mailInbox`).doc(), {
          code, courseId: c.item.courseId, workplaceId: c.item.workplaceId, date: c.date,
          ...result, text, from, receivedAt, status: 'blocked', created: FieldValue.serverTimestamp(),
        });
        return;
      }
      lateAdd = lateAddFor(choice, lock, receivedAt);
      late = { lateAdd, lock };
    }
    const { changes, reportId, skipped } = recordReply(data, {
      ...(lateAdd ? { lateAdd } : {}),
      ...result, courseId: c.item.courseId, courseName: c.item.courseName, workplaceId: c.item.workplaceId,
      date: c.date, text, receivedAt,
    }, receivedAt);
    for (const [name, value] of Object.entries(changes)) {
      tx.set(kvRef(KV[name]), { v: JSON.stringify(value), updated: receivedAt });
    }
    tx.update(codeRef, { used: true, usedAt: receivedAt });
    tx.create(db.collection(`${APP}/users/${c.uid}/mailInbox`).doc(), {
      code, courseId: c.item.courseId, workplaceId: c.item.workplaceId, date: c.date,
      ...result, text, from, receivedAt, status: skipped ? 'skipped' : 'recorded',
      ...(reportId ? { reportId } : {}), created: FieldValue.serverTimestamp(),
    });
  });
  if (blocked) {
    // Reply-To keeps the same code — answering this mail with a choice records the report.
    await reply(lockedMail(c.item, c.date, blocked), code);
    logger.info('reply blocked: report already sent', { uid: c.uid, code });
    return;
  }
  await reply(confirmationMail(result, c.item, c.date, late ? lateNote(late.lateAdd, late.lock) : null));
  logger.info('reply recorded', { uid: c.uid, code, kind: result.kind });
}

const BUCKET = 'malka-apps.firebasestorage.app';
const TAX_FILE_MAX = 10 * 1024 * 1024;

export const taxSend = onCall(
  { secrets: [GMAIL_APP_PASSWORD], timeoutSeconds: 60, memory: '512MiB' },
  async request => {
    const auth = request.auth;
    if (!auth || auth.token?.firebase?.sign_in_provider === 'anonymous') {
      throw new HttpsError('unauthenticated', 'signedOut');
    }
    const uid = auth.uid;
    const { workplaceId, year } = request.data ?? {};
    if (typeof workplaceId !== 'string' || !workplaceId || workplaceId.length > 100 || !validYear(year)) {
      throw new HttpsError('invalid-argument', 'bad');
    }
    // The workplace and the file — from the user's own synced data only.
    const kv = await db.doc(`${APP}/users/${uid}/kv/${KV.workplaces}`).get();
    const list = parseJSON(kv.get('v'), []);
    const w = (Array.isArray(list) ? list : []).find(x => x?.id === workplaceId);
    if (!w) throw new HttpsError('not-found', 'workplace');
    const file = w.taxFiles?.[year];
    if (!file || !ownTaxPath(file.path, 'reporting-hours', uid)) throw new HttpsError('not-found', 'file');
    const email = auth.token.email_verified === false ? '' : auth.token.email;
    const m = taxMail(w, year, { name: auth.token.name, email });
    if (m.error) throw new HttpsError('failed-precondition', m.error);

    const obj = getStorage().bucket(BUCKET).file(file.path);
    const [exists] = await obj.exists();
    if (!exists) throw new HttpsError('not-found', 'file');
    const [meta] = await obj.getMetadata();
    if (Number(meta.size) > TAX_FILE_MAX) throw new HttpsError('failed-precondition', 'tooBig');
    const [content] = await obj.download();

    const quotaRef = db.doc(`${APP}/taxQuota/${uid}`);
    const { date } = nowLocal();
    await db.runTransaction(async tx => {
      const q = nextQuota((await tx.get(quotaRef)).data(), date);
      if (!q.ok) throw new HttpsError('resource-exhausted', 'quota');
      tx.set(quotaRef, q.value);
    });

    const ext = /\.([a-z0-9]{2,5})$/i.exec(file.path)?.[1] ?? 'pdf';
    try {
      await transport().sendMail({
        from: { name: m.fromName, address: MAILBOX },
        to: m.to, cc: m.cc, replyTo: m.replyTo,
        subject: m.subject, text: m.text,
        attachments: [{ filename: attachmentName(file.name, year, ext), content, contentType: file.contentType || meta.contentType }],
      });
    } catch (e) {
      logger.error('tax send failed', { uid, workplaceId, year, error: String(e) });
      throw new HttpsError('unavailable', 'send');
    }
    await db.collection(`${APP}/users/${uid}/taxSends`).add({
      workplaceId, year, to: m.to, cc: m.cc, path: file.path, sentAt: Date.now(), created: FieldValue.serverTimestamp(),
    });
    logger.info('tax form sent', { uid, workplaceId, year });
    return { ok: true, to: m.to, cc: m.cc, date };
  },
);
