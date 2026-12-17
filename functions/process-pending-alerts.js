/**
 * GitHub Actions fallback for Spark projects.
 *
 * Runs on a schedule, finds pending trash-full alerts and cost reminders, and sends FCM messages
 * from a trusted environment. Never put the service-account key in the repo.
 */
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");

const PROJECT_ID = "trash-removal-27506";
const DEVICES = "devices";
const JOBS = "notificationJobs";
const LOCK_MILLIS = 5 * 60 * 1000;

function init() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("Missing FIREBASE_SERVICE_ACCOUNT_JSON GitHub Actions secret.");
  const serviceAccount = JSON.parse(raw);
  initializeApp({ credential: cert(serviceAccount), projectId: PROJECT_ID });
}

function asString(value, fallback = "") {
  return value === undefined || value === null ? fallback : String(value);
}

function chunks(items, size) {
  const result = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

async function getDeviceRecords(personIndex) {
  const snapshot = await getFirestore().collection(DEVICES)
    .where("personIndex", "==", personIndex)
    .get();
  const records = [];
  const seen = new Set();
  snapshot.forEach((doc) => {
    const data = doc.data() || {};
    const token = asString(data.token || doc.id).trim();
    if (token && !seen.has(token)) {
      seen.add(token);
      records.push({ ref: doc.ref, token, dataOnly: data.dataOnly === true });
    }
  });
  return records;
}

/**
 * Sends one message to each device and returns the responses in the same order as `records`.
 * The Android app draws its own notifications, which lets them have buttons, so it gets plain data.
 */
async function sendToDevices(records, message, messaging) {
  const responses = new Array(records.length);
  const { title, body } = message.notification;
  const { notification, webpush, apns, ...rest } = message;
  const plain = { ...rest, data: { ...message.data, title, body }, android: { priority: "high" } };
  for (const dataOnly of [false, true]) {
    const places = records.map((_, i) => i).filter((i) => records[i].dataOnly === dataOnly);
    for (const batch of chunks(places, 500)) {
      const result = await messaging.sendEachForMulticast({ ...(dataOnly ? plain : message), tokens: batch.map((i) => records[i].token) });
      batch.forEach((place, i) => { responses[place] = result.responses[i]; });
    }
  }
  return responses;
}

async function claimJob(jobId, metadata) {
  const ref = getFirestore().collection(JOBS).doc(jobId);
  const claimed = await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const current = snap.data() || {};
      if (current.status === "sent" || current.status === "no_recipients") return false;
      const lockedAt = current.lockedAt instanceof Timestamp ? current.lockedAt.toMillis() : 0;
      if (current.status === "sending" && Date.now() - lockedAt < LOCK_MILLIS) return false;
    }
    tx.set(ref, {
      ...metadata,
      status: "sending",
      lockedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      attempts: FieldValue.increment(1),
    }, { merge: true });
    return true;
  });
  return { ref, claimed };
}

async function removeInvalidTokens(records, responses) {
  const deletions = [];
  responses.forEach((response, index) => {
    if (response.success) return;
    const code = response.error && response.error.code;
    if (code === "messaging/registration-token-not-registered" ||
        code === "messaging/invalid-registration-token") {
      deletions.push(records[index].ref.delete().catch(() => {}));
    } else {
      console.error("FCM send failed for a device:", code || "unknown");
    }
  });
  await Promise.all(deletions);
}

