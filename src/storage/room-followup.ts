import type {DatabaseSync} from 'node:sqlite';
import type {RoomDelivery,RoomMessage,RoomResolution} from '../shared/room-model.js';
import {deleteSetting,familyRange,writeSetting} from './settings.js';
import {statement} from './sql-statements.js';


const family=(roomId:string)=>'roomFollowup:'+roomId;
const key=(roomId:string,workerId:string,authorId:string)=>family(roomId)+':'+workerId+':'+authorId;
interface Contact {
  request:string;worker:string;author:string;authorScope:string;topic:string|null;
  workerScope?:string;report?:string;replyTopic?:string|null;reportTopic?:string|null;
}
export interface FollowupProof {
  authorId:string;author:string;authorScope:string;workerScope:string;
  answer:string;answerCall:string;report:string;reportCall:string;
}

export class RoomFollowups {
  constructor(private db:DatabaseSync,private scope:(peerId:string)=>string|undefined){}

  accepted(message:RoomMessage,copies:readonly RoomDelivery[],results:readonly RoomResolution[]):void{
    const {roomId,senderId,senderMembershipId:sender,topicId}=message;
    const answers=results.filter(item=>item.status==='answered');
    const direct=!message.via&&message.intent==='message';
    let scope:string|undefined;
    for(const copy of copies){
      if(!copy.addressed)continue;
      const addressed=key(roomId,copy.peerId,senderId);
      if(copy.replyRequired&&direct&&(scope??=this.scope(senderId))){
        writeSetting(this.db,addressed,{request:message.id,worker:copy.membershipId,author:sender,topic:topicId,
          authorScope:scope} satisfies Contact);
      }else deleteSetting(this.db,addressed);


      const back=key(roomId,senderId,copy.peerId);
      const row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(back);
      if(!row)continue;
      const contact=JSON.parse(String(row.value)) as Contact;
      if(contact.worker!==sender||contact.author!==copy.membershipId||!direct){deleteSetting(this.db,back);continue;}
      if(contact.report){
        contact.reportTopic=topicId;
      }else{
        if(!answers.some(a=>a.message_id===contact.request))continue;
        if(answers.length!==1||!(scope??=this.scope(senderId))){deleteSetting(this.db,back);continue;}
        contact.workerScope=scope;
        contact.replyTopic=topicId;
      }
      contact.report=message.id;
      writeSetting(this.db,back,contact);
    }
  }

  withdrawn(roomId:string,author:string,ids:readonly string[]):void{
    statement(this.db,`DELETE FROM settings WHERE key>=? AND key<? AND json_extract(value,'$.author')=?
      AND json_extract(value,'$.request') IN (SELECT value FROM json_each(?))`).run(...familyRange(family(roomId)),author,JSON.stringify(ids));
  }

  closed(roomId:string,topicId:string,direct?:string):void{
    statement(this.db,`DELETE FROM settings WHERE key>=? AND key<? AND
      (? IN (json_extract(value,'$.topic'),json_extract(value,'$.replyTopic'),json_extract(value,'$.reportTopic'))
        OR json_extract(value,'$.request')=?)`).run(...familyRange(family(roomId)),topicId,direct??null);
  }

  human(roomId:string):void{
    statement(this.db,'DELETE FROM settings WHERE key>=? AND key<?').run(...familyRange(family(roomId)));
  }

  changed(roomId:string,membershipId:string):void{
    statement(this.db,`DELETE FROM settings WHERE key>=? AND key<? AND
      ? IN (json_extract(value,'$.worker'),json_extract(value,'$.author'))`).run(...familyRange(family(roomId)),membershipId);
  }

  started(roomId:string,workerId:string):void{

    statement(this.db,`DELETE FROM settings WHERE key>=? AND key<? AND json_extract(value,'$.report') IS NOT NULL`)
      .run(...familyRange(family(roomId)+':'+workerId));
  }


  expand(roomId:string,prefix:string):string|undefined{
    const rows=statement(this.db,`SELECT id FROM room_messages
      WHERE room_id=? AND id>=? AND id<? LIMIT 2`).all(roomId,prefix,prefix+'~');
    if(rows.length===1)return String(rows[0]!.id);
  }


  proof(workerId:string,membershipId:string,requestId:string):FollowupProof|undefined{
    const row=statement(this.db,`SELECT q.sender_id AS authorId,q.sender_membership_id AS author,
        json_extract(f.value,'$.authorScope') AS authorScope,json_extract(f.value,'$.workerScope') AS workerScope,
        a.id AS answer,a.call_id AS answerCall,m.id AS report,m.call_id AS reportCall
      FROM room_messages q
      JOIN settings f ON f.key='roomFollowup:'||q.room_id||':'||?||':'||q.sender_id
        AND json_extract(f.value,'$.request')=q.id AND json_extract(f.value,'$.worker')=?
      JOIN room_members author ON author.id=q.sender_membership_id AND author.left_at IS NULL
      JOIN message_recipients d ON d.message_id=q.id AND d.membership_id=?
      JOIN room_messages a ON a.id=d.reply_message_id AND a.sender_membership_id=d.membership_id
      JOIN room_messages m ON m.id=json_extract(f.value,'$.report') AND m.sender_membership_id=d.membership_id
      JOIN message_recipients dst ON dst.message_id=m.id AND dst.membership_id=author.id
      WHERE q.id=? AND q.sender_membership_id=json_extract(f.value,'$.author') AND d.addressed=1 AND d.reply_required=1
        AND d.state='contextObserved' AND d.eligibility='ready' AND dst.addressed=1 AND dst.eligibility='ready'
        AND a.via IS NULL AND m.via IS NULL AND m.accepted_order>=a.accepted_order
        AND NOT EXISTS(SELECT 1 FROM work_topics WHERE id IN (q.topic_id,a.topic_id,m.topic_id) AND closed_at IS NOT NULL)`)
      .get(workerId,membershipId,membershipId,requestId);
    return row as FollowupProof|undefined;
  }
}
