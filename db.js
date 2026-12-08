import mongoose from 'mongoose';

const { Schema, model } = mongoose;

// ---------- Users ----------
const UserSchema = new Schema(
  {
    id: { type: String, unique: true, index: true }, // phone number digits (or LID if number unknown)
    jid: String, // last JID we can reply to
    name: String,
    balance: { type: Number, default: 0 },
    banned: { type: Boolean, default: false },
    totalSpent: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// ---------- Products (e.g. "Drip Client") ----------
const ProductSchema = new Schema(
  {
    name: { type: String, unique: true },
    desc: { type: String, default: '' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// ---------- Plans: any number of days, any price ----------
const PlanSchema = new Schema(
  {
    pid: { type: String, unique: true, index: true }, // e.g. P1
    product: String, // product name
    days: Number,
    price: Number,
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// ---------- Key stock ----------
const KeySchema = new Schema(
  {
    plan: { type: String, index: true }, // plan pid
    key: String,
    used: { type: Boolean, default: false, index: true },
    soldTo: String,
    soldAt: Date,
  },
  { timestamps: true }
);
KeySchema.index({ plan: 1, key: 1 }, { unique: true });

// ---------- Orders ----------
const OrderSchema = new Schema(
  {
    oid: { type: String, unique: true, index: true }, // e.g. O1001
    user: String,
    product: String,
    plan: String,
    days: Number,
    price: Number,
    key: String,
    expiresAt: Date,
    reminded: { type: Boolean, default: false }, // expiry reminder already sent
  },
  { timestamps: true }
);

// ---------- Wallet top-up requests (verified by admin) ----------
const TopupSchema = new Schema(
  {
    tid: { type: String, unique: true, index: true }, // e.g. T1001
    user: String,
    amount: Number,
    slip: Buffer, // payment slip image
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    note: String,
    handledBy: String,
    handledAt: Date,
  },
  { timestamps: true }
);

// ---------- Wallet transaction log ----------
const TxSchema = new Schema(
  {
    user: { type: String, index: true },
    type: { type: String, enum: ['credit', 'debit', 'refund'] },
    amount: Number,
    balanceAfter: Number,
    note: String,
    by: String,
  },
  { timestamps: true }
);

// ---------- Key/value settings (logo, payment details, admins...) ----------
const SettingSchema = new Schema({
  key: { type: String, unique: true },
  value: Schema.Types.Mixed,
});

// ---------- Auto-increment counters ----------
const CounterSchema = new Schema({ _id: String, seq: Number });

export const User = model('User', UserSchema);
export const Product = model('Product', ProductSchema);
export const Plan = model('Plan', PlanSchema);
export const Key = model('Key', KeySchema);
export const Order = model('Order', OrderSchema);
export const Topup = model('Topup', TopupSchema);
export const Tx = model('Tx', TxSchema);
export const Setting = model('Setting', SettingSchema);
const Counter = model('Counter', CounterSchema);

export async function connectDB(uri) {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  console.log('MongoDB connected');
}

export async function nextId(name, prefix, start = 1000) {
  const c = await Counter.findByIdAndUpdate(name, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return `${prefix}${start + c.seq}`;
}

export async function getSetting(key, def = null) {
  const s = await Setting.findOne({ key }).lean();
  return s ? s.value : def;
}

export async function setSetting(key, value) {
  await Setting.updateOne({ key }, { $set: { value } }, { upsert: true });
}

export async function getOrCreateUser(id, jid, name) {
  const update = { $setOnInsert: { id } };
  const set = {};
  if (jid) set.jid = jid;
  if (name) set.name = name;
  if (Object.keys(set).length) update.$set = set;
  return User.findOneAndUpdate({ id }, update, { upsert: true, new: true });
}

/**
 * Change a user's wallet balance and log it.
 * For debits, only succeeds when the balance is high enough (atomic).
 * Returns the updated user, or null if the debit failed.
 */
export async function changeBalance(id, amount, type, note, by) {
  const filter = { id };
  if (amount < 0) filter.balance = { $gte: -amount };
  const user = await User.findOneAndUpdate(filter, { $inc: { balance: amount } }, { new: true });
  if (!user) return null;
  await Tx.create({ user: id, type, amount: Math.abs(amount), balanceAfter: user.balance, note, by });
  return user;
}
