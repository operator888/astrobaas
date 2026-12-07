#!/usr/bin/env node
/**
 * Password policy enforcement (lib/password-policy.ts, lib/password-change.ts
 * and every path that sets a staff password).
 *
 * What is proved, and how:
 *
 *  - A: the plan's six acceptance checks, each as its own named assertion, on
 *    the pure rules AND (A3/A6) through the real routes on every driver.
 *  - P: the pure rules — normalising, validating a patch, the stem rule, code
 *    point length, the strength estimate, the lazily built common list.
 *  - S: per driver (lowdb, libsql, relational), each in its own child process
 *    and database: create / self change / admin change / reset link, the
 *    history (hashes only, capped, never mutated by a refused change — the
 *    lowdb live-object trap), the policy route and its audit trail, the
 *    generic settings route refusing the key, the check route (auth, no reuse
 *    oracle), fail-safe reading of a corrupted stored policy.
 *  - C: the two shell scripts apply the same policy, reuse included.
 *  - W: source scans — every password SETTER goes through the one helper, so
 *    a new route that hashes a password itself fails here (call-site sweep).
 *
 * Run with:  node tests/password-policy.test.mjs
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadTs, readRepo } from './lib/load.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- child --- */

async function child(M) {
  const { LocalDB } = M;
  await LocalDB.init();
  const out = {};
  const admins = (await LocalDB.getUsers()).filter((u) => u.role === 'admin');
  const admin = { id: admins[0].id, role: 'admin' };

  const call = async (fn, { user = admin, url = 'http://localhost/api/x', method = 'POST', body, locals: extra = {}, cookies } = {}) => {
    const res = await fn({
      cookies,
      params: {}, url: new URL(url), locals: { user, ip: '203.0.113.9', ...extra },
      request: new Request(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, codes: json?.error?.details?.problems?.map((p) => p.code) ?? null, message: json?.error?.message ?? null };
  };
  const stored = async (id) => JSON.parse(JSON.stringify(await LocalDB.getUser(id)));

  /* ---- create ---- */
  {
    const weak = await call(M.createUser, { body: { name: 'Weak', email: 'weak@example.com', role: 'author', password: 'abc123' } });
    const withEmail = await call(M.createUser, { body: { name: 'Store', email: 'admin@store.com', role: 'author', password: 'admin@store.com' } });
    const good = await call(M.createUser, { body: { name: 'Alice', email: 'alice@example.com', role: 'author', password: 'P0 correct horse battery' } });
    const after = good.json?.data?.id ? await stored(good.json.data.id) : null;
    out.create = {
      weak: [weak.status, weak.codes, weak.message],
      withEmail: [withEmail.status, withEmail.codes, withEmail.message],
      weakNotCreated: !(await LocalDB.getUserByEmail('weak@example.com')),
      good: good.status,
      responseLeaks: ['password_hash', 'password_salt', 'password_history'].filter((k) => good.json?.data && k in good.json.data),
      storedHistory: after?.password_history,
      changedAt: typeof after?.password_changed_at === 'string',
    };
    out.aliceId = good.json?.data?.id;
  }
  const alice = { id: out.aliceId, role: 'author' };

  /* ---- composition switch through the policy route ---- */
  {
    const on = await call(M.patchPolicy, { method: 'PATCH', body: { require_special: true } });
    const noSpecial = await call(M.createUser, { body: { name: 'Bob', email: 'bob@example.com', role: 'author', password: 'Abc123456789' } });
    const off = await call(M.patchPolicy, { method: 'PATCH', body: { require_special: false } });
    const nowOk = await call(M.createUser, { body: { name: 'Bob', email: 'bob@example.com', role: 'author', password: 'Abc123456789' } });
    out.composition = { on: on.status, noSpecial: [noSpecial.status, noSpecial.codes], off: off.status, nowOk: nowOk.status };
  }

  /* ---- self change: history of five (A3, A6) ---- */
  {
    const P = ['P0 correct horse battery', 'P1 correct horse battery', 'P2 correct horse battery',
      'P3 correct horse battery', 'P4 correct horse battery', 'P5 correct horse battery'];
    const change = (pw, user = alice) => call(M.updateUser, { user, body: { id: alice.id, password: pw } });
    const steps = [];
    for (const pw of P.slice(1, 5)) steps.push((await change(pw)).status);
    const before = await stored(alice.id);
    // P0 is among the last five (P4 current, P3..P0 remembered).
    const reuseP0 = await change(P[0]);
    const reuseCurrent = await change(P[4]);
    const afterRefusal = await stored(alice.id);
    const fifth = await change(P[5]);
    const afterFifth = await stored(alice.id);
    // Five changes later P0 has rotated out.
    const p0Again = await change(P[0]);
    const finalUser = await stored(alice.id);
    out.history = {
      steps,
      reuseP0: [reuseP0.status, reuseP0.codes, reuseP0.message],
      reuseCurrent: [reuseCurrent.status, reuseCurrent.codes],
      refusalChangedNothing: JSON.stringify(before) === JSON.stringify(afterRefusal),
      historyLenBefore: before.password_history?.length,
      historyLenAfterFifth: afterFifth.password_history?.length,
      fifth: fifth.status,
      p0Again: p0Again.status,
      finalVerifies: await M.verifyPassword(P[0], finalUser.password_hash, finalUser.password_salt),
      plaintextStored: P.some((pw) => JSON.stringify(finalUser).includes(pw)),
      historyShape: (finalUser.password_history ?? []).every((e) => typeof e.hash === 'string' && typeof e.salt === 'string' && typeof e.set_at === 'string' && Object.keys(e).length === 3),
    };
    out.aliceCurrent = P[0];
    out.aliceRecent = P[5];
  }

  /* ---- an admin setting someone else's password: no reuse oracle ---- */
  {
    const adminSetsRecent = await call(M.updateUser, { body: { id: alice.id, password: out.aliceRecent } });
    const adminWeak = await call(M.updateUser, { body: { id: alice.id, password: 'password' } });
    // The admin's choice entered the history: the owner cannot go back to P0.
    const ownerBack = await call(M.updateUser, { user: alice, body: { id: alice.id, password: out.aliceCurrent } });
    out.adminSet = { recent: adminSetsRecent.status, weak: [adminWeak.status, adminWeak.codes], ownerBack: [ownerBack.status, ownerBack.codes] };
    out.aliceCurrent = out.aliceRecent;
  }

  /* ---- the reset link ---- */
  {
    const u = await LocalDB.getUser(alice.id);
    const token = M.makeResetToken(u);
    const recent = await call(M.resetPassword, { user: null, body: { token, password: out.aliceCurrent } });
    const weak = await call(M.resetPassword, { user: null, body: { token, password: '123456' } });
    const badTokenWeak = await call(M.resetPassword, { user: null, body: { token: 'nope.nope', password: '123456' } });
    const before = await stored(alice.id);
    const good = await call(M.resetPassword, { user: null, body: { token, password: 'Reset passphrase 2026 ok' } });
    const after = await stored(alice.id);
    out.reset = {
      recent: [recent.status, recent.codes], weak: [weak.status, weak.codes],
      badTokenWeak: [badTokenWeak.status, badTokenWeak.codes],
      good: good.status,
      historyGrew: after.password_history?.[0]?.hash === before.password_hash,
      verifies: await M.verifyPassword('Reset passphrase 2026 ok', after.password_hash, after.password_salt),
    };
  }

  /* ---- the policy route ---- */
  {
    const nonAdmin = await call(M.patchPolicy, { method: 'PATCH', user: alice, body: { min_length: 20 } });
    const nonAdminGet = await call(M.getPolicy, { method: 'GET', user: alice });
    const tooLow = await call(M.patchPolicy, { method: 'PATCH', body: { min_length: 6 } });
    const unknown = await call(M.patchPolicy, { method: 'PATCH', body: { min_lenght: 20 } });
    const notBool = await call(M.patchPolicy, { method: 'PATCH', body: { require_numbers: 'true' } });
    const ok = await call(M.patchPolicy, { method: 'PATCH', body: { min_length: 16 } });
    const get = await call(M.getPolicy, { method: 'GET' });
    const generic = await call(M.updateSettings, { body: { password_policy: { min_length: 8 } } });
    const afterGeneric = await call(M.getPolicy, { method: 'GET' });
    // Tightening is not retroactive: Alice's stored password still verifies.
    const a = await stored(alice.id);
    const stillWorks = await M.verifyPassword('Reset passphrase 2026 ok', a.password_hash, a.password_salt);
    const shortNow = await call(M.updateUser, { user: alice, body: { id: alice.id, password: 'fourteen chars' } });
    await sleep(250);
    const audits = await LocalDB.getAuditEvents({ action: 'settings.password_policy.update' });
    const last = audits.find((e) => e.metadata?.changed?.includes('min_length') && e.metadata?.after?.min_length === 16);
    out.policyRoute = {
      nonAdmin: nonAdmin.status, nonAdminGet: nonAdminGet.status,
      tooLow: tooLow.status, unknown: [unknown.status, unknown.message], notBool: notBool.status,
      ok: ok.status, getMin: get.json?.data?.policy?.min_length, defaults: get.json?.data?.defaults?.min_length,
      generic: [generic.status, generic.message], afterGenericMin: afterGeneric.json?.data?.policy?.min_length,
      stillWorks, shortNow: [shortNow.status, shortNow.codes],
      audit: last ? { actor: last.actor, before: last.metadata.before.min_length, after: last.metadata.after.min_length } : null,
    };
    await call(M.patchPolicy, { method: 'PATCH', body: { min_length: 12 } });
  }

  /* ---- B1: reuse is answered ONLY for an otherwise-acceptable password ---- */
  {
    // Dana's real password is 10 characters — legal when it was set (min 8),
    // too short under today's 12. Guessing it must NOT come back "reused".
    await call(M.patchPolicy, { method: 'PATCH', body: { min_length: 8 } });
    const mk = await call(M.createUser, { body: { name: 'Dana', email: 'dana@example.com', role: 'author', password: 'tr0ub4dor9' } });
    const dana = { id: mk.json?.data?.id, role: 'author' };
    await call(M.patchPolicy, { method: 'PATCH', body: { min_length: 12 } });
    const shortReused = await call(M.updateUser, { user: dana, body: { id: dana.id, password: 'tr0ub4dor9' } });
    const shortOther = await call(M.updateUser, { user: dana, body: { id: dana.id, password: 'xk3pq9zz1m' } });
    const token = M.makeResetToken(await LocalDB.getUser(dana.id));
    const resetShortReused = await call(M.resetPassword, { user: null, body: { token, password: 'tr0ub4dor9' } });
    out.b1 = {
      created: mk.status,
      shortReused: [shortReused.status, shortReused.codes],
      shortOther: [shortOther.status, shortOther.codes],
      resetShortReused: [resetShortReused.status, resetShortReused.codes],
    };
  }

  /* ---- B1: a switched ("switch user") session cannot change the password ---- */
  {
    const before = await stored(alice.id);
    const sw = await call(M.updateUser, { user: alice, locals: { switchedBy: admin.id }, body: { id: alice.id, password: 'a brand new passphrase 42' } });
    const swName = await call(M.updateUser, { user: alice, locals: { switchedBy: admin.id }, body: { id: alice.id, name: 'Alice A.' } });
    const after = await stored(alice.id);
    const signed = M.verifySession(M.signSession({ uid: alice.id, role: 'author', sv: 0, act: admin.id }));
    const plain = M.verifySession(M.signSession({ uid: alice.id, role: 'author', sv: 0 }));
    out.switched = {
      status: sw.status, message: sw.message, unchanged: before.password_hash === after.password_hash,
      otherFieldsStillEditable: swName.status,
      act: signed?.act ?? null, plainAct: plain?.act ?? null,
    };
  }

  /* ---- B1: a pre-deploy switched token (no `act`) is caught by the switch-back cookie ---- */
  {
    const a = await LocalDB.getUser(alice.id);
    const adm = await LocalDB.getUser(admin.id);
    const back = M.signSwitchBack(admin.id, adm.session_version ?? 0, alice.id);
    const jar = { get: (name) => (name === 'astrobaas_switch' ? { value: back } : undefined) };
    const legacy = await call(M.updateUser, { user: alice, cookies: jar, body: { id: alice.id, password: 'legacy switched passphrase 7' } });
    // The same cookie naming SOMEONE ELSE as the acting session is not a switch of this one.
    const otherBack = M.signSwitchBack(admin.id, adm.session_version ?? 0, 'someone-else');
    const jar2 = { get: (name) => (name === 'astrobaas_switch' ? { value: otherBack } : undefined) };
    const unrelated = await call(M.updateUser, { user: alice, cookies: jar2, body: { id: alice.id, name: 'Alice' } });
    const after = await LocalDB.getUser(alice.id);
    out.legacySwitch = { status: legacy.status, unchanged: after.password_hash === a.password_hash, unrelated: unrelated.status };
  }

  /* ---- 409: the password changed between the route's read and its write ---- */
  {
    const mk = await call(M.createUser, { body: { name: 'Gus', email: 'gus@example.com', role: 'author', password: 'G0 slow river morning' } });
    const gus = { id: mk.json?.data?.id, role: 'author' };
    const before = await LocalDB.getUser(gus.id);
    const sv0 = before.session_version ?? 0;
    // Fire the interfering change from inside the policy lookup, which the
    // route performs AFTER reading the account and BEFORE re-reading it.
    const original = LocalDB.getSetting;
    let fired = false;
    LocalDB.getSetting = async function (key) {
      if (key === 'password_policy' && !fired) {
        fired = true;
        const h = await M.hashPassword('interfering passphrase 99');
        await LocalDB.updateUser(gus.id, { password_hash: h.hash, password_salt: h.salt, session_version: sv0 + 1 });
      }
      return original.apply(this, arguments);
    };
    let raced;
    try {
      raced = await call(M.updateUser, { user: gus, body: { id: gus.id, password: 'G1 quiet valley evening' } });
    } finally {
      LocalDB.getSetting = original;
    }
    const mid = await LocalDB.getUser(gus.id);
    const midJson = JSON.parse(JSON.stringify(mid));
    const retry = await call(M.updateUser, { user: gus, body: { id: gus.id, password: 'G1 quiet valley evening' } });
    const end = await LocalDB.getUser(gus.id);
    out.race = {
      fired, status: raced.status,
      interferingKept: await M.verifyPassword('interfering passphrase 99', midJson.password_hash, midJson.password_salt),
      retry: retry.status,
      // Bumped from the record as it is NOW (sv0+1), not the stale read (sv0).
      sv: [sv0, midJson.session_version, end.session_version],
      historyHasInterfering: (end.password_history ?? []).some((e) => e.hash === midJson.password_hash),
    };
  }

  /* ---- R2: a session revocation between read and write is not undone ---- */
  {
    const mk = await call(M.createUser, { body: { name: 'Hal', email: 'hal@example.com', role: 'author', password: 'H0 amber signal winter' } });
    const hal = { id: mk.json?.data?.id, role: 'author' };
    const sv0 = (await LocalDB.getUser(hal.id)).session_version ?? 0;
    const original = LocalDB.getSetting;
    let fired = false;
    LocalDB.getSetting = async function (key) {
      if (key === 'password_policy' && !fired) {
        fired = true;
        // "Sign out everywhere" (or a role change) lands mid-request: the
        // password is untouched, so there is no 409, but the bump must stand.
        await LocalDB.updateUser(hal.id, { session_version: sv0 + 1 });
      }
      return original.apply(this, arguments);
    };
    let res;
    try {
      res = await call(M.updateUser, { user: hal, body: { id: hal.id, password: 'H1 velvet compass dawn' } });
    } finally {
      LocalDB.getSetting = original;
    }
    out.revokeRace = { fired, status: res.status, sv: [sv0, (await LocalDB.getUser(hal.id)).session_version] };
  }

  /* ---- B1: reuse checks are budgeted per account ---- */
  {
    const prevLimit = process.env.PASSWORD_REUSE_CHECK_LIMIT;
    process.env.PASSWORD_REUSE_CHECK_LIMIT = '5';
    const mk = await call(M.createUser, { body: { name: 'Erin', email: 'erin@example.com', role: 'author', password: 'E0 lantern harbour field' } });
    const erin = { id: mk.json?.data?.id, role: 'author' };
    const codes = [];
    for (let i = 0; i < 6; i += 1) codes.push((await call(M.updateUser, { user: erin, body: { id: erin.id, password: 'E0 lantern harbour field' } })).codes);
    const fresh = await call(M.updateUser, { user: erin, body: { id: erin.id, password: 'E1 completely different words' } });

    // PARALLEL: eight guesses at once on a fresh account. With the count read
    // before the (slow) hash and written after, all eight saw the same count
    // and all eight were answered. The slot is claimed first now.
    const mk2 = await call(M.createUser, { body: { name: 'Fay', email: 'fay@example.com', role: 'author', password: 'F0 copper meadow tide' } });
    const fay = { id: mk2.json?.data?.id, role: 'author' };
    const par = await Promise.all(Array.from({ length: 8 }, () =>
      call(M.updateUser, { user: fay, body: { id: fay.id, password: 'F0 copper meadow tide' } })));
    if (prevLimit === undefined) delete process.env.PASSWORD_REUSE_CHECK_LIMIT;
    else process.env.PASSWORD_REUSE_CHECK_LIMIT = prevLimit;
    out.throttle = {
      codes, fresh: [fresh.status, fresh.codes],
      parallel: par.map((r) => (r.codes ?? []).join(',')),
    };
  }

  /* ---- the check route ---- */
  {
    const anon = await call(M.passwordCheck, { user: null, body: { password: 'x' } });
    const weak = await call(M.passwordCheck, { user: alice, body: { password: 'alice-letmein' } });
    // A password Alice used recently, which meets every other rule: the check
    // route must NOT say "reused" — that would be an oracle on her history.
    const recentButFine = await call(M.passwordCheck, { user: alice, body: { password: out.aliceCurrent } });
    const strong = await call(M.passwordCheck, { user: alice, body: { password: 'vellum tractor quietly 1987 orbit' } });
    const adminOther = await call(M.passwordCheck, { body: { password: 'alice-is-the-best-1', user_id: alice.id } });
    const adminNew = await call(M.passwordCheck, { body: { password: 'zoe.k@example.org!!', email: 'zoe.k@example.org' } });
    const authorOther = await call(M.passwordCheck, { user: alice, body: { password: 'admin-something-long', user_id: admin.id } });
    out.check = {
      anon: anon.status,
      weak: [weak.status, weak.json?.data?.ok, weak.json?.data?.problems?.map((p) => p.code), weak.json?.data?.strength?.score],
      recentButFine: [recentButFine.json?.data?.ok, recentButFine.json?.data?.problems?.map((p) => p.code)],
      strong: [strong.json?.data?.ok, strong.json?.data?.strength?.score],
      adminOther: adminOther.json?.data?.problems?.map((p) => p.code),
      adminNew: adminNew.json?.data?.problems?.map((p) => p.code),
      // An author's user_id is ignored: checked against their OWN email.
      authorOther: authorOther.json?.data?.problems?.map((p) => p.code),
    };
  }

  /* ---- history_count 0 turns reuse off and keeps no hashes ---- */
  {
    await call(M.patchPolicy, { method: 'PATCH', body: { history_count: 0 } });
    const same = await call(M.updateUser, { user: alice, body: { id: alice.id, password: 'Reset passphrase 2026 ok' } });
    const a = await stored(alice.id);
    out.historyOff = { same: same.status, history: a.password_history };
    await call(M.patchPolicy, { method: 'PATCH', body: { history_count: 5 } });
  }

  /* ---- a corrupted stored policy reads as the defaults, never as "off" ---- */
  {
    await LocalDB.updateSetting('password_policy', { min_length: 3, history_count: 'x', common_passwords_check: 'no' });
    const p = await M.loadPasswordPolicy();
    const weak = await call(M.updateUser, { user: alice, body: { id: alice.id, password: 'abc' } });
    out.corrupt = { min: p.min_length, history: p.history_count, common: p.common_passwords_check, weak: [weak.status, weak.codes] };
    await LocalDB.updateSetting('password_policy', null);
  }

  /* ---- what leaves the server ---- */
  {
    const list = await call(M.getUsers, { method: 'GET', url: 'http://localhost/api/users/get' });
    const rows = list.json?.data ?? [];
    await sleep(250);
    // Exact action: `auth.password_change.refused` shares the prefix.
    const changes = (await LocalDB.getAuditEvents({ action: 'auth.password_change' })).filter((e) => e.action === 'auth.password_change');
    const refused = await LocalDB.getAuditEvents({ action: 'auth.password_change.refused' });
    const resets = await LocalDB.getAuditEvents({ action: 'auth.password_reset' });
    const a = await stored(alice.id);
    const secrets = [a.password_hash, ...(a.password_history ?? []).map((e) => e.hash), 'correct horse battery', 'Reset passphrase'];
    const blob = JSON.stringify([...changes, ...resets, ...refused]);
    out.leaks = {
      listed: rows.length > 0,
      listLeaks: rows.some((r) => 'password_history' in r || 'password_hash' in r),
      vias: [...new Set(changes.map((e) => e.metadata?.via))].sort(),
      resets: resets.length,
      auditLeaks: secrets.filter((s) => s && blob.includes(s)).length,
      refusedVias: [...new Set(refused.map((e) => e.metadata?.via))].sort(),
      refusedReused: refused.filter((e) => e.metadata?.problems?.includes('reused')).length,
      refusedSwitched: refused.filter((e) => e.metadata?.via === 'switched').map((e) => e.actor),
      refusedLeaks: ['tr0ub4dor9', 'E0 lantern', 'brand new passphrase', 'abc123'].filter((x) => JSON.stringify(refused).includes(x)).length,
    };
    out.adminId = admin.id;
  }
  return out;
}

if (process.env.PWPOL_CHILD) {
  const M = await loadTs('tests/fixtures/password-policy-entry.ts', 'pwpol');
  const result = await child(M);
  console.log('__RESULT__' + JSON.stringify(result));
  process.exit(0);
}

/* --------------------------------------------------------------- parent --- */
let pass = 0;
let fail = 0;
const check = (n, c, detail) => { if (c) pass++; else { fail++; console.error(`✗ ${n}${detail !== undefined ? `  — got ${JSON.stringify(detail)}` : ''}`); } };
const j = JSON.stringify;
const same = (a, b) => j(a) === j(b);

/* ---- A + P: the pure rules ---- */
{
  const M = await loadTs('src/lib/password-policy-node.ts', 'pwpolpure');
  const C = await loadTs('src/lib/common-passwords.ts', 'pwpolcommon');
  check('P0: the common list is NOT built at import (lazy)', C.commonPasswordsLoaded() === false);
  const D = M.normalisePasswordPolicy(null);
  const run = (pw, policy = D, ctx = {}) => M.checkPasswordAgainstPolicy(pw, policy, ctx, M.isCommonPassword);
  const codes = (r) => r.map((p) => p.code);
  const msg = (r, code) => r.find((p) => p.code === code)?.message ?? '';

  // The plan's acceptance checks.
  const a1 = run('abc123', { ...D, min_length: 12 });
  check("A1: min_length=12, 'abc123' is rejected 'Password too short'", codes(a1).includes('too_short') && msg(a1, 'too_short').startsWith('Password too short'), a1);
  const a2 = run('Abc123456789', { ...D, require_special: true });
  check("A2: require_special=true, 'Abc123456789' is rejected (and for nothing else)", same(codes(a2), ['missing_special']), a2);
  check("A2: ...and passes with the switch off", run('Abc123456789').length === 0, run('Abc123456789'));
  const a4 = run('admin@store.com', D, { email: 'admin@store.com' });
  check("A4: 'admin@store.com' for admin@store.com is rejected 'Password cannot contain email'", codes(a4).includes('contains_email') && msg(a4, 'contains_email').startsWith('Password cannot contain email'), a4);
  const a5 = run('123456');
  check("A5: '123456' is rejected 'Too common'", codes(a5).includes('too_common') && msg(a5, 'too_common').startsWith('Too common'), a5);
  check('P1: the common check is case-insensitive', codes(run('PassWordPassWord')).includes('too_common'));

  // A3 / A6 on the pure history functions, with a stand-in verify.
  const fake = (pw) => ({ hash: `h:${pw}`, salt: 's' });
  const verify = async (pw, hash) => hash === `h:${pw}`;
  let user = { password_hash: fake('p0').hash, password_salt: 's', created_at: '2026-01-01T00:00:00.000Z' };
  const setPw = (u, pw) => ({ ...u, password_history: M.nextPasswordHistory(u, D), password_hash: fake(pw).hash, password_salt: 's' });
  for (const pw of ['p1', 'p2', 'p3', 'p4']) user = setPw(user, pw);
  check('A3: history [p0..p4] — setting p0 is refused as reused', await M.isRecentlyUsed('p0', M.hashesToCompare(user, D), verify));
  check('A3: ...and the current password too', await M.isRecentlyUsed('p4', M.hashesToCompare(user, D), verify));
  user = setPw(user, 'p5');
  check('A6: after 5 password changes, p0 can be reused', !(await M.isRecentlyUsed('p0', M.hashesToCompare(user, D), verify)));
  check('P2: history keeps history_count-1 previous hashes', user.password_history.length === 4);
  check('P2: history is newest first', user.password_history[0].hash === 'h:p4' && user.password_history[3].hash === 'h:p1');
  const frozen = Object.freeze({ ...user, password_history: Object.freeze([...user.password_history]) });
  let threw = false;
  try { M.nextPasswordHistory(frozen, D); } catch { threw = true; }
  check('P2: nextPasswordHistory builds a NEW array (never mutates the stored one)', !threw);
  check('P2: history_count 0 keeps nothing and compares nothing',
    M.nextPasswordHistory(user, { ...D, history_count: 0 }).length === 0 && M.hashesToCompare(user, { ...D, history_count: 0 }).length === 0);
  check('P2: a malformed stored history reads as empty entries dropped',
    M.readPasswordHistory([null, 'x', { hash: 'a' }, { hash: 'a', salt: 'b', set_at: 1 }]).length === 1);

  // The stem rule.
  check("P3: 'Summer2025!' is common (the stem 'summer' + a short decoration)", codes(run('Summer2025!', { ...D, min_length: 8 })).includes('too_common'));
  check("P3: 'monkey' + 20 random digits is NOT common (the strength is in the digits)",
    !codes(run('monkey' + '83920174659201746592')).includes('too_common'));
  check('P3: a passphrase is not common', run('correct horse battery staple').length === 0);

  // Length in code points.
  check('P4: twelve emoji are twelve characters', run('😀'.repeat(12), { ...D, common_passwords_check: false }).length === 0);
  check('P4: eleven are too short', codes(run('😀'.repeat(11))).includes('too_short'));
  check('P4: more than 200 characters is refused', codes(run('x'.repeat(201))).includes('too_long'));

  // Email: local part of four or more.
  check('P5: the email local part is refused too', codes(run('my-name-is-alice!', D, { email: 'alice@example.com' })).includes('contains_email'));
  check('P5: a short local part does not refuse every password containing it', !codes(run('jo-jo-jo-jo-jo-x', D, { email: 'jo@example.com' })).includes('contains_email'));
  check('P5: the switch turns it off', !codes(run('admin@store.com', { ...D, no_email_in_password: false }, { email: 'admin@store.com' })).includes('contains_email'));

  // Every rule runs: all problems reported at once.
  check('P6: every problem is reported at once', same(codes(run('abc', { ...D, require_uppercase: true, require_numbers: true }, {})).sort(), ['missing_number', 'missing_uppercase', 'too_short']));

  // Normalising and validating.
  check('P7: defaults are 12 / composition off / common + email on / 5', same(D, {
    min_length: 12, require_uppercase: false, require_lowercase: false, require_numbers: false, require_special: false,
    common_passwords_check: true, no_email_in_password: true, history_count: 5,
  }));
  check('P7: a corrupted stored policy falls back field by field', same(M.normalisePasswordPolicy({ min_length: 3, history_count: 7, require_numbers: 'yes' }), { ...D, history_count: 7 }));
  check('P7: arrays and strings read as defaults', same(M.normalisePasswordPolicy([]), D) && same(M.normalisePasswordPolicy('x'), D));
  const vOk = M.validatePasswordPolicyPatch({ min_length: 14, require_numbers: true });
  check('P8: a valid patch passes', vOk.ok && same(vOk.value, { min_length: 14, require_numbers: true }));
  for (const [label, bad] of [['below 8', { min_length: 7 }], ['above 128', { min_length: 129 }], ['fractional', { min_length: 12.5 }],
    ['string number', { min_length: '12' }], ['history 25', { history_count: 25 }], ['string bool', { require_special: 'true' }],
    ['unknown key', { min_lenght: 12 }], ['array', [1]], ['null', null]]) {
    check(`P8: a patch with ${label} is refused`, M.validatePasswordPolicyPatch(bad).ok === false);
  }
  check('P8: every policy field is either validated or refused — none silently dropped',
    M.PASSWORD_POLICY_FIELDS.every((k) => M.validatePasswordPolicyPatch({ [k]: D[k] }).ok));

  // Strength estimate.
  check('P9: a refused password scores 0', M.estimatePasswordStrength('123456', run('123456')).score === 0);
  check('P9: a long passphrase scores high', M.estimatePasswordStrength('vellum tractor quietly 1987 orbit', []).score >= 3);
  check('P9: a long repetition scores 1', M.estimatePasswordStrength('a'.repeat(30), []).score === 1);

  // The meter module stays browser-safe: no storage, no node:, no list.
  const policySrc = await readRepo('src/lib/password-policy.ts');
  check('P10: password-policy.ts imports nothing (the browser bundles it)', !/^import /m.test(policySrc));
  check('P10: the common list is loaded and non-trivial', C.commonPasswordListInfo().entries >= 500 && C.isCommonPassword('password'));
  const list = (await loadTs('src/lib/data/common-passwords.ts', 'pwpollist')).COMMON_PASSWORDS_TEXT.split('\n');
  check('P10: the list is lower-case, unique and has no blank lines',
    list.every((w) => w && w === w.toLowerCase()) && new Set(list).size === list.length);
}

/* ---- S: per driver ---- */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'astrobaas-pwpol-'));
const DRIVERS = [
  { name: 'lowdb', env: (d) => ({ DB_PATH: path.join(d, 'db.json') }) },
  { name: 'libsql', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}` }) },
  { name: 'relational', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}`, DATABASE_DRIVER: 'relational' }) },
];

