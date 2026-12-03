// Free Firestore backup / verify / restore over the REST API. No dependencies (Node 18+), no Blaze plan.
// Step-by-step instructions (Hebrew): docs/backup-and-calendar-test.md
//
//   node scripts/firestore-backup.js backup  --out FILE
//   node scripts/firestore-backup.js verify  --file FILE                      (read-only: live data == backup?)
//   node scripts/firestore-backup.js restore --file FILE --mode missing|overwrite [--dry-run]
//   add  --base production --i-understand-production  to work on the real database (default: local emulator)
//
// Safety:
//   - The access token is read ONLY from the environment variable FIRESTORE_TOKEN; it is never printed or saved.
//   - The default target is the local emulator. Production needs two explicit flags.
//   - Backup files are refused inside the project folder, so they can never reach Git or Firebase Hosting.
//   - 'missing' restores only deleted documents and never overwrites; production 'overwrite' needs --confirm-overwrite.
//   - Backup files carry a checksum; a damaged or edited file is refused.
// Values are kept in Firestore's own typed REST form, so a restore writes back exactly the same types.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PROJECT_DIR = path.resolve(__dirname, "..");
const PROJECT = "shift-arranger";
const EMULATOR_PORT = Number(process.env.FIRESTORE_EMULATOR_PORT || 8091);
const TARGETS = {
  emulator: `http://127.0.0.1:${EMULATOR_PORT}/v1/projects/${PROJECT}/databases/(default)/documents`,
  production: `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`
};
const args = process.argv.slice(2);
const command = args[0];
const opt = name => { const i = args.indexOf(`--${name}`); return i > 0 ? args[i + 1] : undefined; };
const flag = name => args.includes(`--${name}`);
const fail = message => { console.error(`ERROR: ${message}`); process.exit(1); };

const targetName = opt("base") || "emulator";
const BASE = TARGETS[targetName];
if (!BASE) fail(`unknown --base ${targetName} (emulator | production)`);
if (targetName === "production" && !flag("i-understand-production")) {
  fail("production target requires --i-understand-production");
}
const PAGE = Number(opt("page-size") || 300);
const TOKEN = process.env.FIRESTORE_TOKEN || (targetName === "emulator" ? "owner" : "");
if (!TOKEN) fail("set the access token in the environment variable FIRESTORE_TOKEN");
if (targetName === "production" && TOKEN === "owner") fail("FIRESTORE_TOKEN is not a real access token");
const redact = text => String(text).split(TOKEN).join("<token>");
const ROOT_NAME = BASE.replace(/^https?:\/\/[^/]+\/v1\//, "");
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json",
  // A personal Google token: bill and count quota against this project (free tier), not the token issuer's.
  ...(targetName === "production" ? { "X-Goog-User-Project": PROJECT } : {}) };
let reads = 0;

async function call(method, url, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.ok) return res.json();
    const text = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) { await new Promise(r => setTimeout(r, 500 * attempt)); continue; }
    throw new Error(`${method} ${url.replace(BASE, "<base>")} -> ${res.status} ${text.slice(0, 300)}`);
  }
}

async function collectionIds(docPath) {
  const ids = [];
  let pageToken;
  do {
    const url = docPath ? `${BASE}/${docPath}:listCollectionIds` : `${BASE}:listCollectionIds`;
    const out = await call("POST", url, { pageSize: PAGE, pageToken });
    ids.push(...(out.collectionIds || []));
    pageToken = out.nextPageToken;
  } while (pageToken);
  return ids.sort();
}

// Lists every document of a collection, including "missing" parents that exist only because of subcollections.
async function listDocuments(collectionPath) {
  const docs = [];
  let pageToken;
  do {
    const qs = new URLSearchParams({ pageSize: String(PAGE), showMissing: "true" });
    if (pageToken) qs.set("pageToken", pageToken);
    const out = await call("GET", `${BASE}/${collectionPath}?${qs}`);
    for (const doc of out.documents || []) { docs.push(doc); if (doc.fields) reads++; }
    pageToken = out.nextPageToken;
  } while (pageToken);
  return docs;
}

const relPath = name => name.slice(name.indexOf("/documents/") + "/documents/".length);

async function walk(docPath, out) {
  for (const collection of await collectionIds(docPath)) {
    const collectionPath = docPath ? `${docPath}/${collection}` : collection;
    for (const doc of await listDocuments(collectionPath)) {
      const path = relPath(doc.name);
      if (doc.fields !== undefined || doc.createTime) out.push({ path, fields: doc.fields || {} });
      await walk(path, out);
    }
  }
}

