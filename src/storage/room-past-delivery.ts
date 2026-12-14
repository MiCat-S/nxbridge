
const matchesPastDelivery=`past.key='roomPastDelivery:'||d.message_id
  AND CASE WHEN json_valid(past.value) THEN json_extract(past.value,'$."'||d.membership_id||'"')
    =json_array(d.attempts,d.delivery_epoch,d.updated_at) END`;
export const visibleDelivery=`(d.state<>'unknown' OR NOT EXISTS (SELECT 1 FROM settings past WHERE ${matchesPastDelivery}))`;
export const pastDeliveryJoin=` LEFT JOIN settings past ON d.state='unknown' AND ${matchesPastDelivery}`;
