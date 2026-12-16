// Needs the Firestore emulator: npx firebase-tools emulators:exec --project demo-trash --only firestore "node --test test/"
const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { listen } = require("../listen.js");

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Refusing to run without the Firestore emulator.");
initializeApp({ projectId: "demo-trash" });
const db = getFirestore();

/** Stands in for FCM: records messages, and fails the first `failures` sends. */
function fakeMessaging(failures = 0) {
  const sent = [];
  return { sent, sendEachForMulticast: async (message) => {
    if (failures-- > 0) throw new Error("FCM is down");
    sent.push(message);
    return { responses: message.tokens.map(() => ({ success: true })) };
  } };
}
const alert = (person) => ({ type: "trash_full", status: "pending", dutyPersonIndex: person, dueDate: "2026-12-20" });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await wait(100); }
  assert.fail("Timed out");
}
async function start(messaging) {
  let stop;
  await new Promise((onReady) => { stop = listen(db, messaging, { retryMs: 200, onReady }); });
  return stop;
}

test.beforeEach(async () => {
  for (const c of await db.listCollections()) await db.recursiveDelete(c);
  await db.doc("devices/a").set({ token: "a", personIndex: 0 });
  await db.doc("devices/b").set({ token: "b", personIndex: 1 });
});

test("a new alert goes straight to the person on duty, once, with sound", async () => {
  const fcm = fakeMessaging(), stop = await start(fcm);
  const ref = await db.collection("alerts").add(alert(1));
  const began = Date.now();
  await until(() => fcm.sent.length);
  assert.ok(Date.now() - began < 3000);
  await until(async () => (await ref.get()).data().push?.status === "sent");
  await wait(500);
  assert.equal(fcm.sent.length, 1);
  assert.deepEqual(fcm.sent[0].tokens, ["b"]);
  assert.equal(fcm.sent[0].apns.payload.aps.sound, "default");
  stop();
});

test("two senders at once still send one notification", async () => {
  const fcm = fakeMessaging(), stops = [await start(fcm), await start(fcm)];
  await db.collection("alerts").add(alert(0));
  await until(() => fcm.sent.length);
  await wait(1500);
  assert.equal(fcm.sent.length, 1);
  stops.forEach((s) => s());
});

test("catches up after being off, and leaves finished and cancelled alerts alone", async () => {
  await db.collection("alerts").add({ ...alert(0), push: { status: "sent" } });
  await db.collection("alerts").add({ ...alert(0), status: "cancelled" });
  await db.collection("alerts").add(alert(1));
  const fcm = fakeMessaging(), stop = await start(fcm);
  await until(() => fcm.sent.length);
  await wait(700);
  assert.deepEqual(fcm.sent.map((m) => m.tokens), [["b"]]);
  stop();
});

test("tries again when sending fails", async () => {
  const fcm = fakeMessaging(2), stop = await start(fcm);
  await db.collection("alerts").add(alert(0));
  await until(() => fcm.sent.length);
  assert.equal(fcm.sent.length, 1);
  stop();
});

test("does not send an alert that was cancelled while waiting to retry", async () => {
  const fcm = fakeMessaging(1), stop = await start(fcm);
  const ref = await db.collection("alerts").add(alert(0));
  await until(async () => (await db.doc(`notificationJobs/alert-created-${ref.id}`).get()).data()?.status === "failed");
  await ref.update({ status: "cancelled" });
  await wait(1000);
  assert.equal(fcm.sent.length, 0);
  stop();
});