const canonical = value => JSON.stringify(value, (key, val) => (val && typeof val === "object" && !Array.isArray(val)
  ? Object.fromEntries(Object.keys(val).sort().map(k => [k, val[k]])) : val));
const digest = documents => crypto.createHash("sha256").update(canonical(documents)).digest("hex");

async function snapshot() {
  const documents = [];
  await walk("", documents);
  documents.sort((a, b) => (a.path < b.path ? -1 : 1));
  return documents;
}

async function backup() {
  const file = opt("out");
  if (!file) throw new Error("--out FILE required");
  const target = path.resolve(file);
  const relative = path.relative(PROJECT_DIR, target);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
    throw new Error("backup files must be saved OUTSIDE the project folder (they contain employee data)");
  }
  if (fs.existsSync(file)) throw new Error("output file exists; refusing to overwrite");
  const documents = await snapshot();
  const counts = {};
  documents.forEach(doc => { const top = doc.path.split("/")[0]; counts[top] = (counts[top] || 0) + 1; });
  const data = { format: "shift-arranger-firestore-backup/1", project: PROJECT, target: targetName, takenAt: new Date().toISOString(),
    documentCount: documents.length, counts, sha256: digest(documents), documents };
  fs.writeFileSync(file, JSON.stringify(data), { flag: "wx" });
  console.log(`backup: ${documents.length} documents (${reads} reads) -> ${file}`);
  console.log(`counts by top-level collection: ${JSON.stringify(counts)}`);
  console.log(`sha256: ${data.sha256}`);
}

function load(file) {
  if (!file) throw new Error("--file FILE required");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (data.format !== "shift-arranger-firestore-backup/1") throw new Error("not a backup file");
  if (digest(data.documents) !== data.sha256) throw new Error("backup file checksum mismatch (file damaged or edited)");
  return data;
}

async function verify() {
  const data = load(opt("file"));
  const live = await snapshot();
  const liveByPath = new Map(live.map(doc => [doc.path, canonical(doc.fields)]));
  const missing = [], changed = [];
  for (const doc of data.documents) {
    if (!liveByPath.has(doc.path)) missing.push(doc.path);
    else if (liveByPath.get(doc.path) !== canonical(doc.fields)) changed.push(doc.path);
  }
  const backupPaths = new Set(data.documents.map(doc => doc.path));
  const extra = live.filter(doc => !backupPaths.has(doc.path)).map(doc => doc.path);
  console.log(`verify: backup ${data.documentCount} docs, live ${live.length} docs`);
  console.log(`missing in live: ${missing.length}, different: ${changed.length}, only in live: ${extra.length}`);
  [...missing.map(p => `  missing ${p}`), ...changed.map(p => `  different ${p}`), ...extra.map(p => `  only-live ${p}`)].slice(0, 20).forEach(l => console.log(l));
  const identical = !missing.length && !changed.length && !extra.length;
  console.log(identical ? "IDENTICAL" : "NOT IDENTICAL");
  process.exitCode = identical ? 0 : 3;
}

async function restore() {
  const data = load(opt("file"));
  const mode = opt("mode");
  if (!["missing", "overwrite"].includes(mode)) throw new Error("--mode missing|overwrite required");
  if (targetName === "production" && mode === "overwrite" && !flag("confirm-overwrite")) {
    throw new Error("overwriting production data requires --confirm-overwrite");
  }
  const dryRun = flag("dry-run");
  const writes = data.documents.map(doc => ({
    update: { name: `${ROOT_NAME}/${doc.path}`, fields: doc.fields },
    ...(mode === "missing" ? { currentDocument: { exists: false } } : {})
  }));
  console.log(`restore (${mode}${dryRun ? ", DRY RUN" : ""}): ${writes.length} documents to ${targetName}`);
  if (dryRun) return;
  let written = 0, skippedExisting = 0;
  const failures = [];
  for (let i = 0; i < writes.length; i += 20) {
    const batch = writes.slice(i, i + 20);
    const out = await call("POST", `${BASE}:batchWrite`, { writes: batch });
    out.status.forEach((status, j) => {
      if (!status.code) written++;
      else if (mode === "missing" && (status.code === 9 || status.code === 6)) skippedExisting++;
      else failures.push(`${relPath(batch[j].update.name)}: ${status.code} ${status.message || ""}`);
    });
  }
  console.log(`written: ${written}, kept existing (not overwritten): ${skippedExisting}, failed: ${failures.length}`);
  failures.slice(0, 20).forEach(f => console.log(`  ${f}`));
  process.exitCode = failures.length ? 4 : 0;
}

({ backup, verify, restore }[command] || (() => { throw new Error("command: backup | verify | restore"); }))()
  .catch(error => { console.error(`ERROR: ${redact(error.message)}`); process.exitCode = 1; });
