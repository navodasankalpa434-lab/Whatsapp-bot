import mongoose from 'mongoose';
import { BufferJSON, initAuthCreds, proto } from 'baileys';

/**
 * Baileys auth state stored in MongoDB, so the session survives
 * Heroku/Kurox restarts (their file system is wiped on every restart).
 */
export async function useMongoAuthState(collectionName = 'wa_session') {
  const col = mongoose.connection.db.collection(collectionName);

  const write = async (id, data) => {
    const value = JSON.stringify(data, BufferJSON.replacer);
    await col.updateOne({ _id: id }, { $set: { value } }, { upsert: true });
  };
  const read = async (id) => {
    const doc = await col.findOne({ _id: id });
    return doc ? JSON.parse(doc.value, BufferJSON.reviver) : null;
  };
  const remove = async (id) => {
    await col.deleteOne({ _id: id });
  };

  const creds = (await read('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? write(key, value) : remove(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => write('creds', creds),
    clear: () => col.deleteMany({}),
  };
}
