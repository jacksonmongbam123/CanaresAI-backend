import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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

  async findOne(filter) {
    if (isMongoConnected()) {
      const doc = await this.mongooseModel.findOne(filter).lean();
      return doc ?? null;
    }
    const found = this.getBucket().find((item) => matchesFilter(item, filter));
    return found ? structuredClone(found) : null;
  }

  async findMany(filter = {}, options = {}) {
    if (isMongoConnected()) {
      let query = this.mongooseModel.find(filter);
      if (options.sort) query = query.sort(options.sort);
      if (options.skip) query = query.skip(options.skip);
      if (options.limit) query = query.limit(options.limit);
      return query.lean();
    }

    let items = this.getBucket().filter((item) => matchesFilter(item, filter));
    if (options.sort) {
      const entries = Object.entries(options.sort);
      items = [...items].sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = a[field] ?? '';
          const bv = b[field] ?? '';
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    const start = options.skip ?? 0;
    const end = options.limit ? start + options.limit : undefined;
    return items.slice(start, end).map((item) => structuredClone(item));
  }

  async count(filter = {}) {
    if (isMongoConnected()) {
      return this.mongooseModel.countDocuments(filter);
    }
    return this.getBucket().filter((item) => matchesFilter(item, filter)).length;
  }

  async updateOne(filter, update) {
    if (isMongoConnected()) {
      const doc = await this.mongooseModel
        .findOneAndUpdate(filter, { ...update, updatedAt: new Date() }, { new: true })
        .lean();
      return doc ?? null;
    }

    const bucket = this.getBucket();
    const index = bucket.findIndex((item) => matchesFilter(item, filter));
    if (index === -1) return null;

    const current = bucket[index];
    const next = { ...current, ...update, updatedAt: new Date().toISOString() };
    bucket[index] = next;
    persistStore();
    return structuredClone(next);
  }

  async updateMany(filter, update) {
    if (isMongoConnected()) {
      const result = await this.mongooseModel.updateMany(filter, {
        ...update,
        updatedAt: new Date(),
      });
      return result.modifiedCount ?? 0;
    }

    const bucket = this.getBucket();
    let count = 0;
    const now = new Date().toISOString();
    for (let i = 0; i < bucket.length; i++) {
      if (matchesFilter(bucket[i], filter)) {
        bucket[i] = { ...bucket[i], ...update, updatedAt: now };
        count++;
      }
    }
    if (count > 0) persistStore();
    return count;
  }

  async deleteOne(filter) {
    if (isMongoConnected()) {
      const result = await this.mongooseModel.deleteOne(filter);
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
      const result = await this.mongooseModel.deleteMany(filter);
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
