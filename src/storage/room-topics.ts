import type {DatabaseSync} from 'node:sqlite';
import {BridgeError} from '../shared/errors.js';
import {TOPIC_RELEASE_TIMING} from '../shared/room-model.js';
import type {RoomDeliveryKey,RoomTopic,RoomTopicPlan,RoomTopicRelease} from '../shared/room-model.js';
import {statement} from './sql-statements.js';
import {familyRange} from './settings.js';
import {openRoomReply,unsettledRoomReply} from './room-reply-facts.js';
import type {RoomFollowups} from './room-followup.js';

type Row=Record<string,unknown>;
const topicFrom=(r:Row):RoomTopic=>({id:r.id as string,roomId:r.room_id as string,createdAt:r.created_at as number,
  lastActivityAt:r.last_activity_at as number,closedAt:r.closed_at as number|null,revision:r.revision as number,nextReleaseAt:r.next_release_at as number|null});
type Transaction=<T>(fn:()=>T)=>T;
const changed=()=>new BridgeError('topic_changed','话题已发生变化，请按最新状态继续。');

export class RoomTopics {
  constructor(private db:DatabaseSync,private transaction:Transaction,private onRelease:(peerId:string)=>void,private followups:RoomFollowups){}

  topic(id:string):RoomTopic|undefined{
    const row=statement(this.db,'SELECT * FROM work_topics WHERE id=?').get(id);
    return row?topicFrom(row):undefined;
  }
  replyTopics(roomId:string,originalId:string):string[]{
    return statement(this.db,`SELECT topic_id FROM room_messages
      WHERE room_id=? AND in_reply_to=? AND topic_id IS NOT NULL
      UNION SELECT t.id FROM settings s JOIN work_topics t ON t.id=CASE WHEN json_valid(s.value) THEN json_extract(s.value,'$') END
        WHERE s.key=? AND t.room_id=? LIMIT 2`)
      .all(roomId,originalId,'roomDirectClosure:'+originalId,roomId).map(row=>String(row.topic_id));
  }
  deadlines():RoomTopic[]{
    return statement(this.db,`SELECT t.* FROM work_topics t JOIN rooms r ON r.id=t.room_id
      WHERE r.archived=0 AND t.next_release_at IS NOT NULL ORDER BY t.next_release_at,t.id`).all().map(topicFrom);
  }
  participants(id:string):string[]{
    return statement(this.db,'SELECT membership_id FROM topic_participants WHERE topic_id=? ORDER BY rowid')
      .all(id).map(row=>row.membership_id as string);
  }
  oldestHeld(id:string):number|null{
    return (statement(this.db,`SELECT min(m.created_at) AS oldest FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
      WHERE m.topic_id=? AND d.eligibility='deferred' AND d.state='accepted' AND d.attempts=0`).get(id)?.oldest??null) as number|null;
  }
  throughOrder(id:string,membershipId:string):number|null{
    return (statement(this.db,'SELECT through_order FROM topic_release_watermarks WHERE topic_id=? AND membership_id=?').get(id,membershipId)?.through_order??null) as number|null;
  }
  latestOrder(id:string):number{
    return (statement(this.db,'SELECT max(accepted_order) AS latest FROM room_messages WHERE topic_id=?').get(id)?.latest??0) as number;
  }
  firstOrder(id:string):number|undefined{
    return (statement(this.db,'SELECT first_order FROM work_topics WHERE id=?').get(id)?.first_order??undefined) as number|undefined;
  }
  rememberFirstOrder(id:string,order:number):void{
    statement(this.db,'UPDATE work_topics SET first_order=? WHERE id=? AND first_order IS NULL').run(order,id);
  }
  hasOpenReplies(id:string):boolean{
    return !!statement(this.db,`SELECT 1 FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
      JOIN room_members r ON r.id=d.membership_id WHERE m.topic_id=? AND r.left_at IS NULL
        AND ${openRoomReply} LIMIT 1`).get(id);
  }

  shortenRelease(id:string,at:number):void{
    statement(this.db,`UPDATE work_topics SET next_release_at=?,revision=revision+1
      WHERE id=? AND closed_at IS NULL AND next_release_at>?`).run(at,id,at);
  }


  repliesChanged(scope:{roomId:string}|{messageIds:readonly string[]}):void{
    const room='roomId'in scope;
    if(!room&&!scope.messageIds.length)return;
    const filter=room?'room_id=?':'id IN (SELECT topic_id FROM room_messages WHERE id IN (SELECT value FROM json_each(?)))';
    const {quietMs}=TOPIC_RELEASE_TIMING;
    statement(this.db,`UPDATE work_topics SET next_release_at=last_activity_at+?,revision=revision+1
      WHERE ${filter} AND closed_at IS NULL AND next_release_at IS NOT NULL AND next_release_at>last_activity_at+?
        AND NOT EXISTS (SELECT 1 FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
          JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
          WHERE m.topic_id=work_topics.id AND ${openRoomReply})`)
      .run(quietMs,room?scope.roomId:JSON.stringify(scope.messageIds),quietMs);
  }


