/**
 * Owner-verified system settings (Phase 1 — Data Foundation).
 * Stored in system_settings; consumed by Phase 3 AI context to avoid unverified claims.
 */
const { z } = require('zod');
const mongo = require('./mongo');
const { redactSensitiveText } = require('../utils/privacy');
const records = require('./records');

const PROFILE_KEY = 'business_profile';

const serviceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(''),
  priceHint: z.string().trim().max(200).default(''),
  durationMinutes: z.number().int().min(1).max(1440).nullable().optional(),
  approved: z.boolean().default(false),
});

const profileSchema = z.object({
  businessName: z.string().trim().min(1).max(120),
  tagline: z.string().trim().max(200).default(''),
  description: z.string().trim().max(2000).default(''),
  contact: z.object({
    email: z.string().trim().max(160).default(''),
    phone: z.string().trim().max(40).default(''),
    website: z.string().trim().max(300).default(''),
  }).default({}),
  services: z.array(serviceSchema).max(50).default([]),
  verified: z.boolean().default(false),
});

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

async function getBusinessProfile() {
  requireMongo();
  const doc = await (await mongo.collection('system_settings')).findOne({ _id: PROFILE_KEY });
  return doc?.value || null;
}

async function saveBusinessProfile(input) {
  requireMongo();
  const parsed = profileSchema.parse(input);
  const value = {
    ...parsed,
    businessName: redactSensitiveText(parsed.businessName).slice(0, 120),
    tagline: redactSensitiveText(parsed.tagline).slice(0, 200),
    description: redactSensitiveText(parsed.description).slice(0, 2000),
    services: parsed.services.map((service) => ({
      ...service,
      name: redactSensitiveText(service.name).slice(0, 120),
      description: redactSensitiveText(service.description).slice(0, 500),
      priceHint: redactSensitiveText(service.priceHint).slice(0, 200),
    })),
    verified_at: parsed.verified ? new Date() : null,
    updated_at: new Date(),
  };
  const now = new Date();
  await (await mongo.collection('system_settings')).updateOne(
    { _id: PROFILE_KEY },
    { $set: { key: PROFILE_KEY, value, updated_at: now }, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
  await records.logAudit('business_profile_saved', {
    verified: value.verified,
    services: value.services.length,
    approved_services: value.services.filter((s) => s.approved).length,
  });
  return value;
}

module.exports = { PROFILE_KEY, profileSchema, getBusinessProfile, saveBusinessProfile };