function runChild(driver) {
  const dir = path.join(tmpRoot, driver.name);
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env, PWPOL_CHILD: '1', NODE_ENV: 'test',
      // High for the whole run; the budget scenario lowers it to 5 itself.
      PASSWORD_REUSE_CHECK_LIMIT: '1000',
      AUTH_SECRET: 'password-policy-secret-0123456789abcdef',
      STAGING: '', ASTROBAAS_STAGING: '', RATE_LIMIT_STORE: '', SITE_URL: '', ADMIN_PASSWORD: '', ADMIN_EMAIL: '',
      DB_PATH: '', DATABASE_URL: '', DATABASE_DRIVER: '',
      UPLOADS_DIR: path.join(dir, 'uploads'), ...driver.env(dir),
    },
  });
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) {
    fail++;
    console.error(`✗ [${driver.name}] child produced no result\n${(r.stderr || '').slice(-3000)}`);
    return null;
  }
  return JSON.parse(line.slice('__RESULT__'.length));
}

for (const driver of DRIVERS) {
  const r = runChild(driver);
  if (!r) continue;
  const t = (n, c) => check(`[${driver.name}] ${n}`, c, c ? undefined : r);

  t("S1: create refuses 'abc123' as too short AND too common (422)", r.create.weak[0] === 422 && same(r.create.weak[1], ['too_short', 'too_common']));
  t('S1: ...and nothing was created', r.create.weakNotCreated);
  t("S1/A4: create refuses a password containing the email", r.create.withEmail[0] === 422 && r.create.withEmail[1].includes('contains_email') && /Password cannot contain email/.test(r.create.withEmail[2]));
  t('S1: a good password creates the account (201)', r.create.good === 201);
  t('S1: the create response carries no hash, salt or history', r.create.responseLeaks.length === 0);
  t('S1: a new account starts with an empty history and a changed-at stamp', same(r.create.storedHistory, []) && r.create.changedAt);
  t('S2/A2: require_special through the route refuses Abc123456789 (and only for that)', r.composition.on === 200 && r.composition.noSpecial[0] === 422 && same(r.composition.noSpecial[1], ['missing_special']));
  t('S2: ...and accepts it once switched off', r.composition.off === 200 && r.composition.nowOk === 201);

  t('S3: four self changes succeed', same(r.history.steps, [200, 200, 200, 200]));
  t("S3/A3: setting P0 back with [P0..P4] remembered is refused 'Cannot reuse recent'", r.history.reuseP0[0] === 422 && same(r.history.reuseP0[1], ['reused']) && /^Cannot reuse recent/.test(r.history.reuseP0[2]));
  t('S3: re-entering the CURRENT password is refused as reused', r.history.reuseCurrent[0] === 422 && same(r.history.reuseCurrent[1], ['reused']));
  t('S3: a refused change leaves the stored account byte-identical (no live-object mutation)', r.history.refusalChangedNothing);
  t('S3: history holds 4 previous hashes (5 including the current)', r.history.historyLenBefore === 4 && r.history.historyLenAfterFifth === 4);
  t('S3/A6: after the fifth change P0 may be used again', r.history.fifth === 200 && r.history.p0Again === 200 && r.history.finalVerifies);
  t('S3: no password is stored in plain text; entries are {hash, salt, set_at}', !r.history.plaintextStored && r.history.historyShape);

  t('S4: an admin setting another account to one of its recent passwords is NOT told "reused" (no oracle)', r.adminSet.recent === 200);
  t('S4: ...but the admin is still held to the other rules', r.adminSet.weak[0] === 422 && r.adminSet.weak[1].includes('too_common'));
  t("S4: ...and the admin's change entered the owner's history (the owner cannot step back)", r.adminSet.ownerBack[0] === 422 && same(r.adminSet.ownerBack[1], ['reused']));

  t('S5: the reset link refuses a recent password', r.reset.recent[0] === 422 && same(r.reset.recent[1], ['reused']));
  t('S5: the reset link refuses a weak password', r.reset.weak[0] === 422 && r.reset.weak[1].includes('too_short'));
  t('S5: a bad token is refused BEFORE the policy says anything (400, no problem list)', r.reset.badTokenWeak[0] === 400 && r.reset.badTokenWeak[1] === null);
  t('S5: a good reset succeeds, verifies, and pushes the old hash', r.reset.good === 200 && r.reset.verifies && r.reset.historyGrew);

  t('S6: non-admins cannot read or change the policy', r.policyRoute.nonAdmin === 403 && r.policyRoute.nonAdminGet === 403);
  t('S6: out-of-range, unknown and mistyped fields are refused (422)', r.policyRoute.tooLow === 422 && r.policyRoute.unknown[0] === 422 && /min_lenght/.test(r.policyRoute.unknown[1]) && r.policyRoute.notBool === 422);
  t('S6: an admin change is saved and read back', r.policyRoute.ok === 200 && r.policyRoute.getMin === 16 && r.policyRoute.defaults === 12);
  t('S6: the generic settings route refuses password_policy (one audited writer)', r.policyRoute.generic[0] === 400 && /password-policy/.test(r.policyRoute.generic[1]) && r.policyRoute.afterGenericMin === 16);
  t('S6: tightening is not retroactive — the existing password still verifies', r.policyRoute.stillWorks);
  t('S6: ...but the next change is held to the new minimum', r.policyRoute.shortNow[0] === 422 && r.policyRoute.shortNow[1].includes('too_short'));
  t('S6: the change is audited with who, before and after', !!r.policyRoute.audit && r.policyRoute.audit.before === 12 && r.policyRoute.audit.after === 16 && typeof r.policyRoute.audit.actor === 'string');

  t('S7: the check route needs a session', r.check.anon === 401);
  t("S7: it names the problems (email local part, common stem) with strength 0", r.check.weak[0] === 200 && r.check.weak[1] === false && r.check.weak[2].includes('contains_email') && r.check.weak[3] === 0);
  t('S7: it does NOT reveal that a password was used recently', r.check.recentButFine[0] === true && same(r.check.recentButFine[1], []));
  t('S7: a strong passphrase is ok with a high score', r.check.strong[0] === true && r.check.strong[1] >= 3);
  t("S7: an admin can check against another account's email", r.check.adminOther?.includes('contains_email'));
  t("S7: an admin can check against a NEW account's email", r.check.adminNew?.includes('contains_email'));
  t("S7: a non-admin's user_id is ignored (checked against their own email)", same(r.check.authorOther, []));

  t("B1a: a SHORT guess that equals the current password says 'too_short', NOT 'reused' (no oracle)", r.b1.created === 201 && r.b1.shortReused[0] === 422 && same(r.b1.shortReused[1], ['too_short']));
  t('B1a: ...answered exactly like a short guess that is not reused', same(r.b1.shortReused[1], r.b1.shortOther[1]));
  t('B1a: ...and the same through the reset link', r.b1.resetShortReused[0] === 422 && same(r.b1.resetShortReused[1], ['too_short']));
  t('B1b: a switched session cannot change the password (403, nothing written)', r.switched.status === 403 && /acting as another user/.test(r.switched.message) && r.switched.unchanged);
  t('B1b: ...other profile fields stay editable under it', r.switched.otherFieldsStillEditable === 200);
  t('B1b: the switch marker is signed into the session token', r.switched.act === r.adminId && r.switched.plainAct === null);
  t('B1c: 8 PARALLEL guesses get at most 5 answers; the rest are "try later"',
    r.throttle.parallel.filter((c) => c === 'reused').length === 5 && r.throttle.parallel.filter((c) => c === 'reuse_throttled').length === 3);
  t('B1e: a pre-deploy switched token (no act) + its switch-back cookie cannot change the password', r.legacySwitch.status === 403 && r.legacySwitch.unchanged);
  t('B1e: ...a switch cookie for a DIFFERENT session does not block this one', r.legacySwitch.unrelated === 200);
  t('R1: a password changed between read and write is not overwritten (409)', r.race.fired && r.race.status === 409 && r.race.interferingKept);
  t('R1: a retry then succeeds, keeping the interim password in the history', r.race.retry === 200 && r.race.historyHasInterfering);
  t('R1: after the 409, the retry bumps session_version once more', r.race.sv[1] === r.race.sv[0] + 1 && r.race.sv[2] === r.race.sv[0] + 2);
  t('R2: session_version is bumped from the record as STORED — a revocation that landed mid-request is not undone',
    r.revokeRace.fired && r.revokeRace.status === 200 && r.revokeRace.sv[1] === r.revokeRace.sv[0] + 2);
  t('B1c: five "reused" answers per account, then "try later" — never "reused" again', same(r.throttle.codes.slice(0, 5), [['reused'], ['reused'], ['reused'], ['reused'], ['reused']]) && same(r.throttle.codes[5], ['reuse_throttled']));
  t('B1c: ...and over budget no change is made, since reuse cannot be checked', r.throttle.fresh[0] === 422 && same(r.throttle.fresh[1], ['reuse_throttled']));
  t('B1d: refusals are audited per path (create, reset, self, switched)', ['create', 'reset', 'self', 'switched'].every((v) => r.leaks.refusedVias.includes(v)));
  t('B1d: "reused" refusals are visible in the audit log', r.leaks.refusedReused >= 5);
  t('B1d: a switched refusal names the REAL admin as actor', r.leaks.refusedSwitched.length >= 1 && r.leaks.refusedSwitched.every((a) => a === r.adminId));
  t('B1d: refusal audits carry no password', r.leaks.refusedLeaks === 0);
  t('S8: history_count 0 allows the same password and stores no hashes', r.historyOff.same === 200 && same(r.historyOff.history, []));
  t('S9: a corrupted stored policy reads as the defaults (never as "off")', r.corrupt.min === 12 && r.corrupt.history === 5 && r.corrupt.common === true && r.corrupt.weak[0] === 422);

  t('S10: /api/users/get carries no password history', r.leaks.listed && !r.leaks.listLeaks);
  t('S10: password changes are audited as create, self and admin', same(r.leaks.vias, ['admin', 'create', 'self']));
  t('S10: the reset link keeps its own audit event', r.leaks.resets >= 1);
  t('S10: no audit entry carries a password or a hash', r.leaks.auditLeaks === 0);
}

