import type {DatabaseSync} from 'node:sqlite';
import {statement} from '../../storage/sql-statements.js';
import {openRoomReply} from '../../storage/room-reply-facts.js';
import {visibleDelivery} from '../../storage/room-past-delivery.js';
import {ledgerVersion,pairRoomDispatchSource} from '../../storage/schema-rooms.js';
import {ROOM_SCHEMA_VERSION} from '../../shared/room-schema-version.js';

export const messageFactColumns='id,pair_id,sender,recipient,state,created_at,updated_at,original_reply_to,in_reply_to,reply_expected';
export const roomFactColumns=`m.id,m.room_id AS pair_id,m.sender_id AS sender,d.peer_id AS recipient,d.state,
  m.created_at,d.updated_at,m.original_reply_to,m.in_reply_to,d.reply_required AS reply_expected`;


export function expectedReplyRows(db:DatabaseSync,pairId:string,peerId:string,since=0,contract?:{at:number;boundary:string[]},limit=3,rooms=ledgerVersion(db)===ROOM_SCHEMA_VERSION):Record<string,unknown>[] {
  if(!contract){
    const row=statement(db,'SELECT value FROM settings WHERE key=?').get('replyContract:'+peerId);
    if(!row)return[];
    contract=JSON.parse(row.value as string) as {at:number;boundary:string[]};
  }


  const sql=rooms?`SELECT ${roomFactColumns}${pairRoomDispatchSource}
    WHERE d.room_id=? AND d.peer_id=? AND d.state='contextObserved' AND d.updated_at>=?
      AND NOT(d.updated_at=? AND m.id IN (SELECT value FROM json_each(?))) AND ${openRoomReply}
    ORDER BY m.accepted_order DESC LIMIT ?`:`SELECT ${messageFactColumns} FROM messages v
    WHERE pair_id=? AND recipient=? AND reply_expected=1 AND state='contextObserved' AND updated_at>=?
      AND NOT(updated_at=? AND id IN (SELECT value FROM json_each(?)))
    ORDER BY v.rowid DESC LIMIT ?`;
  return statement(db,sql).all(pairId,peerId,Math.max(since,contract.at),contract.at,JSON.stringify(contract.boundary),limit);
}

export function deliveryIssueRows(db:DatabaseSync,pairId:string,recipient:string,rooms=ledgerVersion(db)===ROOM_SCHEMA_VERSION):Record<string,unknown>[] {


  if(rooms)return statement(db,`SELECT ${roomFactColumns}${pairRoomDispatchSource}
    WHERE d.room_id=? AND d.peer_id=? AND d.state IN ('accepted','sending','runtimeQueued','held','unknown','refused','expired')
      AND (d.state IN ('accepted','sending','runtimeQueued','held') OR m.accepted_order>COALESCE((
        SELECT history.accepted_order FROM room_messages history CROSS JOIN message_recipients seen ON seen.message_id=history.id
        WHERE history.room_id=? AND +seen.peer_id=? AND +seen.state IN ('contextObserved','responded')
        ORDER BY history.accepted_order DESC LIMIT 1),0))
      AND ${visibleDelivery}
    ORDER BY m.accepted_order`).all(pairId,recipient,pairId,recipient);
  return statement(db,'SELECT '+messageFactColumns+" FROM messages WHERE pair_id=? AND recipient=? AND (state IN ('accepted','sending','runtimeQueued','held') OR state IN ('unknown','refused','expired') AND rowid>COALESCE((SELECT MAX(rowid) FROM messages WHERE pair_id=? AND recipient=? AND state IN ('contextObserved','responded')),0)) ORDER BY rowid").all(pairId,recipient,pairId,recipient);
}
