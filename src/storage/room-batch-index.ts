import type {DatabaseSync} from 'node:sqlite';
import {rollbackSqlite,statement} from './sql-statements.js';



const build=`
  CREATE TEMP TABLE batch_version(version INTEGER);
  CREATE TEMP TABLE batch_sources(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TEMP TABLE batch_claims(key TEXT,membership_id TEXT,message_id TEXT,
    PRIMARY KEY(key,membership_id,message_id)) WITHOUT ROWID;
  CREATE INDEX temp.claim_batch ON batch_claims(membership_id,message_id);
  CREATE TEMP TABLE batch_notices(key TEXT,membership_id TEXT,notice_id TEXT,
    PRIMARY KEY(key,membership_id,notice_id)) WITHOUT ROWID;
  CREATE INDEX temp.notice_batch ON batch_notices(membership_id,notice_id);
  CREATE TEMP TRIGGER index_batch AFTER INSERT ON batch_sources
    WHEN json_valid(NEW.value) AND json_type(NEW.value)='object' BEGIN
    INSERT INTO batch_claims SELECT DISTINCT NEW.key,member.key,claim.value->>'id'
      FROM json_each(NEW.value) member JOIN json_each(
        CASE WHEN member.type='object' THEN
          CASE WHEN json_type(member.value,'$.claims')='array' THEN member.value END
        END,'$.claims') claim
      WHERE CASE WHEN claim.type='object' THEN claim.value->>'id' IS NOT NULL END;
    INSERT INTO batch_notices SELECT DISTINCT NEW.key,member.key,notice.value
      FROM json_each(NEW.value) member JOIN json_each(
        CASE WHEN member.type='object' THEN
          CASE WHEN json_type(member.value,'$.notices')='array' THEN member.value END
        END,'$.notices') notice
      WHERE notice.type='text';
  END;
  CREATE TEMP TRIGGER forget_batch AFTER DELETE ON batch_sources BEGIN
    DELETE FROM batch_claims WHERE key=OLD.key;
    DELETE FROM batch_notices WHERE key=OLD.key;
  END;
  CREATE TEMP TRIGGER insert_batch AFTER INSERT ON main.settings
    WHEN NEW.key>='roomBatch:' AND NEW.key<'roomBatch;' BEGIN
    DELETE FROM batch_sources WHERE key=NEW.key;
    INSERT INTO batch_sources VALUES(NEW.key,NEW.value);
  END;
  CREATE TEMP TRIGGER update_batch AFTER UPDATE ON main.settings
    WHEN NEW.key>='roomBatch:' AND NEW.key<'roomBatch;' OR OLD.key>='roomBatch:' AND OLD.key<'roomBatch;' BEGIN
    DELETE FROM batch_sources WHERE key IN (OLD.key,NEW.key);
    INSERT INTO batch_sources SELECT NEW.key,NEW.value WHERE NEW.key>='roomBatch:' AND NEW.key<'roomBatch;';
  END;
  CREATE TEMP TRIGGER delete_batch AFTER DELETE ON main.settings
    WHEN OLD.key>='roomBatch:' AND OLD.key<'roomBatch;' BEGIN
    DELETE FROM batch_sources WHERE key=OLD.key;
  END;`;


const refresh=`
  DELETE FROM batch_sources AS b WHERE NOT EXISTS (
    SELECT 1 FROM main.settings s WHERE s.key=b.key AND s.value=b.value);
  INSERT INTO batch_sources SELECT s.key,s.value FROM main.settings s
    WHERE s.key>='roomBatch:' AND s.key<'roomBatch;'
      AND NOT EXISTS (SELECT 1 FROM batch_sources b WHERE b.key=s.key);
  DELETE FROM batch_version;
  INSERT INTO batch_version SELECT data_version FROM pragma_data_version;`;

export function unsettledBatchRows(db:DatabaseSync,membershipId:string,transport:string,pendingNoticeIds?:readonly string[]){
  const initialized=statement(db,"SELECT 1 FROM sqlite_temp_schema WHERE name='batch_version'").get();
  const savepoint='index_room_batches';
  db.exec('SAVEPOINT '+savepoint);
  try{
    if(!initialized)db.exec(build);

    if(!statement(db,`SELECT 1 FROM batch_version,pragma_data_version
      WHERE version=data_version AND EXISTS (SELECT 1 FROM main.sqlite_schema)`).get())db.exec(refresh);
    const notices=pendingNoticeIds?.length?`UNION
      SELECT b.key FROM json_each(?) n CROSS JOIN batch_notices b
        ON b.membership_id=? AND b.notice_id=n.value`:'';
    const rows=statement(db,`WITH pending AS MATERIALIZED (
      SELECT DISTINCT b.key FROM message_recipients d CROSS JOIN batch_claims b
        ON b.membership_id=d.membership_id AND b.message_id=d.message_id
      WHERE d.membership_id=? AND d.state IN ('sending','runtimeQueued','held','unknown')
      ${notices}
    ) SELECT s.key,member.value FROM pending p CROSS JOIN main.settings s ON s.key=p.key
      CROSS JOIN json_each(s.value) member WHERE member.key=? AND member.value->>'transport'=?
      ORDER BY s.key`).all(membershipId,...(notices?[JSON.stringify(pendingNoticeIds),membershipId]:[]),membershipId,transport);
    db.exec('RELEASE '+savepoint);
    return rows;
  }catch(error){rollbackSqlite(db,savepoint);throw error;}
}
