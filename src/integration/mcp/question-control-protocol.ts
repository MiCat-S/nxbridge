import { z } from 'zod';
import { modReceiverSchema } from '../mod/mod-protocol.js';


export const modQuestionControlSchema=modReceiverSchema.extend({operation:z.enum(['create','user','user_submit','get','answer','answer_user','cancel','cancel_turn','origin','wait']),
  form_lease:z.string().optional(),callId:z.string().optional(),request_id:z.string().optional(),message_id:z.string().optional(),
  questions:z.unknown().optional(),turn_id:z.string().optional(),tool_use_id:z.string().optional(),task_message_id:z.string().optional(),
  task_message_ids:z.array(z.string()).max(128).optional(),message_ids:z.array(z.string()).min(1).max(128).optional(),peer_routing:z.literal(true).optional(),
  tool_form:z.literal(true).optional(),
  version:z.union([z.literal(1),z.literal(2)]).optional(),replaces_request_id:z.string().min(1).optional(),withdraw:z.boolean().optional(),
  form_supported:z.boolean().optional(),stop_on_user_routing:z.literal(true).optional(),
  local_only:z.literal(true).optional(),
  lease_expires_at:z.number().int().positive().optional(),retry:z.boolean().optional(),
  lease:z.string().optional(),action:z.enum(['accept','decline','cancel']).optional(),content:z.record(z.string(),z.unknown()).optional(),
  annotations:z.record(z.string(),z.unknown()).optional(),reason:z.enum(['form_shape_unsupported','window_form_unavailable']).optional(),
  input:z.unknown().optional()});
