import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { SqliteStudyStore } from "../src/study/sqlite-store.js";
import type { WordbookStudyPreferences } from "../src/study/types.js";

const CLIENT = "client-sqlite-0001";
const AVATAR_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "vacab-sqlite-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return {
    directory,
    databaseFile: path.join(directory, "study.sqlite"),
    legacyJsonFile: path.join(directory, "study-state.json"),
  };
}

test("SQLite imports a legacy JSON document once when the database is empty", async (t) => {
  const files = await fixture(t);
  await writeFile(files.legacyJsonFile, JSON.stringify({
    version: 2,
    catalog: [],
    clients: {
      [CLIENT]: {
        favorites: [],
        events: [],
        drafts: [],
        wordbooks: [{
          id: "my-legacy",
          title: "Legacy words",
          description: "",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          words: [],
        }],
      },
    },
  }), "utf8");

  const first = new SqliteStudyStore(files.databaseFile, { legacyJsonFile: files.legacyJsonFile });
  assert.deepEqual((await first.listMyWordbooks(CLIENT, false)).map((book) => book.title), ["Legacy words"]);
  first.close();

  // Changing the legacy source after the import must not replay or replace it.
  const changed = JSON.parse(await readFile(files.legacyJsonFile, "utf8")) as { clients: Record<string, unknown> };
  changed.clients[CLIENT] = { favorites: [], events: [], drafts: [], wordbooks: [] };
  await writeFile(files.legacyJsonFile, JSON.stringify(changed), "utf8");

  const reopened = new SqliteStudyStore(files.databaseFile, { legacyJsonFile: files.legacyJsonFile });
  assert.deepEqual((await reopened.listMyWordbooks(CLIENT, false)).map((book) => book.title), ["Legacy words"]);
  reopened.close();

  const inspection = new Database(files.databaseFile, { readonly: true });
  assert.equal(
    (inspection.prepare("SELECT value FROM metadata WHERE key = 'legacy_json_import_v1'").get() as { value: string }).value,
    "imported",
  );
  inspection.close();
});

test("SQLite persists only the new wordbook row for a private collection mutation", async (t) => {
  const files = await fixture(t);
  const store = new SqliteStudyStore(files.databaseFile);
  await store.createMyWordbook(CLIENT, { title: "First" });

  const inspection = new Database(files.databaseFile);
  inspection.exec(`
    CREATE TABLE write_audit(table_name TEXT NOT NULL, action TEXT NOT NULL);
    CREATE TRIGGER audit_clients_insert AFTER INSERT ON clients BEGIN INSERT INTO write_audit VALUES ('clients', 'insert'); END;
    CREATE TRIGGER audit_clients_update AFTER UPDATE ON clients BEGIN INSERT INTO write_audit VALUES ('clients', 'update'); END;
    CREATE TRIGGER audit_clients_delete AFTER DELETE ON clients BEGIN INSERT INTO write_audit VALUES ('clients', 'delete'); END;
    CREATE TRIGGER audit_wordbooks_insert AFTER INSERT ON wordbooks BEGIN INSERT INTO write_audit VALUES ('wordbooks', 'insert'); END;
    CREATE TRIGGER audit_wordbooks_update AFTER UPDATE ON wordbooks BEGIN INSERT INTO write_audit VALUES ('wordbooks', 'update'); END;
    CREATE TRIGGER audit_users_update AFTER UPDATE ON users BEGIN INSERT INTO write_audit VALUES ('users', 'update'); END;
    CREATE TRIGGER audit_sessions_update AFTER UPDATE ON sessions BEGIN INSERT INTO write_audit VALUES ('sessions', 'update'); END;
    CREATE TRIGGER audit_catalog_update AFTER UPDATE ON catalog BEGIN INSERT INTO write_audit VALUES ('catalog', 'update'); END;
  `);

  await store.createMyWordbook(CLIENT, { title: "Second" });
  assert.deepEqual(
    inspection.prepare("SELECT table_name, action FROM write_audit").all(),
    [{ table_name: "wordbooks", action: "insert" }],
  );
  assert.equal((inspection.prepare("SELECT COUNT(*) AS count FROM clients").get() as { count: number }).count, 1);
  assert.equal((inspection.prepare("SELECT data_json FROM clients").get() as { data_json: string }).data_json, "{}");
  inspection.close();
  store.close();
});

