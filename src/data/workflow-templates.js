/**
 * 12 starter workflow templates (Phase 2).
 * Installed strictly as DRAFTS by scripts/migrations/003-workflow-templates.js.
 * Never auto-activated; owner must review, validate, and explicitly activate.
 */
const { validateDefinition } = require('./workflow-schema');

const TEMPLATES = [
  {
    _id: 'tpl-new-lead-welcome',
    name: 'New lead welcome and qualification',
    description: 'Record a new customer activity and alert the owner for personal follow-up.',
    definition: {
      name: 'New lead welcome and qualification',
      description: 'Record a new customer activity and alert the owner for personal follow-up.',
      trigger: { type: 'event', event: 'customer.created' },
      nodes: [
        { id: 'log_new_lead', type: 'action', label: 'Log new lead', config: { action: 'log_activity', type: 'customer_updated', summary: 'New customer profile created: {{phone}}' } },
        { id: 'notify_owner', type: 'action', label: 'Notify owner', config: { action: 'notify_owner', text: 'New lead: {{phone}}. Review details in the dashboard.' } },
      ],
    },
  },
  {
    _id: 'tpl-appointment-triage',
    name: 'Appointment request triage',
    description: 'Log booking requests and alert the owner to confirm manually.',
    definition: {
      name: 'Appointment request triage',
      description: 'Log booking requests and alert the owner to confirm manually.',
      trigger: { type: 'event', event: 'booking.requested' },
      nodes: [
        { id: 'log_request', type: 'action', config: { action: 'log_activity', type: 'booking_created', summary: 'Appointment request {{booking_id}} from {{phone}}' } },
        { id: 'alert_owner', type: 'action', config: { action: 'notify_owner', text: 'Appointment request {{booking_id}} from {{phone}}. Owner confirmation required.' } },
      ],
    },
  },
  {
    _id: 'tpl-booking-confirmed-followup',
    name: 'Booking confirmation follow-up',
    description: 'Schedule a polite check-in reminder after the owner confirms a booking.',
    definition: {
      name: 'Booking confirmation follow-up',
      description: 'Schedule a polite check-in reminder after the owner confirms a booking.',
      trigger: { type: 'event', event: 'booking.confirmed' },
      nodes: [
        { id: 'log_confirmed', type: 'action', config: { action: 'log_activity', type: 'booking_confirmed', summary: 'Booking {{booking_id}} confirmed' } },
        { id: 'schedule_checkin', type: 'action', config: { action: 'create_followup', text: 'Your appointment is confirmed. Reply if you need to reschedule.', delayMinutes: 1440 } },
      ],
    },
  },
  {
    _id: 'tpl-unanswered-escalation',
    name: 'Unanswered question escalation',
    description: 'Escalate unanswered questions to the owner for knowledge approval.',
    definition: {
      name: 'Unanswered question escalation',
      description: 'Escalate unanswered questions to the owner for knowledge approval.',
      trigger: { type: 'event', event: 'message.unanswered' },
      nodes: [
        { id: 'log_gap', type: 'action', config: { action: 'log_activity', type: 'message_in', summary: 'Unanswered question from {{phone}}' } },
        { id: 'alert_owner', type: 'action', config: { action: 'notify_owner', text: 'Unanswered question from {{phone}}. Review and approve an answer in the Knowledge Center.' } },
      ],
    },
  },
  {
    _id: 'tpl-handoff-alert',
    name: 'Human handoff alert',
    description: 'Notify the owner immediately when automation pauses for a human conversation.',
    definition: {
      name: 'Human handoff alert',
      description: 'Notify the owner immediately when automation pauses for a human conversation.',
      trigger: { type: 'event', event: 'handoff.started' },
      nodes: [
        { id: 'log_handoff', type: 'action', config: { action: 'log_activity', type: 'handoff_started', summary: 'Human handoff requested by {{phone}}' } },
        { id: 'alert_owner', type: 'action', config: { action: 'notify_owner', text: 'Human handoff requested by {{phone}}. Bot replies are paused.' } },
      ],
    },
  },
  {
    _id: 'tpl-high-risk-approval',
    name: 'High-risk action approval gate',
    description: 'Manual workflow that pauses for explicit owner approval before logging the approved decision.',
    definition: {
      name: 'High-risk action approval gate',
      description: 'Manual workflow that pauses for explicit owner approval before logging the approved decision.',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'gate', type: 'approval', config: { title: 'Approve high-risk automation step', description: 'Review the request details before continuing.', risk: 'high', expiresInMinutes: 1440, on_reject: 'log_rejection' } },
        { id: 'log_approval', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'High-risk step approved by owner' } },
        { id: 'log_rejection', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'High-risk step rejected by owner' } },
      ],
    },
  },
  {
    _id: 'tpl-consent-revocation',
    name: 'Consent revocation compliance',
    description: 'Mark opted-out customers and record an activity for audit visibility.',
    definition: {
      name: 'Consent revocation compliance',
      description: 'Mark opted-out customers and record an activity for audit visibility.',
      trigger: { type: 'event', event: 'consent.revoked' },
      nodes: [
        { id: 'tag_optout', type: 'action', config: { action: 'tag_customer', tag: 'opted-out' } },
        { id: 'log_revocation', type: 'action', config: { action: 'log_activity', type: 'consent_revoked', summary: 'Marketing consent revoked for {{phone}}' } },
      ],
    },
  },
  {
    _id: 'tpl-campaign-report',
    name: 'Campaign delivery report',
    description: 'Log campaign results and summarize delivery outcomes for the owner.',
    definition: {
      name: 'Campaign delivery report',
      description: 'Log campaign results and summarize delivery outcomes for the owner.',
      trigger: { type: 'event', event: 'campaign.sent' },
      nodes: [
        { id: 'log_campaign', type: 'action', config: { action: 'log_activity', type: 'message_out', summary: 'Campaign {{campaign_id}}: {{sent}} sent, {{failed}} failed' } },
        { id: 'notify_owner', type: 'action', config: { action: 'notify_owner', text: 'Campaign {{campaign_id}} finished: {{sent}} sent, {{failed}} failed.' } },
      ],
    },
  },
  {
    _id: 'tpl-followup-retry',
    name: 'Follow-up retry scheduling',
    description: 'Record failed follow-ups and schedule a single bounded retry.',
    definition: {
      name: 'Follow-up retry scheduling',
      description: 'Record failed follow-ups and schedule a single bounded retry.',
      trigger: { type: 'event', event: 'followup.failed' },
      nodes: [
        { id: 'log_failure', type: 'action', config: { action: 'log_activity', type: 'followup_sent', summary: 'Follow-up failed for {{phone}}' } },
        { id: 'retry', type: 'action', config: { action: 'create_followup', text: 'Checking in again — let me know if you still need assistance.', delayMinutes: 120 } },
      ],
    },
  },
  {
    _id: 'tpl-vip-prioritization',
    name: 'VIP customer prioritization',
    description: 'Branch on VIP tag and notify the owner for priority handling.',
    definition: {
      name: 'VIP customer prioritization',
      description: 'Branch on VIP tag and notify the owner for priority handling.',
      trigger: { type: 'event', event: 'customer.updated' },
      nodes: [
        { id: 'check_vip', type: 'condition', config: { field: 'vip', operator: 'eq', value: true, on_true: 'notify_vip', on_false: 'log_standard' } },
        { id: 'notify_vip', type: 'action', config: { action: 'notify_owner', text: 'VIP customer {{phone}} was updated. Prioritize follow-up.' } },
        { id: 'log_standard', type: 'action', config: { action: 'log_activity', type: 'customer_updated', summary: 'Customer {{phone}} updated' } },
      ],
    },
  },
  {
    _id: 'tpl-expense-audit',
    name: 'Expense recording audit',
    description: 'Record an activity whenever an expense is logged by the owner.',
    definition: {
      name: 'Expense recording audit',
      description: 'Record an activity whenever an expense is logged by the owner.',
      trigger: { type: 'event', event: 'expense.recorded' },
      nodes: [
        { id: 'log_expense', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'Expense {{expense_id}} recorded: {{amount}} {{currency}}' } },
      ],
    },
  },
  {
    _id: 'tpl-parallel-digest',
    name: 'Parallel owner digest',
    description: 'Collect two independent activity branches and notify the owner once.',
    definition: {
      name: 'Parallel owner digest',
      description: 'Collect two independent activity branches and notify the owner once.',
      trigger: { type: 'manual' },
      nodes: [
        {
          id: 'collect',
          type: 'parallel',
          config: {
            branches: [
              ['branch_context', 'branch_activity'],
              ['branch_variables'],
            ],
          },
        },
        { id: 'branch_context', type: 'logic', config: { operation: 'set_variable', key: 'digest_source', value: 'workflow' } },
        { id: 'branch_activity', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'Parallel digest branch A complete' } },
        { id: 'branch_variables', type: 'logic', config: { operation: 'set_variable', key: 'digest_ready', value: true } },
        { id: 'notify_owner', type: 'action', config: { action: 'notify_owner', text: 'Parallel digest prepared.' } },
      ],
    },
  },
];

for (const template of TEMPLATES) {
  validateDefinition(template.definition);
}

module.exports = { TEMPLATES };
