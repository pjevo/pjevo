-- The orchestrator owns one SQLite connection. Temporary tables let a room
-- change and its playback grants commit together, without saving invitations.
CREATE TEMP TABLE party_rooms(
 code TEXT PRIMARY KEY, host TEXT NOT NULL, lease TEXT UNIQUE,
 revision INTEGER NOT NULL DEFAULT 0, main TEXT, body TEXT NOT NULL);
-- The public QR carries only pair_id. Reading the invitation requires
-- the private receiver secret and the session that displayed the QR.
CREATE TEMP TABLE tv_pairings(
 pair_id TEXT PRIMARY KEY, receiver TEXT NOT NULL, session TEXT NOT NULL,
 expires INTEGER NOT NULL, code TEXT REFERENCES party_rooms ON DELETE CASCADE);
CREATE INDEX temp.pairing_expiry ON tv_pairings(expires);
CREATE TEMP TABLE party_devices(
 id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES party_rooms ON DELETE CASCADE, session TEXT NOT NULL,
 token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, touched INTEGER NOT NULL,
 active INTEGER NOT NULL DEFAULT 1);
CREATE INDEX temp.devices_by_room ON party_devices(code);
CREATE INDEX temp.devices_by_time ON party_devices(touched);
CREATE TEMP TABLE party_turns(
 ticket TEXT PRIMARY KEY, device TEXT NOT NULL UNIQUE REFERENCES party_devices ON DELETE CASCADE,
 lease TEXT NOT NULL, touched INTEGER NOT NULL);
CREATE INDEX temp.turns_by_lease ON party_turns(lease);

-- A shared reservation has no individual session. A restart loses the
-- temporary tickets, so release any remaining holds before accepting plays.
UPDATE credit_reservations SET closed=1, state=CASE WHEN state='held' THEN 'released' ELSE state END
 WHERE kind='play' AND session IS NULL AND closed=0;
CREATE TEMP TRIGGER close_party_lease AFTER DELETE ON party_turns
 WHEN NOT EXISTS(SELECT 1 FROM party_turns WHERE lease=OLD.lease) BEGIN
 UPDATE credit_reservations SET closed=1, state=CASE WHEN state='held' THEN 'released' ELSE state END
 WHERE id=OLD.lease AND closed=0 AND session IS NULL AND kind='play';
END;
CREATE TEMP TRIGGER expire_party_tickets AFTER UPDATE OF closed ON credit_reservations
 WHEN NEW.kind='play' AND NEW.session IS NULL AND NEW.closed=1 BEGIN
 DELETE FROM party_turns WHERE lease=NEW.id;
 -- A paid performance survives a gap between devices. A released hold
 -- needs a new reservation if playback resumes.
 UPDATE party_rooms SET lease=NULL WHERE lease=NEW.id AND NEW.state!='spent';
END;
CREATE TEMP TRIGGER disconnect_party AFTER DELETE ON sessions BEGIN
 DELETE FROM party_devices WHERE session=OLD.id;
 DELETE FROM tv_pairings WHERE session=OLD.id;
END;
-- A backgrounded tab loses its speaker and its media ticket, but keeps
-- its private membership. A returning device never displaces a live main.
CREATE TEMP TRIGGER sleep_party_device AFTER UPDATE OF active ON party_devices
 WHEN OLD.active=1 AND NEW.active=0 BEGIN
 DELETE FROM party_turns WHERE device=OLD.id;
 UPDATE party_rooms SET revision=revision+1,
    body=CASE
        WHEN main=OLD.id THEN json_remove(body,'$.mainAt','$.stageTiming','$.stageOutput','$.soundCheck')
        WHEN json_extract(body,'$.soundCheck.from')=OLD.id THEN json_remove(body,'$.soundCheck')
        ELSE body END,
    main=CASE WHEN main=OLD.id THEN
    (SELECT id FROM party_devices WHERE code=OLD.code AND active=1 ORDER BY rowid LIMIT 1)
    ELSE main END WHERE code=OLD.code;
 -- Limit saved memberships per room. Prefer the sponsor's devices so
 -- a succession of guest arrivals cannot evict the last host.
 DELETE FROM party_devices WHERE id IN (
    SELECT d.id FROM party_devices d JOIN party_rooms r USING(code)
    LEFT JOIN sessions s ON s.id=d.session WHERE d.code=OLD.code AND d.active=0
    ORDER BY (s.owner=r.host) DESC,d.touched DESC,d.rowid DESC LIMIT -1 OFFSET 24);
END;
CREATE TEMP TRIGGER remove_party_device AFTER DELETE ON party_devices BEGIN
 UPDATE party_rooms SET revision=revision+1,
    body=CASE
        WHEN main=OLD.id THEN json_remove(body,'$.mainAt','$.stageTiming','$.stageOutput','$.soundCheck')
        WHEN json_extract(body,'$.soundCheck.from')=OLD.id THEN json_remove(body,'$.soundCheck')
        ELSE body END,
    main=CASE WHEN main=OLD.id THEN
    (SELECT id FROM party_devices WHERE code=OLD.code AND active=1 ORDER BY rowid LIMIT 1)
    ELSE main END WHERE code=OLD.code;
 -- Explicit departure and session revocation end sponsorship. In the
 -- account-free desktop mode all devices are local.
 DELETE FROM party_rooms WHERE code=OLD.code AND (
   NOT EXISTS(SELECT 1 FROM party_devices WHERE code=OLD.code) OR (host!='' AND NOT EXISTS(
    SELECT 1 FROM party_devices d JOIN sessions s ON s.id=d.session
    WHERE d.code=OLD.code AND s.owner=party_rooms.host)));
END;