test("SQLite durably reloads synchronized wordbook and global study settings", async (t) => {
  const files = await fixture(t);
  const store = new SqliteStudyStore(files.databaseFile);
  const book = await store.createMyWordbook(CLIENT, { title: "Settings" });
  const preferences: WordbookStudyPreferences = {
    plan: { newWords: 24, dictation: 16, backlogReviews: 50 },
    modes: {
      new: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["self-rating", "meaning-choice"], exerciseTypesCustomized: true },
      review: { meaningPreference: "en", showExamples: true, showPhonetic: false, autoPlayAudio: true, exerciseTypes: ["self-rating", "meaning-choice"], exerciseTypesCustomized: true },
      dictation: {
        meaningPreference: "zh",
        showExamples: false,
        showPhonetic: false,
        autoPlayAudio: true,
        underlineMistakes: true,
        showMeaning: true,
        showCharacterMask: false,
      },
    },
  };
  await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: preferences });
  await store.updateStudySettings(CLIENT, {
    pronunciation: { accent: "us" },
    shortcuts: { unknown: "a", vague: "s", pronounce: "enter", known: "d", mastered: "r", flip: " ", dictationPronounce: "tab" },
  });
  store.close();

  const reopened = new SqliteStudyStore(files.databaseFile);
  assert.deepEqual((await reopened.getMyWordbook(CLIENT, book.id))?.studyPreferences, preferences);
  assert.deepEqual((await reopened.getStudySettings(CLIENT))?.pronunciation, { accent: "us" });
  assert.equal((await reopened.getStudySettings(CLIENT))?.shortcuts.unknown, "a");
  reopened.close();
});

test("SQLite persists round queues as rows and derives the current word after reopening", async (t) => {
  const files = await fixture(t);
  const store = new SqliteStudyStore(files.databaseFile);
  const book = await store.createMyWordbook(CLIENT, {
    title: "Round view",
    words: [{
      word: "resilient",
      phonetic: "/rɪˈzɪliənt/",
      source: "user",
      meanings: [{ pos: "adjective", definition: "able to recover" }],
    }],
  });
  const started = await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" });
  assert.ok(started?.round.currentWord);
  const roundId = started.round.id;
  store.close();

  const inspection = new Database(files.databaseFile, { readonly: true });
  assert.deepEqual(
    inspection.prepare("SELECT id, wordbook_id, revision FROM study_rounds WHERE client_id = ?").get(CLIENT),
    { id: roundId, wordbook_id: book.id, revision: 0 },
  );
  assert.equal(
    (inspection.prepare("SELECT COUNT(*) AS count FROM study_round_tasks WHERE round_id = ?").get(roundId) as { count: number }).count,
    started.round.queue.length,
  );
  assert.equal((inspection.prepare("SELECT data_json FROM clients WHERE client_id = ?").get(CLIENT) as { data_json: string }).data_json, "{}");
  inspection.close();

  const reopened = new SqliteStudyStore(files.databaseFile);
  const restored = await reopened.getStudyRound(CLIENT, roundId);
  assert.equal(restored?.currentWord?.word, "resilient");
  assert.equal(restored?.currentWord?.id, restored?.queue[0]?.wordId);
  reopened.close();
});

