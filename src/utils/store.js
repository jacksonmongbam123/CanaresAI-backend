import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { isMongoConnected } from '../../config/database.js';

const DATA_DIR = path.resolve(process.cwd(), 'backend', '.data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

let memoryDb = null;

function ensureStoreLoaded() {
  if (memoryDb) return memoryDb;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      memoryDb = JSON.parse(raw);
      return memoryDb;
    }
  } catch {
    // Initialize fresh store if unreadable
  }
  memoryDb = {};
  return memoryDb;
}

function persistStore() {
  if (!memoryDb) return;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmp = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(memoryDb), 'utf8');
    fs.renameSync(tmp, STORE_FILE);
  } catch {
    // Non-fatal in ephemeral read-only environments
  }
}

export function generateObjectId() {
  return crypto.randomBytes(12).toString('hex');
}

function matchesCondition(docValue, condition) {
  if (condition && typeof condition === 'object' && !Array.isArray(condition) && !(condition instanceof Date)) {
    for (const [op, target] of Object.entries(condition)) {
      if (op === '$in' && Array.isArray(target)) {
        if (!target.map(String).includes(String(docValue))) return false;
      } else if (op === '$ne') {
        if (String(docValue) === String(target)) return false;
      } else if (op === '$lte') {
        if (new Date(docValue).getTime() > new Date(target).getTime()) return false;
      } else if (op === '$lt') {
        if (new Date(docValue).getTime() >= new Date(target).getTime()) return false;
      } else if (op === '$gte') {
        if (new Date(docValue).getTime() < new Date(target).getTime()) return false;
      } else if (op === '$gt') {
        if (new Date(docValue).getTime() <= new Date(target).getTime()) return false;
      }
    }
    return true;
  }

  if (docValue instanceof Date || condition instanceof Date) {
    return new Date(docValue).getTime() === new Date(condition).getTime();
  }
  return String(docValue) === String(condition);
}

function matchesFilter(doc, filter) {
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    if (key === '$or' && Array.isArray(value)) {
      const anyMatch = value.some((sub) => matchesFilter(doc, sub));
      if (!anyMatch) return false;
      continue;
    }
    if (!matchesCondition(doc[key], value)) {
      return false;
    }
  }
  return true;
}

/**
 * Mongoose runs with `sanitizeFilter: true`, which wraps every query operator in `$eq`.
 * Filters reaching the repository are built by server code (request input is stripped of
 * `$` keys by `sanitizeInputs`), so operator objects such as `{ $in: [...] }` are marked
 * trusted here. Without this, `$in` / `$gte` queries match nothing on MongoDB.
 */
export function trustOperators(filter) {
  if (!filter || typeof filter !== 'object') return filter;
  const out = {};
  for (const [key, value] of Object.entries(filter)) {
    if ((key === '$or' || key === '$and') && Array.isArray(value)) {
      out[key] = value.map(trustOperators);
      continue;
    }
    const isPlainObject =
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype;
    out[key] =
      isPlainObject && Object.keys(value).some((k) => k.startsWith('$')) ? mongoose.trusted(value) : value;
  }
  return out;
}

/**
 * MongoDB treats an update document with no top-level `$` operators as a full
 * REPLACEMENT, not a partial update: every field the caller didn't list gets
 * deleted from the stored document, silently. Every call site in this file
 * only ever intends a partial patch ("change these fields, leave the rest"),
 * so this always wraps a plain field-map in `$set` before it reaches the
 * driver. If a caller ever passes real operators (e.g. `$inc`, `$push`)
 * directly, those are left untouched and merged alongside `$set`.
 */
function toSetUpdate(update) {
  if (!update || typeof update !== 'object') return update;
  const setFields = {};
  const rest = {};
  for (const [key, value] of Object.entries(update)) {
    if (key.startsWith('$')) {
      rest[key] = value;
    } else {
      setFields[key] = value;
    }
  }
  return Object.keys(setFields).length ? { ...rest, $set: setFields } : rest;
}

/**
 * Mirrors toSetUpdate's semantics for the in-memory fallback store: plain
 * fields and `$set` fields are merged in, and `$unset` fields are deleted
 * from the document entirely (not set to null/undefined-but-present) — the
 * same distinction that matters for a sparse unique index on the real
 * MongoDB side (see whatsapp-link.model.js's `phone` field).
 */
function applyInMemoryUpdate(doc, update) {
  const next = { ...doc };
  for (const [key, value] of Object.entries(update)) {
    if (key === '$set' && value && typeof value === 'object') {
      Object.assign(next, value);
    } else if (key === '$unset' && value && typeof value === 'object') {
      for (const field of Object.keys(value)) delete next[field];
    } else if (!key.startsWith('$')) {
      next[key] = value;
    }
  }
  return next;
}

