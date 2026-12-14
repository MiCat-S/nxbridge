
export const closedClaimWaitMs=30_000;
const memberPath=`'$."'||d.membership_id||'"'`;
const matchesPastDelivery=`past.key='roomPastDelivery:'||d.message_id
  AND CASE WHEN json_valid(past.value) THEN (
    json_extract(past.value,${memberPath}||'.claim')=json_array(d.attempts,d.delivery_epoch)
    OR (d.state='unknown' AND json_extract(past.value,${memberPath})=json_array(d.attempts,d.delivery_epoch,d.updated_at))
  ) END`;
export const visibleDelivery=`(d.state NOT IN ('sending','unknown') OR NOT EXISTS (SELECT 1 FROM settings past WHERE ${matchesPastDelivery}))`;
export const pastDeliveryJoin=` LEFT JOIN settings past ON d.state IN ('sending','unknown') AND ${matchesPastDelivery}`;
export const closedClaimDeadline=`CASE WHEN json_valid(past.value) THEN json_extract(past.value,${memberPath}||'.deadline') END`;