  apply(roomId:string,plan:RoomTopicPlan,now:number,directClosure?:string):void{
    const current=this.topic(plan.id);
    if(current){
      if(current.roomId!==roomId||current.revision!==plan.expectedRevision||current.closedAt!==null&&!plan.reopen)throw changed();
      statement(this.db,`UPDATE work_topics SET last_activity_at=?,closed_at=?,next_release_at=?,revision=revision+1
        WHERE id=?`).run(now,plan.close?now:null,plan.nextReleaseAt===undefined?current.nextReleaseAt:plan.nextReleaseAt,plan.id);
    }else{
      if(plan.expectedRevision!==undefined)throw changed();
      statement(this.db,`INSERT INTO work_topics(id,room_id,created_at,last_activity_at,closed_at,next_release_at)
        VALUES(?,?,?,?,?,?)`).run(plan.id,roomId,now,now,plan.close?now:null,plan.nextReleaseAt??null);
    }
    if(plan.close){
      this.followups.closed(roomId,plan.id,directClosure);

      const originals=`FROM room_messages m WHERE m.id IN (
          SELECT id FROM room_messages WHERE topic_id=?
          UNION SELECT original.id FROM room_messages c JOIN room_messages original ON original.id=c.in_reply_to
            WHERE c.topic_id=? AND c.intent='close' AND original.topic_id IS NULL
              AND c.sender_membership_id=original.sender_membership_id
          UNION SELECT ? UNION SELECT substr(key,?) FROM settings WHERE key>=? AND key<? AND value=json_quote(?))`;
      const args=[plan.id,plan.id,directClosure??null,'roomDirectClosure:'.length+1,...familyRange('roomDirectClosure'),
        plan.id];

      statement(this.db,`UPDATE settings SET value=(SELECT json_group_object(key,iif(value='answered',value,'revoked')) FROM json_each(settings.value))
        WHERE key IN (SELECT 'roomRetry:'||m.id ${originals})`).run(...args);

      statement(this.db,`INSERT INTO settings(key,value,updated_at)
        SELECT 'roomReply:'||m.id,'{"closure":1}',? ${originals}
        AND EXISTS(SELECT 1 FROM message_recipients d WHERE d.message_id=m.id AND ${unsettledRoomReply})
        ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at,
          value=json_set(settings.value,'$.closure',coalesce(json_extract(settings.value,'$.closure'),0)+1)`)
        .run(now,...args);
    }
    for(const membershipId of plan.participantMembershipIds??[])this.addParticipant(plan.id,roomId,membershipId,now);
  }

  private addParticipant(topicId:string,roomId:string,membershipId:string,now:number):boolean{
    return statement(this.db,`INSERT INTO topic_participants(topic_id,room_id,membership_id,joined_at)
      VALUES(?,?,?,?) ON CONFLICT(topic_id,membership_id) DO NOTHING`).run(topicId,roomId,membershipId,now).changes>0;
  }

  join(topicId:string,membershipId:string,expectedRevision?:number,now=Date.now()):RoomDeliveryKey[]{
    return this.transaction(()=>{
      const topic=this.topic(topicId);
      if(!topic||expectedRevision!==undefined&&expectedRevision!==topic.revision)throw changed();
      if(!statement(this.db,`SELECT 1 FROM room_members m JOIN rooms r ON r.id=m.room_id
        WHERE m.id=? AND m.room_id=? AND m.left_at IS NULL AND r.archived=0`).get(membershipId,topic.roomId))throw changed();
      if(this.addParticipant(topic.id,topic.roomId,membershipId,now))
        statement(this.db,'UPDATE work_topics SET revision=revision+1 WHERE id=?').run(topicId);
      return this.unlock(topic,this.latestOrder(topic.id),[membershipId]);
    });
  }

  release(plan:RoomTopicRelease):RoomDeliveryKey[]|undefined{
    return this.transaction(()=>{
      const topic=this.topic(plan.topicId);
      if(!topic||topic.revision!==plan.revision)return undefined;
      const unlocked=this.unlock(topic,Math.min(plan.throughOrder,this.latestOrder(topic.id)),plan.membershipIds);
      statement(this.db,'UPDATE work_topics SET next_release_at=?,revision=revision+1 WHERE id=?')
        .run(plan.nextReleaseAt===undefined?topic.nextReleaseAt:plan.nextReleaseAt,topic.id);
      return unlocked;
    });
  }

  private unlock(topic:RoomTopic,throughOrder:number,membershipIds?:readonly string[]):RoomDeliveryKey[]{
    const members=statement(this.db,`SELECT m.id FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.room_id=? AND m.left_at IS NULL AND r.archived=0`).all(topic.roomId)
      .map(row=>row.id as string).filter(id=>membershipIds===undefined||membershipIds.includes(id));
    const change=statement(this.db,`UPDATE message_recipients SET eligibility='ready'
      WHERE membership_id=? AND eligibility='deferred' AND state='accepted' AND attempts=0 AND message_id IN
         (SELECT id FROM room_messages WHERE topic_id=? AND accepted_order<=?)
      RETURNING message_id,peer_id`);
    const mark=statement(this.db,`INSERT INTO topic_release_watermarks(topic_id,room_id,membership_id,through_order)
      VALUES(?,?,?,?) ON CONFLICT(topic_id,membership_id) DO UPDATE SET through_order=max(through_order,excluded.through_order)`);
    return members.flatMap(membershipId=>{
      const rows=change.all(membershipId,topic.id,throughOrder);
      mark.run(topic.id,topic.roomId,membershipId,throughOrder);
      if(rows.length)this.onRelease?.(String(rows[0]!.peer_id));
      return rows.map(row=>({messageId:row.message_id as string,membershipId}));
    });
  }
}
