// Typical existing rules, with the new block added the way the workflow does it.
const { addBlock } = require("../allow-app-features.js");
const before = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /duties/{id} { allow read, write: if request.auth != null; }
    match /secret/{id} { allow read, write: if false; }
  }
}
`;
require("fs").writeFileSync(__dirname + "/generated.rules", addBlock(before));
