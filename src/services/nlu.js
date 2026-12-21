const INTENT_RULES = [
  { intent: 'cancel', confidence: 0.99, pattern: /^(cancel|stop|exit|reset)$/i },
  { intent: 'privacy', confidence: 0.99, pattern: /^(privacy|delete my data|delete my info)$/i },
  { intent: 'menu', confidence: 0.99, pattern: /^menu\b/i },
  { intent: 'message_request', confidence: 0.96, pattern: /^(message|msg)$/i },
  { intent: 'message_request', confidence: 0.96, pattern: /\b(leave (a )?(message|msg|note)|send (a )?message|talk to (the )?owner|reach out|pass (a )?message)\b/i },
  { intent: 'handoff', confidence: 0.98, pattern: /\b(speak to (a )?human|talk to (a )?(person|human|agent)|real person|human agent|connect me to (a )?human)\b/i },
  { intent: 'reminder', confidence: 0.98, pattern: /\b(remind me|set (a )?reminder|reminder)\b/i },
  { intent: 'expense', confidence: 0.95, pattern: /^(?:i\s+)?(?:spent|paid|bought|expense(?:d)?)\b/i },
  { intent: 'note', confidence: 0.93, pattern: /\b(save|remember|add|create)\s+(?:this\s+)?(?:a\s+)?(?:note|task)\b/i },
  { intent: 'lookup', confidence: 0.92, pattern: /\b(order|booking|appointment|track(?:ing)?)\b.{0,50}\b(status|where|check|lookup|look up|find|track)\b/i },
  { intent: 'appointment_request', confidence: 0.98, pattern: /\b(?:book|schedule|arrange|set up|make|request|reserve|fix|reservar|agendar)\b.{0,50}\b(?:an?\s+)?(?:appointment|meeting|call|cita|reuni[oó]n)\b|\b(?:appointment|meeting|call|cita|reuni[oó]n)\b.{0,50}\b(?:book|schedule|arrange|reserve|fix|reservar|agendar)\b|\b(?:appointment|meeting|call)\s+(?:i\s+(?:want|need)|please|for me)\b|\b(?:i want|i'd like|i would like|need|can i get)\s+(?:to\s+)?(?:book|schedule|fix|make\s+)?(?:an?\s+)?(?:appointment|meeting|call)\b/i },
  { intent: 'help', confidence: 0.94, pattern: /\b(help|options|commands|what can you do|how does this work)\b/i },
  { intent: 'pricing', confidence: 0.91, pattern: /\b(price|pricing|cost|quote|budget|fee|charge)\b/i },
  { intent: 'contact', confidence: 0.92, pattern: /\b(contact|email|phone|mobile|social|linkedin|instagram|website|whatsapp number|reach you)\b/i },
  { intent: 'projects', confidence: 0.91, pattern: /\b(project|projects|portfolio|github|built|build|made|apps?|websites?)\b/i },
  { intent: 'availability', confidence: 0.9, pattern: /\b(hours|availability|available|free time|when.*(reply|respond|available|free))\b/i },
  { intent: 'owner_profile', confidence: 0.9, pattern: /^(about|profile)$|\b(about (you|yourself|the owner)|who are you|who is this|your profile|tell me about you)\b/i },
  { intent: 'owner_profile', confidence: 0.9, pattern: /\b(what do you do for work|what kind of work do you do|what is your work|what does (the )?owner do|what is the owner's (job|profession))\b/i },
  { intent: 'capabilities', confidence: 0.9, pattern: /\b(what do you do(?: for me)?|what c(?:an|a)n? you do(?: for me)?|how can you help|what can you help me with|what services do you offer)\b/i },
  { intent: 'greeting', confidence: 0.99, pattern: /^(hi|hello|hey|good morning|good afternoon|good evening)( there)?[!. ]*$/i },
  { intent: 'gratitude', confidence: 0.96, pattern: /^(thanks|thank you|thx|many thanks)[!. ]*$/i },
];

const NEGATIVE_TERMS = /\b(angry|upset|frustrated|bad|terrible|worst|useless|stupid|hate|scam|fraud|cheat|broken|rude|disappointed|annoyed)\b/i;
const POSITIVE_TERMS = /\b(great|good|excellent|love|happy|helpful|wonderful|thanks|thank you|appreciate)\b/i;
const URGENT_TERMS = /\b(urgent|asap|emergency|call me|call now|speak to (a )?human|need (a )?human|real person|human agent|customer support|talk to (a )?(person|human|agent)|manager|escalate|immediately|help me now)\b/i;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'what', 'when', 'where', 'which', 'who', 'how', 'are', 'is', 'was', 'do', 'does', 'can', 'could', 'would', 'you', 'your', 'this', 'that', 'about', 'please', 'tell', 'me']);

function normalizeText(text) {
  return String(text || '').normalize('NFKC').replace(/\bdoyou\b/gi, 'do you').replace(/\s+/g, ' ').trim();
}

function tokenize(text) {
  return normalizeText(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function classifyIntent(text) {
  const normalized = normalizeText(text);
  if (!normalized) return { intent: 'empty', confidence: 1 };
  for (const rule of INTENT_RULES) {
    if (rule.pattern.test(normalized)) return { intent: rule.intent, confidence: rule.confidence };
  }
  if (/^(what|why|how|when|where|who|which|can|could|does|is|are|should|will)\b/i.test(normalized) || /\?\s*$/.test(normalized)) {
    return { intent: 'question', confidence: 0.76 };
  }
  return { intent: 'other', confidence: 0.35 };
}

function extractEntities(text) {
  const normalized = normalizeText(text);
  const entities = [];
  const add = (type, values) => {
    for (const value of values) entities.push({ type, value });
  };
  add('email', normalized.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi) || []);
  add('url', normalized.match(/\bhttps?:\/\/[^\s<>()]+/gi) || []);
  add('phone', normalized.match(/(?<![\w@])(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d(?:[\s.-]?\d){4,12}(?!\w)/g) || []);
  add('amount', normalized.match(/(?:₹|rs\.?\s?|inr\s?|\$\s?|\busd\s?)\d+(?:[,.]\d{1,2})?/gi) || []);
  return entities;
}

function sentiment(text) {
  const normalized = normalizeText(text);
  if (NEGATIVE_TERMS.test(normalized)) return 'negative';
  if (POSITIVE_TERMS.test(normalized)) return 'positive';
  return 'neutral';
}

function analyze(text) {
  const normalized = normalizeText(text);
  const tokens = tokenize(normalized);
  const classified = classifyIntent(normalized);
  const topics = [...new Set(tokens.filter((token) => token.length > 2 && !STOP_WORDS.has(token)))].slice(0, 8);
  return {
    normalized,
    tokens,
    intent: classified.intent,
    confidence: classified.confidence,
    sentiment: sentiment(normalized),
    urgent: URGENT_TERMS.test(normalized),
    entities: extractEntities(normalized),
    topics,
  };
}

module.exports = { normalizeText, tokenize, classifyIntent, extractEntities, sentiment, analyze };
