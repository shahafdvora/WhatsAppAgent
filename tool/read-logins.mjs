// Prints every trainee's last sign-in as JSON: [{ id, name, at }]. Read-only.
// Run by src/logins.js: node tool/read-logins.mjs <SecondCoach folder>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { getDb, toDate } = await import(pathToFileURL(path.join(process.argv[2], 'src', 'firestore.js')).href);
// Only these two fields: the rest of the document is none of this script's business.
const snap = await getDb().collection('Users').select('name', 'lastLoginDate').get();
const out = [];
snap.forEach((doc) => {
  const at = toDate(doc.get('lastLoginDate'))?.getTime();
  if (doc.get('name') && Number.isFinite(at)) out.push({ id: doc.id, name: doc.get('name'), at });
});
process.stdout.write(JSON.stringify(out), () => process.exit(0));
