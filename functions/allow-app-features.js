/**
 * Adds one rule to the live Firestore rules, so the iPhone app can store shopping,
 * shared costs, away dates and cost reminders. Everything already there stays.
 *
 * Run by hand from GitHub: Actions → Allow new app features in Firebase → Run workflow.
 */
const { initializeApp, cert } = require("firebase-admin/app");
const { getSecurityRules } = require("firebase-admin/security-rules");

const PROJECT_ID = "trash-removal-27506";
const MARK = "// Chore Board app: shopping, costs, away dates and reminders";
const BLOCK = `
    ${MARK}
    match /{collection}/{id} {
      allow read, write: if request.auth != null
        && collection in ['shopping', 'expenses', 'absences', 'nudges'];
    }
`;

/** Returns the rules with the block added, or null when it's already there. */
function addBlock(source) {
  if (source.includes(MARK)) return null;
  const openings = [...source.matchAll(/match\s+\/databases\/\{\w+\}\/documents\s*\{/g)];
  if (openings.length !== 1) throw new Error("These rules have an unexpected layout, so nothing was changed. Add the rule by hand.");
  const at = openings[0].index + openings[0][0].length;
  return source.slice(0, at) + BLOCK + source.slice(at);
}

async function main() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("Missing FIREBASE_SERVICE_ACCOUNT_JSON GitHub Actions secret.");
  initializeApp({ credential: cert(JSON.parse(raw)), projectId: PROJECT_ID });
  const rules = getSecurityRules();
  const current = await rules.getFirestoreRuleset();
  if (current.source.length !== 1) throw new Error("Expected one rules file, so nothing was changed. Add the rule by hand.");
  const updated = addBlock(current.source[0].content);
  if (!updated) return console.log("The rule is already there. Nothing to do.");
  // Firebase checks the new rules before they go live, and keeps the old version in its history.
  const released = await rules.releaseFirestoreRulesetFromSource(updated);
  console.log(`Done. The previous rules are kept in Firebase as ${current.name}; the new ones are ${released.name}.`);
}

module.exports = { addBlock };

if (require.main === module) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
