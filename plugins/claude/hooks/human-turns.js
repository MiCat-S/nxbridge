

export class HumanTurns {
  arrived = 0;
  pending = new WeakMap();
  latest = new WeakMap();
  input = new WeakMap();
  attestedTurns = new WeakMap();

  bound = [];
  takeBound() { const bound = this.bound; this.bound = []; return bound; }
  begin(context,entry,human) {

    entry.arrived=this.arrived;
    entry.after=this.latest.get(context)?.turnId;
    if(!human)entry.previous=this.input.get(context);
    this.input.set(context,entry);
  }


  yieldTo(context,entry,text) {
    if(this.input.get(context)!==entry)return;
    const previous=entry.previous;
    if(previous&&!(typeof text==='string'&&previous.text===text))this.input.set(context,previous);else this.input.delete(context);
  }
  matches(candidate, text) {
    return candidate.text === text || candidate.command && text.includes('<command-name>/' + candidate.command + '</command-name>');
  }
  consume(context, pending, index, turnId) {

    const after = pending[index].after;
    const remaining = pending.filter((value, position) => position > index || value.after !== after);
    if (turnId) for (const value of pending) if (!remaining.includes(value) && value.entry) this.bound.push({ entry: value.entry, turnId });
    if (remaining.length) this.pending.set(context, remaining); else this.pending.delete(context);
  }
  evidence(context,candidate,turn) {
    const entry=candidate.entry;
    if(!entry.current())return false;

    if(this.input.get(context)===entry && entry.first===turn && turn.turnId && (candidate.origin||candidate.bridge||candidate.sdk)) {
      this.input.delete(context);


      if(candidate.sdk){
        if(candidate.text!==turn.text)return {entry};
        this.attestedTurns.set(context,{turnId:turn.turnId,localOnly:false,sdk:true,entry});
        return {entry,sdk_user_prompt:true,human_turn_id:turn.turnId,human_input_at:turn.startedAt};
      }
      const localOnly=!candidate.origin||candidate.text!==turn.text;
      this.attestedTurns.set(context,{turnId:turn.turnId,localOnly,entry});
      if(!localOnly)return {entry,human_origin:candidate.origin,human_turn_id:turn.turnId,human_input_at:turn.startedAt};
    }
    return {entry};
  }
  submit(context, event, result, entry, origin, sdk = false) {
    if (result?.drop !== undefined || typeof result?.text !== 'string') return false;
    entry.text = result.text;
    const current = this.latest.get(context);

    if(this.arrived>entry.arrived+1)return false;
    entry.accepted=true;

    const candidate = { after: event.turnId ?? entry.after, text: result.text, command: event.command?.name,entry,origin,bridge:event.origin?.kind==='bridge',sdk:!origin&&sdk };
    const pending = this.pending.get(context) ?? [];
    pending.push(candidate);
    if (current && current.index>entry.arrived && current.turnId !== candidate.after && this.matches(candidate, current.text)) {
      this.consume(context, pending, pending.length - 1, current.turnId);
      const evidence=this.evidence(context,candidate,current);
      return evidence&&{turnId:current.turnId,...evidence};
    }

    if (pending.length > 64) pending.splice(0, pending.length - 64);
    this.pending.set(context, pending);
    return false;
  }
  start(context, event, startedAt, index) {
    const turn={turnId:event.turnId,text:event.text??'',startedAt,index};
    this.latest.set(context,turn);
    const entry=this.input.get(context);
    if(entry&&index===entry.arrived+1)entry.first=turn;
    const pending = this.pending.get(context);
    const match = pending?.findIndex(value => index>value.entry.arrived && value.after !== event.turnId && this.matches(value, turn.text)) ?? -1;
    if (match < 0) return false;
    this.consume(context, pending, match, event.turnId);
    return this.evidence(context,pending[match],turn);
  }
  current(context, turnId) {
    const current = this.latest.get(context);
    return !current || current.turnId === turnId;
  }
  attested(context,turnId) {
    const proof=this.attestedTurns.get(context);
    return turnId&&proof?.turnId===turnId&&this.latest.get(context)?.turnId===turnId&&proof.entry.current()?proof:undefined;
  }



  fold(context, folded, turnId) {
    const pending = this.pending.get(context);
    if (!pending?.length || !folded || !turnId) return false;
    const during = value => value.after === turnId;
    const index = typeof folded.exact === 'string' ? pending.findIndex(value => during(value) && value.text === folded.exact)
      : typeof folded.text === 'string' ? pending.findIndex(value => during(value) && typeof value.text === 'string' && value.text && folded.text.includes(value.text)) : -1;
    if (index < 0) return false;
    const [candidate] = pending.splice(index, 1);
    if (!pending.length) this.pending.delete(context);
    const {entry}=candidate;
    this.bound.push({entry,turnId});
    if(!entry.current())return false;
    if(candidate.origin&&entry===this.input.get(context)&&folded.exact===candidate.text&&!this.attested(context,turnId))
      this.attestedTurns.set(context,{turnId,localOnly:true,entry});
    return {turnId,entry};
  }
  clear(context) { this.pending.delete(context); this.latest.delete(context); this.input.delete(context); this.attestedTurns.delete(context); this.bound = []; }
}