/* ---- C: the shell scripts ---- */
{
  const dir = path.join(tmpRoot, 'cli');
  fs.mkdirSync(dir, { recursive: true });
  const hash = (pw) => {
    const salt = crypto.randomBytes(16).toString('hex');
    return { password_hash: crypto.pbkdf2Sync(pw, salt, 120_000, 32, 'sha256').toString('hex'), password_salt: salt };
  };
  const verifies = (pw, u) => crypto.pbkdf2Sync(pw, u.password_salt, 120_000, 32, 'sha256').toString('hex') === u.password_hash;
  const OLD = 'old shell passphrase 1';
  const db = path.join(dir, 'db.json');
  const seed = (settings = []) => fs.writeFileSync(db, JSON.stringify({
    users: [{ id: 'u1', name: 'Ops', email: 'ops@example.com', role: 'admin', ...hash(OLD), session_version: 1 }],
    settings,
  }));
  const run = (script, args, input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT, input, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, DB_PATH: db, DATABASE_URL: '', DATABASE_DRIVER: '' },
  });
  const read = () => JSON.parse(fs.readFileSync(db, 'utf8')).users[0];

  seed();
  const weak = run('reset-password.mjs', ['ops@example.com'], 'letmein\nletmein\n');
  check('C1: reset-password refuses a weak password (exit 1, says why)', weak.status === 1 && /too short/i.test(weak.stderr) && /Too common/.test(weak.stderr), weak.stderr);
  check('C1: ...and changes nothing', verifies(OLD, read()));
  const reuse = run('reset-password.mjs', ['ops@example.com'], `${OLD}\n${OLD}\n`);
  check('C2: reset-password refuses the current password as reused', reuse.status === 1 && /Cannot reuse recent/.test(reuse.stderr), reuse.stderr);
  const email = run('reset-password.mjs', ['ops@example.com'], 'ops@example.com-2026\nops@example.com-2026\n');
  check('C3: reset-password refuses a password containing the email', email.status === 1 && /cannot contain email/.test(email.stderr), email.stderr);
  const good = run('reset-password.mjs', ['ops@example.com'], 'new shell passphrase 2\nnew shell passphrase 2\n');
  const after = read();
  check('C4: reset-password accepts a good one', good.status === 0 && verifies('new shell passphrase 2', after), good.stderr);
  check('C4: ...pushing the old hash into the history and stamping the change',
    after.password_history?.length === 1 && verifies(OLD, { password_hash: after.password_history[0].hash, password_salt: after.password_history[0].salt })
    && typeof after.password_changed_at === 'string');
  const back = run('reset-password.mjs', ['ops@example.com'], `${OLD}\n${OLD}\n`);
  check('C4: ...so the old one is now refused from the shell too', back.status === 1 && /Cannot reuse recent/.test(back.stderr), back.stderr);

  seed([{ key: 'password_policy', value: { min_length: 24 } }]);
  const stored = run('reset-password.mjs', ['ops@example.com'], 'twenty chars passphrase\ntwenty chars passphrase\n');
  check('C5: the shell reads the STORED policy (min 24 refuses 23 characters)', stored.status === 1 && /at least 24/.test(stored.stderr), stored.stderr);

  const setupDb = path.join(dir, 'setup.json');
  const runSetup = (input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'setup.mjs')], {
    cwd: ROOT, input, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, DB_PATH: setupDb, DATABASE_URL: '', DATABASE_DRIVER: '' },
  });
  const sWeak = runSetup('owner@example.com\npassword123\npassword123\nOwner\n');
  check('C6: setup refuses a weak admin password', sWeak.status === 1 && !fs.existsSync(setupDb), sWeak.stderr);
  const sGood = runSetup('owner@example.com\nsetup passphrase ok 1\nsetup passphrase ok 1\nOwner\n');
  const owner = sGood.status === 0 ? JSON.parse(fs.readFileSync(setupDb, 'utf8')).users.find((u) => u.email === 'owner@example.com') : null;
  check('C6: setup accepts a good one', !!owner && verifies('setup passphrase ok 1', owner), sGood.stderr);
  const sSame = runSetup('owner@example.com\nsetup passphrase ok 1\nsetup passphrase ok 1\nOwner\n');
  check('C6: setup overwriting an account keeps its reuse rule', sSame.status === 1 && /Cannot reuse recent/.test(sSame.stderr), sSame.stderr);
}

