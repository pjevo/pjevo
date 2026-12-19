CREATE TABLE IF NOT EXISTS accounts(
 id TEXT PRIMARY KEY, registered INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL DEFAULT 'Guest',
 avatar TEXT NOT NULL DEFAULT '🎤', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 digest TEXT UNIQUE NOT NULL, device TEXT NOT NULL, expires INTEGER NOT NULL, verified INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS account_sessions ON sessions(owner);
CREATE TABLE IF NOT EXISTS passkeys(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 credential BLOB UNIQUE NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS recovery_codes(
 digest TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS personal_songs(
 owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 song TEXT NOT NULL REFERENCES songs ON DELETE CASCADE,
 liked INTEGER NOT NULL DEFAULT 0, played INTEGER, plays INTEGER NOT NULL DEFAULT 0,
 requested INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(owner,song));
CREATE INDEX IF NOT EXISTS personal_by_song ON personal_songs(song);
CREATE TABLE IF NOT EXISTS user_playlists(
 playlist TEXT PRIMARY KEY REFERENCES playlists ON DELETE CASCADE,
 owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS preferences(
 owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner,key));
CREATE TABLE IF NOT EXISTS account_limits(
 key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);

-- The grant period includes the plan. Upgrading replaces the guest allowance.
-- Only this period's monthly column counts, while the other columns accumulate.
CREATE TABLE IF NOT EXISTS credit_ledger(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 at INTEGER NOT NULL, period TEXT NOT NULL, reason TEXT NOT NULL, song TEXT,
 monthly INTEGER NOT NULL, earned INTEGER NOT NULL, purchased INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ledger_owner ON credit_ledger(owner,at);
CREATE TABLE IF NOT EXISTS credit_reservations(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('play','request')), song TEXT NOT NULL,
 created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held','spent','released')),
 period TEXT NOT NULL, monthly INTEGER NOT NULL, earned INTEGER NOT NULL, purchased INTEGER NOT NULL,
 session TEXT, elapsed INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0);
-- Upgrade the single-payer index without disturbing in-flight holds.
DROP INDEX IF EXISTS pending_song;
CREATE UNIQUE INDEX IF NOT EXISTS pending_song_owner ON credit_reservations(song,owner) WHERE kind='request' AND state='held';
CREATE UNIQUE INDEX IF NOT EXISTS active_play ON credit_reservations(owner) WHERE kind='play' AND closed=0;
CREATE INDEX IF NOT EXISTS held_by_account ON credit_reservations(owner,state);
-- Replace the legacy pair in the schema transaction. Zero-price reviewer
-- leases retain their lifecycle without adding fake purchases or refunds.
DROP TRIGGER IF EXISTS credit_hold;
DROP TRIGGER IF EXISTS credit_settle;
CREATE TRIGGER credit_hold AFTER INSERT ON credit_reservations
WHEN NEW.monthly+NEW.earned+NEW.purchased>0 BEGIN
 INSERT INTO credit_ledger(id,owner,at,period,reason,song,monthly,earned,purchased)
 VALUES('hold:'||NEW.id,NEW.owner,NEW.created,NEW.period,NEW.kind||' reserved',NEW.song,-NEW.monthly,-NEW.earned,-NEW.purchased);
END;
CREATE TRIGGER IF NOT EXISTS immutable_credit_entries BEFORE UPDATE ON credit_ledger
 BEGIN SELECT RAISE(ABORT,'Credit entries are immutable'); END;
-- Post settlement or reversal in the exact transaction changing state.
-- Release to the ORIGINAL period so expired monthly credits cannot reappear.
CREATE TRIGGER credit_settle AFTER UPDATE OF state ON credit_reservations
WHEN OLD.state='held' AND NEW.state!='held' AND NEW.monthly+NEW.earned+NEW.purchased>0 BEGIN
 INSERT INTO credit_ledger(id,owner,at,period,reason,song,monthly,earned,purchased)
 VALUES('end:'||NEW.id,NEW.owner,CAST(unixepoch('subsec')*1000 AS INTEGER),NEW.period,NEW.kind||' '||NEW.state,NEW.song,
 CASE WHEN NEW.state='released' THEN NEW.monthly ELSE 0 END,
 CASE WHEN NEW.state='released' THEN NEW.earned ELSE 0 END,
 CASE WHEN NEW.state='released' THEN NEW.purchased ELSE 0 END);
END;
CREATE TRIGGER IF NOT EXISTS request_finished AFTER UPDATE OF body ON songs
WHEN json_extract(NEW.body,'$.status') IN ('ready','failed','requested') BEGIN
 UPDATE credit_reservations SET state=CASE WHEN json_extract(NEW.body,'$.status')='ready' THEN 'spent' ELSE 'released' END,closed=1
 WHERE kind='request' AND song=NEW.id AND state='held';
END;
CREATE TRIGGER IF NOT EXISTS request_removed BEFORE DELETE ON songs BEGIN
 UPDATE credit_reservations SET state='released',closed=1 WHERE song=OLD.id AND state='held';
END;
-- Only first submissions can be canceled. Claiming the separator removes
-- this row permanently, even if a retry later returns the song to Queued.
CREATE TABLE IF NOT EXISTS pending_requests(
 song TEXT PRIMARY KEY REFERENCES songs ON DELETE CASCADE);
CREATE TRIGGER IF NOT EXISTS finish_pending_request AFTER UPDATE OF body ON songs
WHEN json_extract(NEW.body,'$.status') IN ('failed','ready')
 BEGIN DELETE FROM pending_requests WHERE song=NEW.id; END;
-- Retain anonymous duplicate protection when a contributor deletes their account.
CREATE TABLE IF NOT EXISTS rewarded_issues(
 song TEXT NOT NULL, version TEXT NOT NULL, reason TEXT NOT NULL, location INTEGER NOT NULL,
 PRIMARY KEY(song,version,reason,location));
CREATE TABLE IF NOT EXISTS uploaded_recordings(
 digest TEXT PRIMARY KEY, song TEXT NOT NULL UNIQUE REFERENCES songs ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS issue_reports(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
 song TEXT NOT NULL, version TEXT NOT NULL, repair TEXT NOT NULL, reason TEXT NOT NULL,
 position REAL, location INTEGER NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', decided INTEGER, reviewer TEXT,
 UNIQUE(owner,song,version,reason,location));
CREATE UNIQUE INDEX IF NOT EXISTS one_reward ON issue_reports(song,version,reason,location) WHERE status='approved';
CREATE INDEX IF NOT EXISTS by_reporter ON issue_reports(owner,status);
CREATE INDEX IF NOT EXISTS review_inbox ON issue_reports(status,created);

INSERT OR IGNORE INTO rewarded_issues SELECT song,version,reason,location FROM issue_reports WHERE status='approved';
CREATE TRIGGER IF NOT EXISTS remember_issue AFTER UPDATE OF status ON issue_reports
WHEN NEW.status='approved' AND OLD.status!='approved' BEGIN
 INSERT INTO rewarded_issues VALUES(NEW.song,NEW.version,NEW.reason,NEW.location);
END;
