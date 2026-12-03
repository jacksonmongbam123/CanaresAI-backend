// The tests run on the built-in file store, which accepts any data. This audit checks every
// repository call against the Mongoose schema as well, so data that MongoDB would reject or
// silently drop (unknown fields, bad enum values, missing required fields) fails the tests
// without needing a database.
import { CollectionRepository } from '../../src/utils/store.js';

export const schemaViolations = [];

function report(repo, action, detail) {
  const entry = `${repo.collectionName}.${action}: ${detail}`;
  if (!schemaViolations.includes(entry)) schemaViolations.push(entry);
}

function checkFields(repo, action, fields) {
  for (const key of Object.keys(fields || {})) {
    if (key === '$or' || key === '$and') {
      for (const sub of fields[key]) checkFields(repo, action, sub);
    } else if (!repo.mongooseModel.schema.path(key)) {
      report(repo, action, `field "${key}" is not in the schema`);
    }
  }
}

async function validate(repo, action, data, onlyGivenPaths) {
  const doc = new repo.mongooseModel(data);
  try {
    await doc.validate(onlyGivenPaths ? Object.keys(data) : undefined);
  } catch (err) {
    report(repo, action, err.message);
  }
}

export function installSchemaAudit() {
  const proto = CollectionRepository.prototype;
  const original = {};
  for (const name of ['create', 'findOne', 'findMany', 'count', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany']) {
    original[name] = proto[name];
  }

  proto.create = async function create(payload) {
    checkFields(this, 'create', payload);
    await validate(this, 'create', payload, false);
    return original.create.call(this, payload);
  };
  for (const name of ['updateOne', 'updateMany']) {
    proto[name] = async function update(filter, changes) {
      checkFields(this, `${name} filter`, filter);
      checkFields(this, name, changes);
      await validate(this, name, changes, true);
      return original[name].call(this, filter, changes);
    };
  }
  for (const name of ['findOne', 'findMany', 'count', 'deleteOne', 'deleteMany']) {
    proto[name] = function read(filter, ...rest) {
      checkFields(this, `${name} filter`, filter);
      return original[name].call(this, filter, ...rest);
    };
  }
}
