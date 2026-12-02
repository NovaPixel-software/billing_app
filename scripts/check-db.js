// Checks the MongoDB connection in app/.env without printing the password.
//   node scripts/check-db.js
const fs = require('fs'), path = require('path');
const envFile = path.join(__dirname, '..', '.env');
if (!process.env.MONGODB_URI && fs.existsSync(envFile)) process.loadEnvFile(envFile);
const { MongoClient } = require('mongodb');
(async () => {
  const uri = process.env.MONGODB_URI || '';
  if (!uri) throw new Error('MONGODB_URI is not set');
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  const t0 = Date.now();
  await c.connect();
  const db = c.db();
  await db.command({ ping: 1 });
  console.log('Connected to database "' + db.databaseName + '" in ' + (Date.now() - t0) + ' ms');
  const cols = await db.listCollections({}, { nameOnly: true }).toArray();
  console.log('Collections:', cols.map(x => x.name).join(', ') || '(none)');
  for (const x of cols) console.log('  ' + x.name + ': ' + await db.collection(x.name).countDocuments() + ' documents');
  // write test: insert and remove one document in a scratch collection
  const r = await db.collection('_connection_check').insertOne({ at: new Date() });
  await db.collection('_connection_check').deleteOne({ _id: r.insertedId });
  await db.collection('_connection_check').drop().catch(() => {});
  console.log('Write permission: OK');
  await c.close();
})().catch(e => {
  const m = String(e && e.message || e);
  console.error('NOT CONNECTED:', /auth|Authentication/i.test(m) ? 'wrong username or password' : /whitelist|IP|timed out|Server selection/i.test(m) ? 'cannot reach the cluster (check Atlas Network Access / IP Access List): ' + m.replace(/mongodb\+srv:\/\/[^@]*@/g, 'mongodb+srv://***@') : m.replace(/mongodb\+srv:\/\/[^@]*@/g, 'mongodb+srv://***@'));
  process.exitCode = 1;
});
