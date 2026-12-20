-- The orchestrator owns one SQLite connection. Temporary tables let a room
-- change and its playback grants commit together, without saving invitations.
CREATE TEMP TABLE party_rooms(
 code TEXT PRIMARY KEY, host TEXT NOT NULL, lease TEXT UNIQUE,
 revision INTEGER NOT NULL DEFAULT 0, main TEXT, body TEXT NOT NULL);
CREATE TEMP TABLE party_devices(
 id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES party_rooms ON DELETE CASCADE, session TEXT NOT NULL,
 token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, touched INTEGER NOT NULL);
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
END;
CREATE TEMP TRIGGER remove_party_device AFTER DELETE ON party_devices BEGIN
 UPDATE party_rooms SET revision=revision+1, main=CASE WHEN main=OLD.id THEN
    (SELECT id FROM party_devices WHERE code=OLD.code ORDER BY rowid LIMIT 1)
    ELSE main END WHERE code=OLD.code;
 -- Never let other accounts keep spending after the last host device
 -- leaves. In the account-free desktop mode all devices are local.
 DELETE FROM party_rooms WHERE code=OLD.code AND (main IS NULL OR (host!='' AND NOT EXISTS(
    SELECT 1 FROM party_devices d JOIN sessions s ON s.id=d.session
    WHERE d.code=OLD.code AND s.owner=party_rooms.host)));
END;
