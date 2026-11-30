const dns = require('node:dns');
dns.setServers(['8.8.8.8', '8.8.4.4']);
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const authRoutes = require('./routes/authRoutes');
const documentRoutes = require('./routes/documentRoutes');
const quizRoutes = require('./routes/quizRoutes');
const mongoose = require('mongoose');
const { qdrant, getEmbedding } = require('./services/ragService');

const app = express();

app.use(cors());
app.use(express.json());

mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('connected to MongoDB'))
  .catch((err) => console.error('MongoDB connection error:', err));

app.get('/', (req, res) => {
  res.send('hey base router');
});

app.use('/auth', authRoutes);
app.use('/documents', documentRoutes);
app.use('/quizzes', quizRoutes);

// TEMPORARY: delete after debugging
app.get('/debug/test', async (req, res) => {
  const out = {};
  const run = async (name, fn) => {
    try { await fn(); out[name] = 'OK'; }
    catch (e) { out[name] = `${e.message} | ${e.cause?.code || e.cause?.message || ''}`; }
  };

  try { out.qdrantHost = new URL(process.env.QDRANT_URL).host; }
  catch { out.qdrantHost = 'INVALID URL'; }

  await run('qdrant', () => qdrant.getCollections());
  await run('huggingface', () => getEmbedding('hello'));
  await run('groq', async () => {
    const r = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
  });

  res.json(out);
});

app.listen(3000, () => {
  console.log('server is running at port 3000');
});