test("SQLite exposes constrained, queryable user/session/catalog rows", async (t) => {
  const files = await fixture(t);
  const store = new SqliteStudyStore(files.databaseFile, { now: () => new Date("2026-07-27T00:00:00.000Z") });

  const created = await store.createUser("Learner", "scrypt:test-hash", CLIENT);
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  await store.createSession("token-hash", created.user.id, "2026-08-27T00:00:00.000Z");
  await store.createSession("other-token-hash", created.user.id, "2026-08-27T00:00:00.000Z");
  const privateBook = await store.createMyWordbook(CLIENT, { title: "Queryable" });
  const catalog = await store.uploadCatalog(CLIENT, {
    sourceWordbookId: privateBook.id,
    visibility: "private",
    author: { userId: created.user.id, username: created.user.username },
  });
  assert.ok(catalog);

  const inspection = new Database(files.databaseFile);
  assert.deepEqual(
    inspection.prepare("SELECT username, client_id, role FROM users").get(),
    { username: "Learner", client_id: CLIENT, role: "user" },
  );
  assert.deepEqual(
    inspection.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?").get("token-hash"),
    { user_id: created.user.id, expires_at: "2026-08-27T00:00:00.000Z" },
  );
  assert.equal(
    (await store.updateUserPassword(created.user.id, "scrypt:updated-hash", "token-hash"))?.passwordHash,
    "scrypt:updated-hash",
  );
  assert.deepEqual(
    inspection.prepare("SELECT password_hash FROM users WHERE id = ?").get(created.user.id),
    { password_hash: "scrypt:updated-hash" },
  );
  assert.deepEqual(
    inspection.prepare("SELECT token_hash FROM sessions ORDER BY token_hash").all(),
    [{ token_hash: "token-hash" }],
  );
  assert.deepEqual(
    inspection.prepare("SELECT owner_client_id, author_user_id, visibility, title FROM catalog").get(),
    {
      owner_client_id: CLIENT,
      author_user_id: created.user.id,
      visibility: "private",
      title: "Queryable",
    },
  );
  assert.throws(
    () => inspection.prepare("INSERT INTO users(id, username, password_hash, client_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
      "user-duplicate",
      "learner",
      "hash",
      "client-sqlite-0002",
      "2026-07-27T00:00:00.000Z",
    ),
    /UNIQUE constraint failed/,
  );
  inspection.close();
  store.close();
});

