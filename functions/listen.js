/**
 * Stays connected to Firestore and sends each trash-full alert within seconds.
 * Runs on an always-on computer such as a Raspberry Pi; see pi/README.md.
 *
 * It shares its notificationJobs records with the GitHub Actions sender,
 * so an alert goes out once even when both see it.
 */
const fs = require("fs");
const path = require("path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const { PROJECT_ID, sendAlert } = require("./process-pending-alerts.js");

const MAX_TRIES = 5;

/** Calls `onReady` after the first look and `onLost` if the connection ends for good. Returns a stop function. */
function listen(db, messaging, { retryMs = 30000, onReady = () => {}, onLost = () => {} } = {}) {
  const timers = new Set();
  let ready = false;

  async function handle(doc, tries = 1) {
    const done = (doc.data() || {}).push?.status;
    if (done === "sent" || done === "no_recipients") return;
    let result;
    try {
      result = await sendAlert(doc, messaging);
    } catch (error) {
      console.error(`Attempt ${tries} failed for alert ${doc.id}:`, error.message);
      result = "failed";
    }
    if (result !== "failed" && result !== "locked") return;
    if (tries >= MAX_TRIES) {
      console.error(`Giving up on alert ${doc.id}; the GitHub sender will try again later.`);
      return;
    }
    const timer = setTimeout(async () => {
      timers.delete(timer);
      try {
        // Read it again: it may have been cancelled or sent in the meantime.
        const fresh = await doc.ref.get();
        if (fresh.exists) await handle(fresh, tries + 1);
      } catch (error) {
        console.error(`Could not recheck alert ${doc.id}:`, error.message);
        await handle(doc, tries + 1);
      }
    }, retryMs * tries);
    timers.add(timer);
  }

  const stop = db.collection("alerts").where("status", "==", "pending").onSnapshot((snapshot) => {
    if (!ready) { ready = true; onReady(); }
    for (const change of snapshot.docChanges()) if (change.type === "added") handle(change.doc);
  }, onLost);

  return () => { stop(); timers.forEach(clearTimeout); };
}

module.exports = { listen };

if (require.main === module) {
  const keyFile = path.join(process.env.CREDENTIALS_DIRECTORY || ".", "key.json");
  initializeApp({ credential: cert(JSON.parse(fs.readFileSync(keyFile, "utf8"))), projectId: PROJECT_ID });
  listen(getFirestore(), getMessaging(), {
    onReady: () => console.log("Listening for trash alerts"),
    // Firestore reconnects by itself; this is an error it can't recover from, so let systemd start over.
    onLost: (error) => { console.error("Lost the connection to Firestore:", error.message); process.exit(1); },
  });
}
