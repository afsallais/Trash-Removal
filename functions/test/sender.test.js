// Run by .github/workflows/test-sender.yml against the Firestore emulator, with a stand-in for FCM.
const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { sendAlert, sendCostReminder } = require("../process-pending-alerts.js");
const { addBlock } = require("../allow-app-features.js");

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error("Refusing to run without the Firestore emulator.");
initializeApp({ projectId: "demo-trash" });
const db = getFirestore();

function fakeMessaging(ok = true) {
  const sent = [];
  return { sent, sendEachForMulticast: async (m) => {
    sent.push(m);
    return { responses: m.tokens.map(() => ok ? { success: true } : { success: false, error: { code: "messaging/internal-error" } }) };
  } };
}
const nudge = (extra) => ({ type: "cost_reminder", status: "pending", toIndex: 4, fromName: "Anna", cents: 1250, createdAt: Timestamp.now(), ...extra });

test.beforeEach(async () => {
  for (const c of await db.listCollections()) await db.recursiveDelete(c);
  await db.doc("devices/a").set({ token: "a", personIndex: 0 });
  await db.doc("devices/b").set({ token: "b", personIndex: 4 });
});

test("a trash alert has sound and the Mark as done button, and goes out once", async () => {
  const fcm = fakeMessaging(), ref = db.doc("alerts/x");
  await ref.set({ type: "trash_full", status: "pending", dutyPersonIndex: 0, dueDate: "2026-12-20" });
  await sendAlert(await ref.get(), fcm);
  await sendAlert(await ref.get(), fcm);
  assert.equal(fcm.sent.length, 1);
  assert.deepEqual(fcm.sent[0].tokens, ["a"]);
  assert.deepEqual(fcm.sent[0].apns.payload.aps, { sound: "default", category: "TRASH" });
  assert.equal(fcm.sent[0].data.dueDate, "2026-12-20");
});

test("a cost reminder reaches only the person who owes, once", async () => {
  const fcm = fakeMessaging(), ref = db.doc("nudges/x");
  await ref.set(nudge());
  const doc = await ref.get();
  await Promise.all([sendCostReminder(doc, fcm), sendCostReminder(doc, fcm)]);
  await sendCostReminder(await ref.get(), fcm);
  assert.equal(fcm.sent.length, 1);
  assert.deepEqual(fcm.sent[0].tokens, ["b"]);
  assert.equal(fcm.sent[0].notification.body, "Anna is waiting for €12.50.");
  assert.equal((await ref.get()).data().status, "sent");
});

test("the Android app gets plain data, other devices a ready-made notification, and results stay matched", async () => {
  await db.doc("devices/c").set({ token: "c", personIndex: 0, dataOnly: true });
  await db.doc("devices/d").set({ token: "d", personIndex: 0 });
  const sent = [], gone = { success: false, error: { code: "messaging/registration-token-not-registered" } };
  const fcm = { sendEachForMulticast: async (m) => { sent.push(m); return { responses: m.tokens.map((t) => t === "d" ? gone : { success: true }) }; } };
  const ref = db.doc("alerts/x");
  await ref.set({ type: "trash_full", status: "pending", dutyPersonIndex: 0, dueDate: "2026-12-20" });
  await sendAlert(await ref.get(), fcm);
  const android = sent.find((m) => m.tokens.includes("c")), rest = sent.find((m) => m.tokens.includes("a"));
  assert.deepEqual(android.tokens, ["c"]);
  assert.equal(android.notification, undefined);
  assert.equal(android.android.priority, "high");
  assert.equal(android.data.type, "trash_full");
  assert.equal(android.data.dueDate, "2026-12-20");
  assert.ok(android.data.title && android.data.body);
  assert.deepEqual(rest.tokens.sort(), ["a", "d"]);
  assert.ok(rest.notification.title);
  assert.equal((await db.doc("devices/d").get()).exists, false);
  assert.equal((await db.doc("devices/c").get()).exists, true);
  assert.deepEqual((await ref.get()).data().push.recipientTokens.sort(), ["a", "c"]);
});

test("a failed reminder is tried again; old, broken and unreachable ones are closed", async () => {
  const ref = db.doc("nudges/x"), fcm = fakeMessaging();
  await ref.set(nudge());
  await sendCostReminder(await ref.get(), fakeMessaging(false));
  assert.equal((await ref.get()).data().status, "pending");
  await sendCostReminder(await ref.get(), fcm);
  assert.equal(fcm.sent.length, 1);
  for (const [extra, status] of [[{ createdAt: Timestamp.fromMillis(Date.now() - 2 * 86400000) }, "expired"], [{ cents: "12" }, "expired"], [{ toIndex: 9 }, "no_recipients"]]) {
    await ref.set(nudge(extra));
    await sendCostReminder(await ref.get(), fcm);
    assert.equal((await ref.get()).data().status, status);
  }
  assert.equal(fcm.sent.length, 1);
});

test("the added rule opens the new collections and nothing else", async () => {
  const token = (claims) => ["{\"alg\":\"none\"}", JSON.stringify(claims), ""].map((p) => Buffer.from(p).toString("base64url")).join(".");
  const signedIn = { Authorization: `Bearer ${token({ sub: "u", user_id: "u", aud: "demo-trash", iss: "https://securetoken.google.com/demo-trash", iat: 0, exp: 4e9, firebase: { sign_in_provider: "anonymous" } })}` };
  const get = async (path, headers) => (await fetch(`http://${host}/v1/projects/demo-trash/databases/(default)/documents/${path}`, { headers })).status;
  for (const c of ["shopping", "expenses", "absences", "nudges", "duties"]) {
    assert.equal(await get(c, signedIn), 200, c);
    assert.equal(await get(c, {}), 403, `${c} without signing in`);
  }
  assert.equal(await get("secret", signedIn), 403);
  assert.equal(await get("other", signedIn), 403);
});

test("the rule is added once, and odd rules are left alone", () => {
  const rules = "service cloud.firestore { match /databases/{db}/documents { match /a/{b} { allow read; } } }";
  assert.equal(addBlock(addBlock(rules)), null);
  assert.throws(() => addBlock("service cloud.firestore {}"));
});
