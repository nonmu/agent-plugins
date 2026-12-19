import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MIGRATIONS, migrate, openDb } from '../src/db.ts';
import { tempDir } from './helpers.ts';

const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

describe('schema versioning', () => {
  it('brings a new DB to the latest version', () => {
    const db = openDb(join(tempDir(), 'a.db'), { create: true });
    assert.equal(version(db), MIGRATIONS.length);
    db.close();
  });

  it('upgrades a v1 DB to add summary tables, keeping its rows', () => {
    const path = join(tempDir(), 'a.db');
    const old = new DatabaseSync(path);
    migrate(old, MIGRATIONS.slice(0, 1));
    old.exec(`INSERT INTO sessions (session_id) VALUES ('kept')`);
    assert.equal(version(old), 1);
    old.close();

    const db = openDb(path, { create: false });
    assert.equal(version(db), MIGRATIONS.length);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
    assert.deepEqual(db.prepare('SELECT * FROM session_summaries').all(), []);
    assert.deepEqual(db.prepare('SELECT * FROM decisions').all(), []);
    db.close();
  });

  it('applies only migrations added since the last open, keeping data', () => {
    const path = join(tempDir(), 'a.db');
    const db = openDb(path, { create: true });
    db.exec(`INSERT INTO sessions (session_id) VALUES ('kept')`);
    migrate(db, [...MIGRATIONS, 'CREATE TABLE future_table (id INTEGER)']);
    assert.equal(version(db), MIGRATIONS.length + 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
    assert.doesNotThrow(() => db.prepare('SELECT * FROM future_table').all());
    db.close();
  });

  it('rolls back a failing migration and leaves the version unchanged', () => {
    const db = openDb(join(tempDir(), 'a.db'), { create: true });
    assert.throws(() => migrate(db, [...MIGRATIONS, 'CREATE TABLE half (x); NOT SQL']));
    assert.equal(version(db), MIGRATIONS.length);
    assert.throws(() => db.prepare('SELECT * FROM half').all());
    db.close();
  });

  it('refuses a DB newer than this build', () => {
    const path = join(tempDir(), 'a.db');
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    db.close();
    assert.throws(() => openDb(path, { create: false }), /newer/);
  });

  it('refuses a missing DB unless asked to create it', () => {
    assert.throws(() => openDb(join(tempDir(), 'none.db'), { create: false }), /not found/);
  });
});