test("SQLite persists v6 revisions and contributions with indexes and catalog cascades", async (t) => {
  const files = await fixture(t);
  const publisherClient = "client-sqlite-publisher";
  const contributorClient = "client-sqlite-contributor";
  const store = new SqliteStudyStore(files.databaseFile);
  const publisherResult = await store.createUser("Publisher", "hash", publisherClient);
  const contributorResult = await store.createUser("Contributor", "hash", contributorClient);
  assert.equal(publisherResult.kind, "created");
  assert.equal(contributorResult.kind, "created");
  if (publisherResult.kind !== "created" || contributorResult.kind !== "created") return;
  const publisher = { userId: publisherResult.user.id, username: publisherResult.user.username };
  const contributor = { userId: contributorResult.user.id, username: contributorResult.user.username };
  const source = await store.createMyWordbook(publisherClient, {
    title: "Versioned",
    words: [{
      word: "alpha",
      phonetic: "/alpha/",
      meanings: [{ pos: "noun", definition: "alpha" }],
      source: "user",
      zhMeaning: "甲",
      zhMeaningSource: "user",
    }],
  });
  const catalog = await store.uploadCatalog(publisherClient, {
    sourceWordbookId: source.id,
    visibility: "public",
    author: publisher,
  });
  assert.ok(catalog);
  const joined = await store.addCatalogToMine(contributorClient, catalog.id);
  assert.ok(joined);
  const words = await store.listWords(contributorClient, joined.wordbook.id);
  await store.updateWord(contributorClient, joined.wordbook.id, words![0]!.id, { zhMeaning: "改进后的甲" });
  const preview = await store.getContributionPreview(contributorClient, contributor.userId, joined.wordbook.id);
  assert.ok(preview);
  const created = await store.createContribution(contributorClient, contributor, catalog.id, {
    title: "完善释义",
    expectedSourceUpdatedAt: preview.expectedSourceUpdatedAt,
    expectedHeadRevisionId: preview.expectedHeadRevisionId,
  });
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  assert.equal((await store.mergeContribution(publisherClient, publisher, catalog.id, created.contribution.id, {})).kind, "updated");
  store.close();

  const reopened = new SqliteStudyStore(files.databaseFile);
  const revisions = await reopened.listCatalogRevisions(publisherClient, publisher.userId, catalog.id, {});
  const contributions = await reopened.listCatalogContributions(publisherClient, publisher.userId, catalog.id, {});
  assert.deepEqual(revisions?.items.map((revision) => revision.kind).sort(), ["initial", "merge"]);
  assert.deepEqual(contributions?.items.map((contribution) => contribution.status), ["merged"]);
  reopened.close();

  const inspection = new Database(files.databaseFile);
  const revisionIndexes = (inspection.prepare("PRAGMA index_list(catalog_revisions)").all() as Array<{ name: string }>).map((index) => index.name);
  const contributionIndexes = (inspection.prepare("PRAGMA index_list(catalog_contributions)").all() as Array<{ name: string }>).map((index) => index.name);
  assert.ok(revisionIndexes.includes("catalog_revisions_catalog_created_idx"));
  assert.ok(contributionIndexes.includes("catalog_contributions_catalog_status_idx"));
  assert.ok(contributionIndexes.includes("catalog_contributions_contributor_status_idx"));
  inspection.close();

  const deleting = new SqliteStudyStore(files.databaseFile);
  assert.equal(await deleting.deleteCatalogUpload(publisherClient, catalog.id), true);
  deleting.close();
  const afterDelete = new Database(files.databaseFile, { readonly: true });
  assert.equal((afterDelete.prepare("SELECT COUNT(*) AS count FROM catalog_revisions").get() as { count: number }).count, 0);
  assert.equal((afterDelete.prepare("SELECT COUNT(*) AS count FROM catalog_contributions").get() as { count: number }).count, 0);
  afterDelete.close();
});

test("SQLite reloads cached account state after an external administrator update", async (t) => {
  const files = await fixture(t);
  const serverStore = new SqliteStudyStore(files.databaseFile);
  const adminStore = new SqliteStudyStore(files.databaseFile);

  try {
    const created = await serverStore.createUser("Operator", "scrypt:test-hash", CLIENT);
    assert.equal(created.kind, "created");
    if (created.kind !== "created") return;
    await serverStore.createSession(
      "operator-session",
      created.user.id,
      "2026-08-27T00:00:00.000Z",
    );
    assert.equal((await serverStore.getUserByUsername("Operator"))?.role, "user");

    assert.equal((await adminStore.setUserRole("Operator", "admin"))?.role, "admin");
    assert.equal((await serverStore.getUserByUsername("Operator"))?.role, "admin");
    assert.equal(
      (await serverStore.getSession(
        "operator-session",
        new Date("2026-07-29T00:00:00.000Z"),
      ))?.user.role,
      "admin",
    );
  } finally {
    serverStore.close();
    adminStore.close();
  }
});