function sortItems(items, sort) {
  if (!sort) return items;
  const entries = Object.entries(sort);
  return [...items].sort((a, b) => {
    for (const [field, dir] of entries) {
      const av = a[field] ?? '';
      const bv = b[field] ?? '';
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
    }
    return 0;
  });
}

export class CollectionRepository {
  constructor(collectionName, mongooseModel) {
    this.collectionName = collectionName;
    this.mongooseModel = mongooseModel;
  }

  getBucket() {
    const db = ensureStoreLoaded();
    if (!db[this.collectionName]) {
      db[this.collectionName] = [];
    }
    return db[this.collectionName];
  }

  async create(payload) {
    if (isMongoConnected()) {
      const doc = await this.mongooseModel.create(payload);
      return doc.toObject();
    }
    const bucket = this.getBucket();
    const now = new Date().toISOString();
    const record = {
      ...payload,
      _id: payload._id ? String(payload._id) : generateObjectId(),
      createdAt: now,
      updatedAt: now,
    };
    bucket.push(record);
    persistStore();
    return structuredClone(record);
  }

  async findById(id) {
    if (isMongoConnected()) {
      const doc = await this.mongooseModel.findById(id).lean();
      return doc ?? null;
    }
    const found = this.getBucket().find((item) => String(item._id) === String(id));
    return found ? structuredClone(found) : null;
  }

  async findOne(filter, options = {}) {
    if (isMongoConnected()) {
      let query = this.mongooseModel.findOne(trustOperators(filter));
      if (options.sort) query = query.sort(options.sort);
      const doc = await query.lean();
      return doc ?? null;
    }
    const matches = this.getBucket().filter((item) => matchesFilter(item, filter));
    const found = sortItems(matches, options.sort)[0];
    return found ? structuredClone(found) : null;
  }

  async findMany(filter = {}, options = {}) {
    if (isMongoConnected()) {
      let query = this.mongooseModel.find(trustOperators(filter));
      if (options.sort) query = query.sort(options.sort);
      if (options.skip) query = query.skip(options.skip);
      if (options.limit) query = query.limit(options.limit);
      return query.lean();
    }

    let items = this.getBucket().filter((item) => matchesFilter(item, filter));
    items = sortItems(items, options.sort);
    const start = options.skip ?? 0;
    const end = options.limit ? start + options.limit : undefined;
    return items.slice(start, end).map((item) => structuredClone(item));
  }

  async count(filter = {}) {
    if (isMongoConnected()) {
      return this.mongooseModel.countDocuments(trustOperators(filter));
    }
    return this.getBucket().filter((item) => matchesFilter(item, filter)).length;
  }

  async updateOne(filter, update) {
    if (isMongoConnected()) {
      const doc = await this.mongooseModel
        .findOneAndUpdate(trustOperators(filter), toSetUpdate({ ...update, updatedAt: new Date() }), {
          returnDocument: 'after',
        })
        .lean();
      return doc ?? null;
    }

    const bucket = this.getBucket();
    const index = bucket.findIndex((item) => matchesFilter(item, filter));
    if (index === -1) return null;

    const current = bucket[index];
    const next = { ...applyInMemoryUpdate(current, update), updatedAt: new Date().toISOString() };
    bucket[index] = next;
    persistStore();
    return structuredClone(next);
  }

  async updateMany(filter, update) {
    if (isMongoConnected()) {
      const result = await this.mongooseModel.updateMany(
        trustOperators(filter),
        toSetUpdate({ ...update, updatedAt: new Date() })
      );
      return result.modifiedCount ?? 0;
    }

    const bucket = this.getBucket();
    let count = 0;
    const now = new Date().toISOString();
    for (let i = 0; i < bucket.length; i++) {
      if (matchesFilter(bucket[i], filter)) {
        bucket[i] = { ...applyInMemoryUpdate(bucket[i], update), updatedAt: now };
        count++;
      }
    }
    if (count > 0) persistStore();
    return count;
  }

  async deleteOne(filter) {
    if (isMongoConnected()) {
      const result = await this.mongooseModel.deleteOne(trustOperators(filter));
      return (result.deletedCount ?? 0) > 0;
    }
    const bucket = this.getBucket();
    const index = bucket.findIndex((item) => matchesFilter(item, filter));
    if (index === -1) return false;
    bucket.splice(index, 1);
    persistStore();
    return true;
  }

  async deleteMany(filter) {
    if (isMongoConnected()) {
      const result = await this.mongooseModel.deleteMany(trustOperators(filter));
      return result.deletedCount ?? 0;
    }
    const bucket = this.getBucket();
    const before = bucket.length;
    const kept = bucket.filter((item) => !matchesFilter(item, filter));
    const db = ensureStoreLoaded();
    db[this.collectionName] = kept;
    const removed = before - kept.length;
    if (removed > 0) persistStore();
    return removed;
  }
}
