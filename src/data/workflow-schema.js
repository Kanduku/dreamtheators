const { z } = require('zod');

const NODE_TYPES = ['condition', 'action', 'logic', 'approval', 'delay', 'parallel'];
const ACTION_TYPES = ['log_activity', 'tag_customer', 'create_followup', 'notify_owner'];
const CONDITION_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'exists'];

const nodeSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  type: z.enum(NODE_TYPES),
  label: z.string().trim().max(120).optional(),
  config: z.record(z.unknown()).default({}),
  next: z.array(z.string().max(80)).max(10).optional(),
});

const definitionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(''),
  trigger: z.discriminatedUnion('type', [
    z.object({ type: z.literal('event'), event: z.string().min(1).max(100) }),
    z.object({ type: z.literal('manual') }),
    z.object({ type: z.literal('schedule'), intervalMinutes: z.number().int().min(1).max(10080).optional(), cron: z.string().max(100).optional() }),
  ]),
  nodes: z.array(nodeSchema).min(1).max(30),
}).superRefine((definition, ctx) => {
  const ids = new Set();
  for (const node of definition.nodes) {
    if (ids.has(node.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate node id: ${node.id}` });
    ids.add(node.id);
  }
  const ref = (target, path, label) => {
    if (target && !ids.has(String(target))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `${label} references unknown node: ${target}` });
    }
  };
  definition.nodes.forEach((node, index) => {
    const path = ['nodes', index];
    for (const target of node.next || []) ref(target, [...path, 'next'], node.id);
    const cfg = node.config || {};
    if (node.type === 'condition') {
      if (!cfg.field || typeof cfg.field !== 'string') ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'field'], message: 'Condition requires field' });
      if (!CONDITION_OPERATORS.includes(cfg.operator)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'operator'], message: 'Invalid condition operator' });
      ref(cfg.on_true, [...path, 'config', 'on_true'], node.id);
      ref(cfg.on_false, [...path, 'config', 'on_false'], node.id);
    }
    if (node.type === 'action' && !ACTION_TYPES.includes(cfg.action)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'action'], message: 'Invalid action type' });
    }
    if (node.type === 'logic' && !['set_variable', 'merge'].includes(cfg.operation)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'operation'], message: 'Invalid logic operation' });
    }
    if (node.type === 'approval' && (typeof cfg.title !== 'string' || !cfg.title.trim())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'title'], message: 'Approval node requires title' });
    }
    if (node.type === 'delay' && (!Number.isInteger(cfg.delayMinutes) || cfg.delayMinutes < 1 || cfg.delayMinutes > 10080)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'delayMinutes'], message: 'Delay must be 1..10080 minutes' });
    }
    if (node.type === 'parallel') {
      const branches = cfg.branches;
      if (!Array.isArray(branches) || branches.length < 2 || branches.length > 5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'branches'], message: 'Parallel node requires 2..5 branches' });
      } else {
        branches.forEach((branch, bIndex) => {
          if (!Array.isArray(branch) || branch.length < 1 || branch.length > 10) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'branches', bIndex], message: 'Invalid parallel branch' });
          } else {
            branch.forEach((target, nIndex) => {
              ref(target, [...path, 'config', 'branches', bIndex, nIndex], node.id);
              const branchNode = definition.nodes.find((n) => n.id === target);
              if (branchNode && !['action', 'logic'].includes(branchNode.type)) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'config', 'branches', bIndex, nIndex], message: 'Parallel branches may only contain action/logic nodes' });
              }
            });
          }
        });
      }
    }
  });
});

function validateDefinition(input) {
  return definitionSchema.parse(input);
}

module.exports = { NODE_TYPES, ACTION_TYPES, CONDITION_OPERATORS, nodeSchema, definitionSchema, validateDefinition };