test("SQLite reads avatar BLOBs lazily and refreshes account metadata across store instances", async (t) => {
  const files = await fixture(t);
  const serverStore = new SqliteStudyStore(files.databaseFile, { now: () => new Date("2026-08-08T08:00:00.000Z") });
  const writerStore = new SqliteStudyStore(files.databaseFile, { now: () => new Date("2026-08-08T08:01:00.000Z") });
  try {
    const created = await serverStore.createUser("AvatarOwner", "scrypt:test-hash", CLIENT);
    assert.equal(created.kind, "created");
    if (created.kind !== "created") return;
    await serverStore.createSession("avatar-session", created.user.id, "2026-09-08T00:00:00.000Z");
    const first = await serverStore.setUserAvatar(created.user.id, {
      mimeType: "image/png",
      dataBase64: AVATAR_BYTES.toString("base64"),
    });
    assert.ok(first?.avatarVersion);
    assert.deepEqual((await serverStore.getUserAvatar(created.user.id))?.dataBase64, AVATAR_BYTES.toString("base64"));
    assert.equal(
      (await serverStore.getSession("avatar-session", new Date("2026-08-08T08:00:30.000Z")))?.user.avatarVersion,
      first?.avatarVersion,
    );

    const replaced = await writerStore.setUserAvatar(created.user.id, {
      mimeType: "image/jpeg",
      dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xdb]).toString("base64"),
    });
    assert.notEqual(replaced?.avatarVersion, first?.avatarVersion);
    assert.equal(
      (await serverStore.getSession("avatar-session", new Date("2026-08-08T08:01:30.000Z")))?.user.avatarVersion,
      replaced?.avatarVersion,
    );

    const inspection = new Database(files.databaseFile, { readonly: true });
    assert.deepEqual(
      inspection.prepare("SELECT typeof(data) AS storage, length(data) AS bytes FROM user_avatars WHERE user_id = ?").get(created.user.id),
      { storage: "blob", bytes: 4 },
    );
    inspection.close();

    assert.equal(await serverStore.deleteUser(created.user.id), true);
    const afterDelete = new Database(files.databaseFile, { readonly: true });
    assert.equal((afterDelete.prepare("SELECT COUNT(*) AS count FROM user_avatars").get() as { count: number }).count, 0);
    afterDelete.close();
  } finally {
    serverStore.close();
    writerStore.close();
  }
});