/* ---- W: every setter goes through the one helper (call-site sweep) ---- */
{
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs, out);
      else if (/\.(ts|astro|mjs|js)$/.test(e.name)) out.push(abs);
    }
    return out;
  };
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const files = [
    ...walk(path.join(ROOT, 'src')),
    // The CLI and the MCP server set no password today; scanned so one that
    // starts to cannot do it around the policy.
    ...walk(path.join(ROOT, 'bin')),
    ...(fs.existsSync(path.join(ROOT, 'packages', 'astrobaas-mcp')) ? walk(path.join(ROOT, 'packages', 'astrobaas-mcp')).filter((f) => !f.includes('node_modules')) : []),
  ].map((abs) => [path.relative(ROOT, abs).split(path.sep).join('/'), strip(fs.readFileSync(abs, 'utf8'))]);

  const hashers = files.filter(([rel, src]) => rel !== 'src/lib/auth.ts' && /\bhashPassword\s*\(/.test(src)).map(([rel]) => rel);
  check(`W1: only lib/password-change.ts hashes a request-path password (${j(hashers)})`, same(hashers, ['src/lib/password-change.ts']));
  const writers = files.filter(([rel, src]) => /password_hash\s*[:=]/.test(src)
    && !['src/lib/password-change.ts', 'src/lib/seed-data.ts', 'src/lib/auth.ts', 'src/core/models.ts'].includes(rel)).map(([rel]) => rel);
  check(`W2: nothing else writes password_hash (${j(writers)})`, writers.length === 0);
  for (const f of ['src/pages/api/users/create.ts', 'src/pages/api/users/update.ts', 'src/pages/api/auth/reset.ts']) {
    const src = files.find(([rel]) => rel === f)?.[1] ?? '';
    check(`W3: ${f} checks the policy and writes through passwordFields`, /await checkNewPassword\(/.test(src) && /await passwordFields\(/.test(src) && /passwordPolicyRefusal\(/.test(src));
  }
  for (const f of ['scripts/setup.mjs', 'scripts/reset-password.mjs']) {
    const src = strip(await readRepo(f));
    check(`W4: ${f} applies the policy`, /await loadCliPasswordPolicy\(db\)/.test(src) && /isRecentlyUsed\(/.test(src) && /nextPasswordHistory\(/.test(src));
  }
  const seedSrc = await readRepo('src/lib/seed-data.ts');
  check('W5: the seed admin exemption is deliberate and warns', /EXEMPT FROM THE PASSWORD POLICY/.test(seedSrc) && /warnIfWeakBootstrapPassword\(fromEnv\)/.test(seedSrc));
  const auth = await readRepo('src/lib/auth.ts');
  check('W6: toPublicUser strips password_history', /password_history, two_factor, revoked_sessions, \.\.\.rest/.test(auth));
  const mw = strip(await readRepo('src/middleware.ts'));
  const sw = strip(await readRepo('src/pages/api/users/switch.ts'));
  check('W8: switch-user signs the acting admin into the session, and the middleware exposes it',
    /signSession\(\{[^}]*act: me\.id/.test(sw) && /if \(session\.act\) locals\.switchedBy = session\.act/.test(mw));
  const pkg = JSON.parse(await readRepo('package.json'));
  check('W7: the CLI policy loader ships with the scripts that import it', pkg.files.includes('scripts/lib/password-policy.mjs'));
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
