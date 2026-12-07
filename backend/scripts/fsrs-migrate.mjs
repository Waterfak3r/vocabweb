#!/usr/bin/env node
// Runs the one-time FSRS projection on a database file without starting the HTTP server.
//
//   npm run build --prefix backend
//   node backend/scripts/fsrs-migrate.mjs <study.sqlite>
//
// It only adds nullable fsrs_* columns, two metadata keys and the undo_json round column;
// study_events and the legacy study_states columns are left untouched. Use it on a copy
// to rehearse, or on the real file while every app instance is stopped.
import { SqliteStudyStore } from "../dist/study/sqlite-store.js";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node backend/scripts/fsrs-migrate.mjs <study.sqlite>");
  process.exit(2);
}
const started = Date.now();
const store = new SqliteStudyStore(file);
try {
  await store.checkHealth();
} finally {
  store.close();
}
console.log(`FSRS projection ready in ${Date.now() - started} ms: ${file}`);