test("SQLite adds a safe user role to databases created before role authorization", async (t) => {
  const files = await fixture(t);
  const legacy = new Database(files.databaseFile);
  legacy.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      client_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    INSERT INTO users VALUES (
      'user-legacy', 'Waterfak3r', 'scrypt:test-hash',
      'client-legacy-0001', '2026-07-27T00:00:00.000Z'
    );
  `);
  legacy.close();

  const store = new SqliteStudyStore(files.databaseFile);
  const user = await store.getUserByUsername("Waterfak3r");
  assert.equal(user?.role, "user");
  assert.equal((await store.setUserRole("Waterfak3r", "admin"))?.role, "admin");
  assert.ok((await store.setUserAvatar("user-legacy", {
    mimeType: "image/png",
    dataBase64: AVATAR_BYTES.toString("base64"),
  }))?.avatarVersion);
  store.close();

  const inspection = new Database(files.databaseFile, { readonly: true });
  assert.deepEqual(
    inspection.prepare("SELECT role, (SELECT COUNT(*) FROM user_avatars) AS avatars FROM users WHERE id = 'user-legacy'").get(),
    { role: "admin", avatars: 1 },
  );
  inspection.close();
});

test("SQLite online backups are complete and pass integrity checks", async (t) => {
  const files = await fixture(t);
  const backupFile = path.join(files.directory, "backup", "study.sqlite");
  const store = new SqliteStudyStore(files.databaseFile);
  const wordbook = await store.createMyWordbook(CLIENT, {
    title: "Backed up",
    words: [{ word: "durable", phonetic: "", source: "user", meanings: [{ pos: "adjective", definition: "able to last" }] }],
  });
  const round = await store.startStudyRound(CLIENT, { wordbookId: wordbook.id, mode: "new" });
  assert.ok(round?.round.queue[0]);
  const answered = await store.answerStudyRound(CLIENT, round!.round.id, {
    taskId: round!.round.queue[0]!.id,
    response: "vague",
    operationId: "backup-operation",
    revision: round!.round.revision,
  });
  assert.equal(answered.kind, "updated");
  const user = await store.createUser("BackupAvatar", "hash", CLIENT);
  assert.equal(user.kind, "created");
  if (user.kind !== "created") return;
  await store.setUserAvatar(user.user.id, { mimeType: "image/png", dataBase64: AVATAR_BYTES.toString("base64") });
  await store.checkHealth();
  await store.backup(backupFile);
  store.close();

  const backup = new SqliteStudyStore(backupFile);
  assert.deepEqual((await backup.listMyWordbooks(CLIENT, false)).map((book) => book.title), ["Backed up"]);
  assert.equal((await backup.getStudyRound(CLIENT, round!.round.id))?.processedOperationIds[0], "backup-operation");
  assert.equal((await backup.getDashboard(CLIENT, wordbook.id))?.recentActivity.length, 1);
  assert.equal((await backup.getUserAvatar(user.user.id))?.dataBase64, AVATAR_BYTES.toString("base64"));
  await backup.checkHealth();
  backup.close();

  const inspection = new Database(backupFile, { readonly: true });
  assert.deepEqual(inspection.pragma("foreign_key_check"), []);
  assert.equal((inspection.prepare("SELECT COUNT(*) AS count FROM study_events").get() as { count: number }).count, 1);
  assert.equal((inspection.prepare("SELECT COUNT(*) AS count FROM study_states").get() as { count: number }).count, 1);
  assert.equal((inspection.prepare("SELECT COUNT(*) AS count FROM study_round_tasks").get() as { count: number }).count, 1);
  inspection.close();
});

test("direct SQL session, user lookup, password revocation, delete cascade, and client merge stay consistent", async (t) => {
  const { databaseFile } = await fixture(t);
  let clock = new Date("2026-04-01T08:00:00.000Z");
  const store = new SqliteStudyStore(databaseFile, { now: () => clock });
  try {
    const anonClient = "anon-merge-source";
    const accountClient = "account-merge-home";
    const anonBook = await store.createMyWordbook(anonClient, {
      title: "Anon Book",
      words: [{ word: "resilient", phonetic: "/rɪˈzɪliənt/", source: "user", zhMeaning: "a. 有弹性的", meanings: [{ pos: "adjective", definition: "able to recover" }] }],
    });
    const created = await store.createUser("AliceTester", "hash-v1", accountClient);
    assert.equal(created.kind, "created");
    if (created.kind !== "created") return;

    await store.setUserAvatar(created.user.id, { mimeType: "image/png", dataBase64: AVATAR_BYTES.toString("base64") });
    const byName = await store.getUserByUsername("alicetester");
    const byId = await store.getUserById(created.user.id);
    const byClient = await store.getUserByClientId(accountClient);
    assert.equal(byName?.id, created.user.id);
    assert.ok(byName?.avatarVersion);
    assert.deepEqual(byId, byName);
    assert.deepEqual(byClient, byName);

    const expires = "2026-05-01T08:00:00.000Z";
    await store.createSession("tok-a", created.user.id, expires);
    await store.createSession("tok-b", created.user.id, expires);
    await store.createSession("tok-expired", created.user.id, "2026-03-31T08:00:00.000Z");

    assert.equal((await store.getSession("tok-a", clock))?.user.id, created.user.id);
    assert.equal(await store.getSession("tok-expired", clock), null);

    // Merge anonymous client data into the account home while active sessions exist.
    await store.mergeClients(anonClient, accountClient);
    assert.deepEqual((await store.listMyWordbooks(accountClient, false)).map((b) => b.title), ["Anon Book"]);
    assert.equal((await store.listMyWordbooks(anonClient, false)).length, 0);
    // Active sessions survive a BaseStore.mutate() merge untouched.
    assert.equal((await store.getSession("tok-a", clock))?.user.id, created.user.id);
    assert.equal((await store.getSession("tok-b", clock))?.user.id, created.user.id);

    // Password change keeps tok-a and revokes tok-b.
    const updated = await store.updateUserPassword(created.user.id, "hash-v2", "tok-a");
    assert.equal(updated?.passwordHash, "hash-v2");
    assert.equal((await store.getSession("tok-a", clock))?.user.passwordHash, "hash-v2");
    assert.equal(await store.getSession("tok-b", clock), null);

    // Explicit logout removes tok-a; fresh session is removed by user deletion cascade.
    await store.deleteSession("tok-a");
    assert.equal(await store.getSession("tok-a", clock), null);
    await store.createSession("tok-c", created.user.id, expires);
    assert.equal((await store.getSession("tok-c", clock))?.user.id, created.user.id);
    assert.equal(await store.deleteUser(created.user.id), true);
    assert.equal(await store.getSession("tok-c", clock), null);
    assert.equal(await store.getUserById(created.user.id), null);
    assert.equal(anonBook.wordCount, 1);
  } finally {
    store.close();
  }
});

test("SQLite getDashboard, listWordPage, and deduplicated Chinese POS options match BaseStore semantics", async (t) => {
  const { databaseFile } = await fixture(t);
  let clock = new Date("2026-04-10T09:00:00.000Z");
  const store = new SqliteStudyStore(databaseFile, { now: () => clock });
  try {
    const words = [
      { word: "prevalent", phonetic: "/ˈprevələnt/", source: "user" as const, zhMeaning: "a. 普遍的, 流行的", meanings: [{ pos: "adjective", definition: "widespread in a particular area" }] },
      { word: "prevent", phonetic: "/prɪˈvent/", source: "user" as const, zhMeaning: "vt. 预防, 阻止", meanings: [{ pos: "verb", definition: "keep from happening" }] },
      { word: "preview", phonetic: "/ˈpriːvjuː/", source: "user" as const, zhMeaning: "n. 预览", meanings: [{ pos: "noun", definition: "an advance viewing" }] },
      { word: "previous", phonetic: "/ˈpriːviəs/", source: "user" as const, zhMeaning: "先前的", meanings: [{ pos: "adjective", definition: "existing before in time" }] },
    ];
    const book = await store.createMyWordbook(CLIENT, { title: "Read Fast Path", words });
    const pageAll = await store.listWordPage(CLIENT, book.id, { page: 1, pageSize: 2 });
    assert.equal(pageAll?.total, 4);
    assert.equal(pageAll?.totalPages, 2);
    assert.equal(pageAll?.items.length, 2);
    assert.deepEqual(pageAll?.levelCounts, { l0: 4, l1: 0, l2: 0, l3: 0, l4: 0 });

    const firstWord = pageAll!.items[0]!;
    await store.recordEvent(CLIENT, { kind: "new", wordbookId: book.id, wordId: firstWord.id, verdict: "know" });

    const pageL1 = await store.listWordPage(CLIENT, book.id, { page: 1, pageSize: 10, level: 1 });
    assert.equal(pageL1?.total, 1);
    assert.equal(pageL1?.items[0]?.word, "prevalent");
    const pageSearch = await store.listWordPage(CLIENT, book.id, { page: 1, pageSize: 10, q: "预览" });
    assert.equal(pageSearch?.total, 1);
    assert.equal(pageSearch?.items[0]?.word, "preview");

    const dashboard = await store.getDashboard(CLIENT, book.id);
    assert.equal(dashboard?.wordbook.wordCount, 4);
    assert.equal(dashboard?.wordbook.progress.levels.l1, 1);
    assert.equal(dashboard?.wordbook.reviewDueCount, 0);
    assert.equal(dashboard?.todayPlan.new.completed, 1);
    assert.equal(dashboard?.streakDays, 1);
    assert.equal(dashboard?.recentActivity.length, 1);
    assert.equal(dashboard?.recentActivity[0]?.levelAfter, 1);
    assert.equal(dashboard?.recentActivity[0]?.pos, "adjective");
    assert.equal(dashboard?.recentActivity[0]?.definition, "a. 普遍的, 流行的");
    const listed = await store.listMyWordbooks(CLIENT, false);
    assert.equal(listed[0]?.reviewDueCount, 0);

    const studyPreferences: WordbookStudyPreferences = {
      plan: { newWords: 20, dictation: 15, backlogReviews: 50 },
      modes: {
        new: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["meaning-choice"] },
        review: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["meaning-choice"] },
        dictation: {
          meaningPreference: "zh",
          showExamples: false,
          showPhonetic: true,
          autoPlayAudio: true,
          underlineMistakes: true,
          showMeaning: true,
          showCharacterMask: false,
        },
      },
    };
    await store.updateMyWordbook(CLIENT, book.id, { studyPreferences });
    const started = await store.startStudyRound(CLIENT, {
      wordbookId: book.id,
      mode: "new",
      scope: "standard",
    });
    assert.ok(started);
    const options = await store.getStudyRoundTaskOptions(CLIENT, started!.round.id, started!.round.queue[0]!.id, "zh");
    assert.equal(options?.options.length, 4);
    const prevalentOption = options?.options.find((o) => o.word === "prevalent");
    const previousOption = options?.options.find((o) => o.word === "previous");
    if (prevalentOption) assert.equal(prevalentOption.pos, "");
    if (previousOption) assert.equal(previousOption.pos, "adjective");
  } finally {
    store.close();
  }
});

test("SqliteStudyStore preserves late look-alike distractors in large alphabetical wordbooks", async (t) => {
  const { databaseFile } = await fixture(t);
  const store = new SqliteStudyStore(databaseFile, { now: () => new Date("2026-10-01T12:00:00.000Z") });
  try {
    const words = [
      {
        word: "transform",
        phonetic: "/trænsˈfɔːrm/",
        meanings: [{ pos: "verb", definition: "change completely" }],
        zhMeaning: "转变；改造",
        source: "user" as const,
      },
      ...Array.from({ length: 1_500 }, (_, index) => ({
        word: `aba${String(index).padStart(4, "0")}wz`,
        phonetic: "",
        meanings: [{ pos: "noun", definition: `filler meaning ${index}` }],
        zhMeaning: `填充词义 ${index}`,
        source: "user" as const,
      })),
      {
        word: "transport",
        phonetic: "/trænˈspɔːrt/",
        meanings: [{ pos: "verb", definition: "carry across" }],
        zhMeaning: "运输；运送",
        source: "user" as const,
      },
      {
        word: "transplant",
        phonetic: "/trænsˈplænt/",
        meanings: [{ pos: "verb", definition: "move and plant elsewhere" }],
        zhMeaning: "移植",
        source: "user" as const,
      },
      {
        word: "translate",
        phonetic: "/trænsˈleɪt/",
        meanings: [{ pos: "verb", definition: "render into another language" }],
        zhMeaning: "翻译",
        source: "user" as const,
      },
    ];
    const book = await store.createMyWordbook(CLIENT, {
      title: "Large Alphabetical Book",
      words,
    });
    const studyPreferences: WordbookStudyPreferences = {
      // Book order keeps "transform" first; this test is about distractors, not dealing order.
      plan: { newWords: 20, dictation: 15, backlogReviews: 50, newWordOrder: "book" },
      modes: {
        new: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["meaning-choice"] },
        review: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["meaning-choice"] },
        dictation: {
          meaningPreference: "zh",
          showExamples: false,
          showPhonetic: true,
          autoPlayAudio: true,
          underlineMistakes: true,
          showMeaning: true,
          showCharacterMask: false,
        },
      },
    };
    await store.updateMyWordbook(CLIENT, book.id, { studyPreferences });
    const started = await store.startStudyRound(CLIENT, {
      wordbookId: book.id,
      mode: "new",
      scope: "standard",
    });
    assert.ok(started);
    const firstTask = started.round.queue[0]!;
    assert.equal(started.round.currentWord?.word, "transform");
    const options = await store.getStudyRoundTaskOptions(CLIENT, started.round.id, firstTask.id, "zh");
    assert.ok(options);
    assert.deepEqual(
      options.options.map((item) => item.word).sort(),
      ["transform", "translate", "transplant", "transport"],
    );
  } finally {
    store.close();
  }
});
