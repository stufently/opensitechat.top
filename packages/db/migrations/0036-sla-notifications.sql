ALTER TABLE notification_deliveries DROP CONSTRAINT notification_deliveries_event_type_check;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_event_type_check CHECK(event_type IN('message.created','conversation.handoff','conversation.assigned','sla.breached','sla.escalated'));
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_types_check CHECK(event_types <@ ARRAY['message.created','conversation.handoff','conversation.assigned','sla.breached','sla.escalated']::text[]);
