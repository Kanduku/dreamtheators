const C = require('../data/content');

const NLU_VERSION = '2.2.0';
const CANDIDATE_VERSION = '2.3.0-shadow';
const INTENT_RULES = [
  { intent: 'cancel', confidence: 0.99, pattern: /^(cancel|stop|exit|reset)$/i },
  { intent: 'privacy', confidence: 0.99, pattern: /^(privacy|delete my data|delete my info)$/i },
  { intent: 'menu', confidence: 0.99, pattern: /^menu\b/i },
  { intent: 'decline', confidence: 0.97, pattern: /^(?:no|nope|nah|no thanks|no thank you|not now|nothing|i(?:'m| am) good|that's all|that is all|never mind|nevermind|ledu|vaddu|oddu|లేదు|వద్దు)[!. ]*$/iu },
  { intent: 'acknowledgment', confidence: 0.95, pattern: /^(?:ok|okay|kk|k|got it|sure|sare|avunu|సరే|అవును)[!. ]*$/iu },
  { intent: 'message_request', confidence: 0.96, pattern: /^(message|msg)$/i },
  { intent: 'message_request', confidence: 0.96, pattern: /\b(leave (a )?(message|msg|note)|send (a )?message|message (the )?owner|talk to (the )?owner|reach out|pass (a )?message)\b/i },
  { intent: 'handoff', confidence: 0.98, pattern: /\b(speak to (a )?human|talk to (a )?(person|human|agent)|real person|human agent|connect me to (a )?human)\b/i },
  { intent: 'reminder', confidence: 0.98, pattern: /\b(remind me|set (a )?reminder|reminder)\b/i },
  { intent: 'expense', confidence: 0.95, pattern: /^(?:i\s+)?(?:spent|paid|bought|expense(?:d)?)\b/i },
  { intent: 'note', confidence: 0.93, pattern: /\b(save|remember|add|create)\s+(?:this\s+)?(?:a\s+)?(?:note|task)\b/i },
  { intent: 'lookup', confidence: 0.92, pattern: /\b(order|booking|appointment|track(?:ing)?)\b.{0,50}\b(status|where|check|lookup|look up|find|track)\b/i },
  { intent: 'appointment_request', confidence: 0.98, pattern: /\b(?:book|schedule|arrange|set up|make|request|reserve|fix|reservar|agendar)\b.{0,50}\b(?:an?\s+)?(?:appointment|meeting|call|cita|reuni[oó]n)\b|\b(?:appointment|meeting|call|cita|reuni[oó]n)\b.{0,50}\b(?:book|schedule|arrange|reserve|fix|reservar|agendar)\b|\b(?:appointment|meeting|call)\s+(?:i\s+(?:want|need)|please|for me)\b|\b(?:i want|i'd like|i would like|need|can i get)\s+(?:to\s+)?(?:book|schedule|fix|make\s+)?(?:an?\s+)?(?:appointment|meeting|call)\b|\bappointment\s+(?:kavali|kaavali|kavaali|book\s+cheyyali|book\s+cheyali)\b/iu },
  { intent: 'pricing', confidence: 0.91, pattern: /\b(price|pricing|cost|quote|budget|fee|charge|how much|entha|enthaa)\b/i },
  { intent: 'contact', confidence: 0.92, pattern: /\b(contact|email|phone|mobile|social|linkedin|instagram|website|whatsapp number|reach you)\b/i },
  { intent: 'projects', confidence: 0.91, pattern: /\b(project|projects|portfolio|github|built|build|made|apps?|websites?)\b/i },
  { intent: 'availability', confidence: 0.9, pattern: /\b(hours|availability|available|free time|open\s+slots?|slots|openings?|when.*(reply|respond|available|free))\b/i },
  { intent: 'owner_location', confidence: 0.93, pattern: /\b(where are you(?: located| based)?(?:\s+(?:right\s+)?now)?|where is the owner(?:\s+(?:right\s+)?now)?|what is your location|where do you live|ekkad\s*(?:unnaru|unaru|unnav|unav)|ekkad(?:a|i)\s*(?:unnaru|unaru|unnav|unav)?|(?:meeru|nuvvu|nuv)\s+ekkad(?:a|i))\b|(?:మీరు\s*)?ఎక్కడ(?:\s*(?:ఉన్నారు|ఉన్నావు))?/iu },
  { intent: 'smalltalk', confidence: 0.9, pattern: /^(?:enti(?:\s+bro)?|em(?:\s+antunav|\s+antunnav)?|emiti(?:\s+bro)?|what'?s up|how are you|ఏంటి)[?!. ]*$/iu },
  { intent: 'owner_profile', confidence: 0.9, pattern: /^(about|profile)$|\b(about (you|yourself|the owner)|who are you|who is this|your profile|tell me about you)\b/i },
  { intent: 'owner_profile', confidence: 0.9, pattern: /\b(what do you do for work|what kind of work do you do|what is your work|what does (the )?owner do|what is the owner's (job|profession))\b/i },
  { intent: 'capabilities', confidence: 0.9, pattern: /\b(what do you do(?: for me)?|what c(?:an|a)n? you do for me|how can you help|what can you help me with|what services do you offer)\b/i },
  { intent: 'help', confidence: 0.94, pattern: /\b(help|options|commands|what can you do|how does this work)\b/i },
  { intent: 'greeting', confidence: 0.99, pattern: /^(hi|hello|hey|good morning|good afternoon|good evening|namaskaram|namaste|నమస్కారం)( there)?[!. ]*$/iu },
  { intent: 'gratitude', confidence: 0.96, pattern: /^(thanks|thank you|thx|many thanks)[!. ]*$/i },
];

const CANDIDATE_INTENTS = new Set([
  ...INTENT_RULES.map((rule) => rule.intent),
  'cancellation_request',
  'negated_action',
  'conditional_action',
  'completed_action',
  'question',
  'other',
]);
const INTENT_AREAS = {
  appointment_request: 'booking',
  availability: 'booking',
  lookup: 'booking',
  cancellation_request: 'booking',
  negated_action: 'booking',
  conditional_action: 'booking',
  completed_action: 'booking',
  pricing: 'pricing',
  contact: 'contact',
  projects: 'portfolio',
  owner_location: 'profile',
  owner_profile: 'profile',
  capabilities: 'support',
  help: 'support',
  handoff: 'support',
  message_request: 'support',
  note: 'records',
  reminder: 'records',
  expense: 'finance',
  privacy: 'privacy',
  greeting: 'conversation',
  gratitude: 'conversation',
  smalltalk: 'conversation',
  decline: 'conversation',
  acknowledgment: 'conversation',
  question: 'general',
  other: 'general',
};
const INTENT_ACTIONS = {
  appointment_request: 'create',
  availability: 'check_availability',
  lookup: 'check_status',
  cancellation_request: 'cancel',
  negated_action: 'preserve',
  conditional_action: 'clarify',
  completed_action: 'report_completed',
  pricing: 'quote',
  contact: 'get_contact',
  projects: 'list_projects',
  owner_location: 'get_location',
  owner_profile: 'get_profile',
  message_request: 'send_message',
  handoff: 'request_human',
  privacy: 'privacy_request',
  decline: 'decline',
  acknowledgment: 'acknowledge',
  question: 'answer',
};
const NEGATIVE_TERMS = /\b(angry|upset|frustrated|bad|terrible|worst|useless|stupid|hate|scam|fraud|cheat|broken|rude|disappointed|annoyed)\b/i;
const POSITIVE_TERMS = /\b(great|good|excellent|love|happy|helpful|wonderful|thanks|thank you|appreciate)\b/i;
const URGENT_TERMS = /\b(urgent|asap|emergency|call me|call now|speak to (a )?human|need (a )?human|real person|human agent|customer support|talk to (a )?(person|human|agent)|manager|escalate|immediately|help me now)\b/i;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'what', 'when', 'where', 'which', 'who', 'how', 'are', 'is', 'was', 'do', 'does', 'can', 'could', 'would', 'you', 'your', 'this', 'that', 'about', 'please', 'tell', 'me']);

function normalizeText(text) {
  return String(text || '').normalize('NFKC')
    .replace(/\bdoyou\b/gi, 'do you')
    .replace(/\b(?:appt|apointment|appointmet|appointmnt)\b/gi, 'appointment')
    .replace(/\b(?:tmrw|tmr|tommorow)\b/gi, 'tomorrow')
    .replace(/\b(?:availabilty|availablity)\b/gi, 'availability')
    .replace(/\b(?:prce|pirce|pricng)\b/gi, 'price')
    .replace(/\bdont\s+cancel\b/gi, "don't cancel")
    .replace(/\s+/g, ' ')
    .replace(/^[\s\p{P}\p{Extended_Pictographic}\uFE0F\u200D]+/gu, '')
    .replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D!.,;:]+$/gu, '')
    .trim();
}

function tokenize(text) {
  return normalizeText(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function classifyIntent(text) {
  const normalized = normalizeText(text);
  if (!normalized) return { intent: 'empty', confidence: 1, source: 'empty' };
  for (const rule of INTENT_RULES) {
    if (rule.pattern.test(normalized)) return { intent: rule.intent, confidence: rule.confidence, source: 'rule' };
  }
  if (/^(what|why|how|when|where|who|which|can|could|does|is|are|should|will|enduku|yenduku)\b/i.test(normalized) || /^(?:ఎందుకు|ఎందుకండి)/u.test(normalized) || /\?\s*$/.test(normalized)) {
    return { intent: 'question', confidence: 0.76, source: 'question' };
  }
  return { intent: 'other', confidence: 0.35, source: 'fallback' };
}

function detectLanguage(text) {
  const normalized = normalizeText(text);
  if (/[\u0C00-\u0C7F]/.test(normalized)) return 'telugu';
  if (/[\u0900-\u097F]/.test(normalized)) return 'hindi';
  if (/\b(ekkada|ekkadi|ekkadunnaru|ekkadunaru|ekkadunnav|ekkadunav|unnaru|unaru|unnav|unav|enduku|yenduku|enti|emiti|antunav|antunnav|ledu|vaddu|oddu|sare|avunu|meeru|nuvvu|nuv|cheppu|cheppandi|kavali|kaavali|cheyyali|cheyyandi|entha|enthaa)\b/i.test(normalized)) return 'telugu_transliteration';
  return 'english_or_hinglish';
}

function classifyCancellationAction(text) {
  const normalized = normalizeText(text);
  if (!/\b(?:cancel|cancell?ed|cancell?ing|delete|remove|reschedule)\b/i.test(normalized)
    && !/\bcancel\s+cheyy(?:aku|akandi|andi)\b/i.test(normalized)) return null;
  const hasBookingContext = /\b(?:booking|appointment|reservation|book|cita)\b/i.test(normalized)
    || /\bcancel\s+cheyy(?:aku|akandi|andi)\b/i.test(normalized);
  if (!hasBookingContext) return null;

  if (/\b(?:already|previously|earlier)\b.{0,24}\b(?:cancelled|canceled|deleted|removed)\b/i.test(normalized)
    || /\b(?:i|we)\s+(?:have\s+)?(?:already\s+)?(?:cancelled|canceled|deleted|removed)\b/i.test(normalized)) {
    return { act: 'completed', action: 'cancel_booking' };
  }
  if (/\b(?:don't|do not|dont|never|not)\s+(?:(?:want|need|plan|intend|mean|asking)\s+to\s+)?(?:please\s+)?(?:cancel|delete|remove|reschedule)\b/i.test(normalized)
    || /\bcancel\s+cheyy(?:aku|akandi)\b/i.test(normalized)) {
    return { act: 'negated', action: 'cancel_booking' };
  }
  if (/\b(?:might|may|maybe|considering|thinking about|if|unless|should i|could i|would i|not sure whether)\b.{0,48}\b(?:cancel|delete|remove|reschedule)\b/i.test(normalized)) {
    return { act: 'conditional', action: 'cancel_booking' };
  }
  if (/\b(?:cancel|delete|remove|reschedule)\s+(?:(?:my|the)\s+)?(?:booking|appointment|reservation)\b/i.test(normalized)
    || /\b(?:i\s+(?:want|need|would like|wanna)|please|could you|can you)\b.{0,48}\b(?:cancel|delete|remove|reschedule)\b/i.test(normalized)
    || /\bcancel\s+cheyyandi\b/i.test(normalized)
    || /\b(?:booking|appointment|reservation)\s+(?:cancel\s+)?cheyyandi\b/i.test(normalized)) {
    return { act: 'request', action: 'cancel_booking' };
  }
  return null;
}

function detectNegatedAction(text) {
  return classifyCancellationAction(text)?.act === 'negated' ? 'cancel_booking' : null;
}

function extractTemporalSlots(text) {
  const normalized = normalizeText(text);
  const weekday = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)';
  const datePattern = new RegExp(`\\b(?:today|tomorrow|this\\s+${weekday}|next\\s+${weekday}|${weekday}|on\\s+\\d{4}-\\d{1,2}-\\d{1,2}|on\\s+\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}|\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{4})\\b`, 'i');
  const dateMatch = normalized.match(datePattern);
  const dateRangeMatch = normalized.match(new RegExp(`\\b(?:between|from)\\s+((?:this\\s+|next\\s+)?${weekday})\\s+(?:and|to|through|-)\\s+((?:this\\s+|next\\s+)?${weekday})\\b`, 'i'));
  const dateCorrection = normalized.match(new RegExp(`\\b(?:not|instead of)\\s+(?:this\\s+|next\\s+)?(${weekday})[^,;.!?—-]*[,;—-]\\s*(?:but\\s+|rather\\s+|the\\s+)?((?:this|next)\\s+)?(${weekday})\\b`, 'i'));
  const correctedDate = dateCorrection ? `${dateCorrection[2] || ''}${dateCorrection[3]}`.trim() : '';
  const clock = '(?:[01]?\\d|2[0-3])(?::[0-5]\\d)?\\s*(?:am|pm)|(?:[01]?\\d|2[0-3]):[0-5]\\d';
  const timePattern = new RegExp(`\\b(?:at\\s*)?${clock}\\b`, 'gi');
  const times = [...normalized.matchAll(timePattern)].map((match) => match[0].replace(/^at\s*/i, '').trim());
  const timeRangePattern = new RegExp(`\\b(?:between|from)\\s+(${clock}|(?:[01]?\\d|2[0-3]))\\s+(?:and|to|through|-)\\s+(${clock}|(?:[01]?\\d|2[0-3]))\\b`, 'i');
  const timeRangeMatch = normalized.match(timeRangePattern);
  const correctionPattern = new RegExp(`\\bnot\\s+(?:the\\s+)?(?:at\\s*)?(${clock})[^,;.!?—-]*[,;—-]\\s*(?:the\\s+)?(?:at\\s*)?(${clock})\\b`, 'i');
  const correction = normalized.match(correctionPattern);
  const meantTimePattern = new RegExp(`\\b(?:i\\s+meant|instead\\s+of|rather\\s+than|actually)\\s+(?:not\\s+)?(?:the\\s+)?(?:at\\s*)?(${clock})\\b`, 'i');
  const meantTime = normalized.match(meantTimePattern);
  const correctedTime = correction?.[2] || meantTime?.[1] || '';
  const timePhrase = correctedTime || (!timeRangeMatch ? times[times.length - 1] : '') || '';
  const timeWindowMatch = normalized.match(/\b(early morning|morning|late morning|afternoon|after lunch|late afternoon|evening|night)\b/i);
  const excludedWeekdays = [...normalized.matchAll(new RegExp(`\\b(?:except|excluding|other than|not on)\\s+(${weekday})\\b`, 'gi'))]
    .map((match) => match[1].toLowerCase());
  const unqualifiedTime = /\bat\s+(?:[1-9]|1[0-2])\b(?!\s*(?:am|pm|:))/i.test(normalized);
  const datePhrase = correctedDate || (dateRangeMatch ? '' : dateMatch?.[0].replace(/^on\s+/i, '') || '');
  const dateAmbiguous = Boolean(datePhrase && new RegExp(`^${weekday}$`, 'i').test(datePhrase));
  const hasExactTime = Boolean(timePhrase) || unqualifiedTime;
  return {
    datePhrase,
    dateAmbiguous,
    timePhrase,
    correctedDate,
    correctedTime,
    timeCandidates: times,
    dateRange: dateRangeMatch ? [dateRangeMatch[1].trim(), dateRangeMatch[2].trim()] : [],
    timeRange: timeRangeMatch ? [timeRangeMatch[1].trim(), timeRangeMatch[2].trim()] : [],
    timeWindow: timeWindowMatch?.[1] || '',
    excludedWeekdays,
    hasDate: Boolean((dateMatch && !dateRangeMatch) || correctedDate),
    hasTime: hasExactTime,
    hasTimePreference: hasExactTime || Boolean(timeRangeMatch || timeWindowMatch),
    dateOnly: Boolean(dateMatch || correctedDate) && !hasExactTime,
    timeOnly: hasExactTime && !dateMatch && !correctedDate,
    timeAmbiguous: unqualifiedTime && !/\b(?:am|pm)\b|\b\d{1,2}:\d{2}\b/i.test(timePhrase),
    correction: Boolean(dateCorrection || correction || meantTime || /\b(?:i meant|instead)\b/i.test(normalized)
      || (/\bactually\b/i.test(normalized) && (dateMatch || times.length))),
  };
}

function classifyCandidate(text) {
  const normalized = normalizeText(text);
  const temporal = extractTemporalSlots(normalized);
  const cancellationAction = classifyCancellationAction(normalized);
  if (cancellationAction) {
    const actionConfig = {
      negated: { intent: 'negated_action', confidence: 0.99, source: 'shadow_negation', action: 'preserve' },
      conditional: { intent: 'conditional_action', confidence: 0.84, source: 'shadow_uncertainty', action: 'clarify' },
      completed: { intent: 'completed_action', confidence: 0.97, source: 'shadow_completed', action: 'report_completed' },
      request: { intent: 'cancellation_request', confidence: 0.96, source: 'shadow_rule', action: 'cancel' },
    }[cancellationAction.act];
    return {
      intent: actionConfig.intent,
      confidence: actionConfig.confidence,
      source: actionConfig.source,
      temporal,
      negatedAction: cancellationAction.act === 'negated' ? cancellationAction.action : null,
      cancellationAct: cancellationAction.act,
      candidates: [{ intent: actionConfig.intent, area: 'booking', action: actionConfig.action }],
    };
  }

  const matches = INTENT_RULES.flatMap((rule) => {
    const match = rule.pattern.exec(normalized);
    return match ? [{ intent: rule.intent, confidence: rule.confidence, index: match.index }] : [];
  }).sort((a, b) => a.index - b.index);
  if (/\b(?:book|schedule|reserve)\b.{0,40}\b(?:today|tomorrow|this\s+|next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(normalized)
    && !matches.some(({ intent }) => intent === 'appointment_request')) {
    matches.push({ intent: 'appointment_request', confidence: 0.82, index: normalized.search(/\b(?:book|schedule|reserve)\b/i) });
    matches.sort((a, b) => a.index - b.index);
  }
  const question = /^(what|why|how|when|where|who|which|can|could|does|is|are|should|will|enduku|yenduku)\b/i.test(normalized)
    || /^(?:ఎందుకు|ఎందుకండి)/u.test(normalized)
    || /\?\s*$/.test(normalized);
  if (!matches.length && question) matches.push({ intent: 'question', confidence: 0.76, index: 0 });
  if (!matches.length) matches.push({ intent: 'other', confidence: 0.35, index: 0 });

  const candidates = [];
  for (const match of matches) {
    if (candidates.some((candidate) => candidate.intent === match.intent)) continue;
    candidates.push({
      intent: match.intent,
      area: INTENT_AREAS[match.intent] || 'general',
      action: INTENT_ACTIONS[match.intent] || 'inquire',
    });
  }
  const first = matches[0];
  return {
    intent: first.intent,
    confidence: first.confidence,
    source: first.intent === 'question' || first.intent === 'other' ? 'shadow_heuristic' : 'shadow_rule',
    temporal,
    negatedAction: null,
    cancellationAct: null,
    candidates,
  };
}

function questionType(text, intent) {
  if (intent !== 'owner_location') return '';
  return /\b(?:right\s+now|currently|live\s+location|where are you(?:\s+(?:located|based))?\s+now)\b/i.test(text)
    ? 'live_location'
    : 'profile_location';
}

function conversationAct(text, { activeFlow = false } = {}) {
  const normalized = normalizeText(text);
  const cancellationAction = classifyCancellationAction(normalized);
  if (cancellationAction?.act === 'conditional') return 'conditional';
  if (cancellationAction?.act === 'completed') return 'completed_report';
  if (cancellationAction?.act === 'negated') return 'negation';
  if (/\b(?:i meant|instead|rather than|not the\b)/i.test(normalized)) return 'correction';
  if (/^(?:no|nope|nah|no thanks|no thank you|not now|ledu|vaddu|oddu|లేదు|వద్దు)[!. ]*$/iu.test(normalized)) return 'decline';
  if (/^(?:yes|y|confirm|confirmed|ok|okay|sure|avunu|సరే|అవును)[!. ]*$/iu.test(normalized)) return 'confirmation';
  if (activeFlow) return 'answer';
  if (/^(?:what|why|how|when|where|who|which|can|could|does|is|are)\b/i.test(normalized) || /\?\s*$/.test(normalized)) return 'question';
  return normalized ? 'new_request' : 'unknown';
}

function analyzeCandidate(text, options = {}) {
  const base = analyze(text);
  const candidate = classifyCandidate(base.normalized);
  const areas = [...new Set(candidate.candidates.map((item) => item.area))];
  const multiIntent = areas.length > 1;
  const temporal = candidate.temporal;
  const bookingNeedsDetails = candidate.intent === 'appointment_request'
    ? !temporal.hasDate || !temporal.hasTime || temporal.timeAmbiguous || temporal.dateAmbiguous
      || Boolean(temporal.dateRange.length || temporal.timeRange.length || temporal.timeWindow)
    : candidate.intent === 'cancellation_request'
      ? !/\bBKG-[A-Z0-9]{4,}\b/i.test(base.normalized)
      : false;
  const question = questionType(base.normalized, candidate.intent);
  return {
    ...base,
    intent: candidate.intent,
    confidence: candidate.confidence,
    source: candidate.source,
    area: INTENT_AREAS[candidate.intent] || 'general',
    action: INTENT_ACTIONS[candidate.intent] || (candidate.intent === 'cancellation_request' ? 'cancel' : 'inquire'),
    intents: candidate.candidates,
    multiIntent,
    conversationAct: conversationAct(base.normalized, options),
    questionType: question,
    negatedAction: candidate.negatedAction,
    cancellationAct: candidate.cancellationAct || null,
    languageSignals: detectLanguageSignals(base.normalized),
    classifierVersion: CANDIDATE_VERSION,
    temporal,
    needsClarification: candidate.confidence < 0.6 || multiIntent || bookingNeedsDetails,
  };
}

function detectLanguageSignals(text) {
  const normalized = normalizeText(text);
  const teluguScript = /[\u0C00-\u0C7F]/.test(normalized);
  const hindiScript = /[\u0900-\u097F]/.test(normalized);
  const transliteratedTelugu = /\b(ekkada|ekkadi|ekkadunnaru|ekkadunaru|ekkadunnav|ekkadunav|unnaru|unaru|unnav|unav|enduku|yenduku|enti|emiti|antunav|antunnav|ledu|vaddu|oddu|sare|avunu|meeru|nuvvu|nuv|cheppu|cheppandi|kavali|kaavali|cheyyali|cheyyandi|entha|enthaa)\b/i.test(normalized);
  const englishTokens = (normalized.match(/\b(?:the|and|for|with|what|when|where|who|how|please|can|could|would|book|appointment|price|cost|tomorrow|today)\b/gi) || []).length;
  const mixed = (teluguScript || transliteratedTelugu) && englishTokens > 0;
  return { teluguScript, hindiScript, transliteratedTelugu, mixed, englishTokens };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractEntities(text, options = {}) {
  const normalized = normalizeText(text);
  const entities = [];
  const add = (type, values) => {
    for (const value of values) entities.push({ type, value });
  };
  add('email', normalized.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi) || []);
  add('url', normalized.match(/\bhttps?:\/\/[^\s<>()]+/gi) || []);
  add('phone', normalized.match(/(?<![\w@])(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d(?:[\s.-]?\d){4,12}(?!\w)/g) || []);
  const amountPattern = /(?:₹|rs\.?\s?|inr\s?|\$\s?|\busd\s?)\d[\d,]*(?:\.\d+)?\s*(?:k|thousand|lakh|lac|crore|cr)?|\b\d[\d,]*(?:\.\d+)?\s*(?:k|thousand|lakh|lac|crore|cr)\b/gi;
  for (const match of normalized.matchAll(amountPattern)) {
    const raw = match[0].trim();
    const number = Number((raw.match(/\d[\d,]*(?:\.\d+)?/) || ['0'])[0].replace(/,/g, ''));
    const unit = (raw.match(/(k|thousand|lakh|lac|crore|cr)\s*$/i) || [])[1]?.toLowerCase();
    const multiplier = ['k', 'thousand'].includes(unit) ? 1000
      : ['lakh', 'lac'].includes(unit) ? 100000
        : ['crore', 'cr'].includes(unit) ? 10000000 : 1;
    const currency = /₹|\brs\.?|\binr\b/i.test(raw) ? 'INR'
      : /\$|\busd\b/i.test(raw) ? 'USD' : null;
    const prefix = normalized.slice(Math.max(0, match.index - 30), match.index);
    entities.push({
      type: /\b(?:budget|under|below|less than|up to|maximum|max)\b/i.test(prefix) ? 'budget' : 'amount',
      value: raw,
      normalizedValue: number * multiplier,
      currency,
    });
  }
  const bookingReferences = normalized.match(/\bBKG-[A-Z0-9]{4,}\b/gi) || [];
  add('booking_reference', bookingReferences);
  const services = options.services || C.PROFILE.services || [];
  const packages = options.packages || C.PROFILE.packages || [];
  for (const [type, terms] of [['service', services], ['package', packages]]) {
    for (const term of terms) {
      if (typeof term !== 'string' || !term.trim()) continue;
      const escaped = escapeRegExp(term.trim());
      if (new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(normalized)) {
        entities.push({ type, value: term.trim() });
      }
    }
  }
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
    classifierVersion: NLU_VERSION,
    normalized,
    tokens,
    intent: classified.intent,
    confidence: classified.confidence,
    source: classified.source,
    language: detectLanguage(normalized),
    sentiment: sentiment(normalized),
    urgent: URGENT_TERMS.test(normalized),
    entities: extractEntities(normalized),
    topics,
  };
}

module.exports = {
  NLU_VERSION, CANDIDATE_VERSION, CANDIDATE_INTENTS, normalizeText, tokenize, classifyIntent, detectLanguage,
  detectNegatedAction, classifyCancellationAction, extractTemporalSlots, analyze, analyzeCandidate,
  detectLanguageSignals,
  extractEntities, sentiment,
};
