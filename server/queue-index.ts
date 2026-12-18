import type { DatabaseSync } from 'node:sqlite'

// Materialize only routing fields, never message bodies. SQLite maintains them inside
// the originating write transaction, including imports and multi-ticket rollbacks.
export function installQueue(db:DatabaseSync) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS watches_by_staff ON watches(staffId,ticket);
    CREATE INDEX IF NOT EXISTS by_created ON tickets(createdAt DESC,id DESC);
    CREATE INDEX IF NOT EXISTS by_recent ON tickets(updatedAt DESC,id DESC);
    CREATE INDEX IF NOT EXISTS by_status_time ON tickets(status,updatedAt DESC,id DESC);
    CREATE TABLE IF NOT EXISTS queue_index(ticket TEXT PRIMARY KEY, status TEXT NOT NULL, assignee INTEGER, deadline INTEGER) STRICT;
    CREATE INDEX IF NOT EXISTS by_deadline ON queue_index(deadline) WHERE deadline IS NOT NULL;
    CREATE INDEX IF NOT EXISTS by_owner ON queue_index(assignee,status);
    CREATE TABLE IF NOT EXISTS queue_counts(bucket TEXT PRIMARY KEY, n INTEGER NOT NULL) STRICT;
    CREATE VIEW IF NOT EXISTS routing AS SELECT t.id ticket,t.status,o.assignee,
      o.waitingSince+60000*json_extract(p.json,'$.minutes.'||t.priority) deadline
      FROM tickets t JOIN ops o ON o.ticket=t.id JOIN policy p ON p.id=1;
    CREATE TRIGGER IF NOT EXISTS queue_add AFTER INSERT ON queue_index BEGIN
      INSERT INTO queue_counts VALUES(NEW.status,1) ON CONFLICT(bucket) DO UPDATE SET n=n+1;
      INSERT INTO queue_counts SELECT coalesce(cast(NEW.assignee AS TEXT),'unassigned'),1 WHERE NEW.status!='closed'
        ON CONFLICT(bucket) DO UPDATE SET n=n+1;
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sub AFTER DELETE ON queue_index BEGIN
      UPDATE queue_counts SET n=n-1 WHERE bucket=OLD.status;
      UPDATE queue_counts SET n=n-1 WHERE bucket=coalesce(cast(OLD.assignee AS TEXT),'unassigned') AND OLD.status!='closed';
    END;
    CREATE TRIGGER IF NOT EXISTS route_create AFTER INSERT ON ops BEGIN
      INSERT INTO queue_index SELECT * FROM routing WHERE ticket=NEW.ticket;
    END;
    CREATE TRIGGER IF NOT EXISTS route_change AFTER UPDATE OF assignee,waitingSince ON ops BEGIN
      DELETE FROM queue_index WHERE ticket=OLD.ticket;
      INSERT INTO queue_index SELECT * FROM routing WHERE ticket=NEW.ticket;
    END;
    CREATE TRIGGER IF NOT EXISTS route_remove AFTER DELETE ON ops BEGIN
      DELETE FROM queue_index WHERE ticket=OLD.ticket;
    END;
    CREATE TRIGGER IF NOT EXISTS route_ticket AFTER UPDATE OF status,priority ON tickets BEGIN
      DELETE FROM queue_index WHERE ticket=NEW.id;
      INSERT INTO queue_index SELECT * FROM routing WHERE ticket=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS route_policy AFTER UPDATE OF json ON policy BEGIN
      UPDATE queue_index SET deadline=(SELECT deadline FROM routing WHERE ticket=queue_index.ticket) WHERE deadline IS NOT NULL;
    END;
  `)
  if (!db.prepare('SELECT 1 FROM queue_index LIMIT 1').get()) db.exec('INSERT INTO queue_index SELECT * FROM routing')
}