async function sendAlert(alertDoc, messaging = getMessaging()) {
  const alert = alertDoc.data() || {};
  if (alert.type !== "trash_full" || alert.status !== "pending") return;
  const personIndex = Number(alert.dutyPersonIndex);
  if (!Number.isFinite(personIndex)) {
    console.error("Skipping alert with invalid dutyPersonIndex:", alertDoc.id);
    return;
  }

  const alertId = alertDoc.id;
  const jobId = `alert-created-${alertId}`;
  const { ref: jobRef, claimed } = await claimJob(jobId, {
    eventType: "trash_full",
    alertId,
    personIndex,
  });

  if (!claimed) {
    const job = await jobRef.get();
    const jobData = job.data() || {};
    if (jobData.status === "sent" || jobData.status === "no_recipients") {
      await alertDoc.ref.set({
        push: {
          status: jobData.status,
          recipientTokens: Array.isArray(jobData.sentTokens) ? jobData.sentTokens : [],
          sentAt: jobData.finishedAt || FieldValue.serverTimestamp(),
        },
      }, { merge: true });
    }
    return;
  }

  const records = await getDeviceRecords(personIndex);
  if (!records.length) {
    await jobRef.set({
      status: "no_recipients",
      sentTokens: [],
      finishedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    await alertDoc.ref.set({
      push: { status: "no_recipients", recipientTokens: [], sentAt: FieldValue.serverTimestamp() },
    }, { merge: true });
    console.log("Alert has no registered recipient devices:", alertId);
    return;
  }

  const sentTokens = [];
  try {
    const dueDate = asString(alert.dueDate);
    for (const batch of chunks(records, 500)) {
      const title = "🗑️ Trash is full";
      const body = `You are on trash duty${dueDate ? ` for ${dueDate}` : ""}. Please take it out.`;
      const responses = await sendToDevices(batch, {
        notification: { title, body },
        data: {
          type: "trash_full",
          alertId,
          dueDate,
          eventId: `alert-${alertId}`,
        },
        webpush: {
          notification: { title, body, tag: `alert-${alertId}`, renotify: false },
        },
        // The category gives the iPhone app's notification a "Mark as done" button.
        apns: { payload: { aps: { sound: "default", category: "TRASH" } } },
      }, messaging);
      responses.forEach((item, index) => {
        if (item.success) sentTokens.push(batch[index].token);
      });
      await removeInvalidTokens(batch, responses);
    }

    await jobRef.set({
      status: sentTokens.length ? "sent" : "failed",
      sentTokens,
      sentCount: sentTokens.length,
      finishedAt: FieldValue.serverTimestamp(),
      lastError: sentTokens.length ? FieldValue.delete() : "FCM returned no successful deliveries",
    }, { merge: true });
    await alertDoc.ref.set({
      push: {
        status: sentTokens.length ? "sent" : "failed",
        recipientTokens: sentTokens,
        sentAt: FieldValue.serverTimestamp(),
      },
    }, { merge: true });
    console.log("Processed trash alert:", alertId, "successful deliveries:", sentTokens.length);
  } catch (error) {
    await jobRef.set({
      status: "failed",
      lastError: asString(error.message, "FCM send failed"),
      failedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    console.error("Failed to process trash alert:", alertId, error.message);
    throw error;
  }
}

/** A reminder from the iPhone app to pay a shared cost. One document is one reminder. */
async function sendCostReminder(doc, messaging = getMessaging()) {
  const nudge = doc.data() || {};
  if (nudge.type !== "cost_reminder" || nudge.status !== "pending") return;
  const finish = (status, extra = {}) => doc.ref.set({
    status, ...extra, lockedAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  const createdAt = nudge.createdAt instanceof Timestamp ? nudge.createdAt.toMillis() : 0;
  const valid = Number.isInteger(nudge.toIndex) && Number.isInteger(nudge.cents) && nudge.cents > 0;
  // An old reminder may have been paid by now.
  if (!valid || Date.now() - createdAt > 24 * 60 * 60 * 1000) return finish("expired");

  // Two runs at once must not remind twice.
  const claimed = await getFirestore().runTransaction(async (tx) => {
    const now = (await tx.get(doc.ref)).data() || {};
    const lockedAt = now.lockedAt instanceof Timestamp ? now.lockedAt.toMillis() : 0;
    if (now.status !== "pending" || Date.now() - lockedAt < LOCK_MILLIS) return false;
    tx.update(doc.ref, { lockedAt: FieldValue.serverTimestamp() });
    return true;
  });
  if (!claimed) return;

  const records = await getDeviceRecords(nudge.toIndex);
  if (!records.length) return finish("no_recipients");
  const from = asString(nudge.fromName, "A flatmate").slice(0, 40);
  const title = "💶 Shared costs";
  const body = `${from} is waiting for €${(nudge.cents / 100).toFixed(2)}.`;
  const responses = await sendToDevices(records, {
    notification: { title, body },
    data: { type: "cost_reminder", eventId: `nudge-${doc.id}` },
    webpush: { notification: { title, body, tag: `nudge-${doc.id}`, renotify: false } },
    apns: { payload: { aps: { sound: "default" } } },
  }, messaging);
  await removeInvalidTokens(records, responses);
  const sentCount = responses.filter((item) => item.success).length;
  // Left pending when nothing got through, so the next run tries again.
  await finish(sentCount ? "sent" : "pending", { sentCount });
  console.log("Processed cost reminder, successful deliveries:", sentCount);
}

async function main() {
  init();
  const alerts = await getFirestore().collection("alerts")
    .where("status", "==", "pending")
    .get();
  let processed = 0;
  for (const doc of alerts.docs) {
    if (doc.data()?.type !== "trash_full") continue;
    await sendAlert(doc);
    processed += 1;
  }
  console.log("Pending trash-full alerts checked:", processed);

  const nudges = await getFirestore().collection("nudges").where("status", "==", "pending").get();
  for (const doc of nudges.docs) {
    try {
      await sendCostReminder(doc);
    } catch (error) {
      console.error("Failed to send a cost reminder:", error.message);
      process.exitCode = 1;
    }
  }
  console.log("Pending cost reminders checked:", nudges.size);
}

module.exports = { sendAlert, sendCostReminder };

if (require.main === module) {
  main().catch((error) => {
    console.error("Push poller failed:", error.message);
    process.exitCode = 1;
  });
}
