const { HfInference } = require('@huggingface/inference');
const { QdrantClient } = require('@qdrant/js-client-rest');

const requiredEnv = [
  'QDRANT_API_KEY',
  'QDRANT_URL',
  'HF_TOKEN',
  'MONGODB_URI',
  'JWT_SECRET',
  'GROQ_API_KEY',
  'API_KEY',
];

const missingEnv = requiredEnv.filter((key) => !process.env[key]?.trim());
if (missingEnv.length > 0) {
  throw new Error(`Missing environment variables: ${missingEnv.join(', ')}`);
}

const hf = new HfInference(process.env.HF_TOKEN.trim());

const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL.trim(),
  apiKey: process.env.QDRANT_API_KEY.trim(),
  checkCompatibility: false,
});

const EMBEDDING_DIM = 384; // BAAI/bge-small-en-v1.5 output vector size
const COLLECTION_NAME = 'pdf_chunks';
const GROQ_MODEL = 'openai/gpt-oss-20b';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientNetworkError(err) {
  const code = err?.code || err?.cause?.code || '';
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`.toLowerCase();
  return (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'UND_ERR_SOCKET' ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('fetch failed')
  );
}

async function withRetry(fn, label = 'operation', retries = 3, baseDelayMs = 700) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !isTransientNetworkError(err)) {
        console.error(`[${label}] failed after ${attempt + 1} attempt(s):`, err);
        if (err?.cause) console.error(`[${label}] cause:`, err.cause);
        throw err;
      }
      const waitMs = baseDelayMs * (attempt + 1);
      console.warn(`[${label}] transient error (${err?.cause?.code || err?.code || err.message}), retrying in ${waitMs}ms...`);
      await sleep(waitMs);
    }
  }
}

async function ensureCollection() {
  return withRetry(async () => {
    const collections = await qdrant.getCollections();
    const exists = collections.collections.some((c) => c.name === COLLECTION_NAME);

    if (!exists) {
      await qdrant.createCollection(COLLECTION_NAME, {
        vectors: { size: EMBEDDING_DIM, distance: 'Cosine' },
      });
      await qdrant.createPayloadIndex(COLLECTION_NAME, {
        field_name: 'documentId',
        field_schema: 'keyword',
        wait: true,
      });
    }
  }, 'qdrant.ensureCollection');
}

function normalizeVector(raw) {
  let arr;
  if (Array.isArray(raw)) {
    arr = raw.flat(Infinity);
  } else if (ArrayBuffer.isView(raw)) {
    arr = Array.from(raw);
  } else if (raw && typeof raw[Symbol.iterator] === 'function') {
    arr = Array.from(raw).flat(Infinity);
  } else {
    throw new Error('Unexpected embedding output format');
  }

  const nums = arr.map(Number).filter((n) => Number.isFinite(n));
  if (nums.length !== EMBEDDING_DIM) {
    throw new Error(`Expected embedding length ${EMBEDDING_DIM}, got ${nums.length}`);
  }
  return nums;
}

// text -> 384-dim vector
async function getEmbedding(text) {
  return withRetry(async () => {
    const result = await hf.featureExtraction({
      model: 'BAAI/bge-small-en-v1.5',
      inputs: text,
    });
    return normalizeVector(result);
  }, 'hf.getEmbedding');
}

// Split into clean chunks and guard against huge chunk counts
function chunkText(text) {
  const rawChunks = text
    .split(/\n\s*\n/)
    .map((c) => c.trim())
    .filter((c) => c.length > 20);

  // If a PDF has no blank lines, fall back to splitting by ~800-char blocks
  if (rawChunks.length === 0 && text.trim().length > 20) {
    const cleaned = text.trim();
    const fallback = [];
    for (let i = 0; i < cleaned.length; i += 800) {
      const part = cleaned.slice(i, i + 800).trim();
      if (part.length > 20) fallback.push(part);
    }
    return fallback.slice(0, 40);
  }

  return rawChunks.slice(0, 40);
}

async function callGroq(prompt, maxTokens) {
  return withRetry(async () => {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('Groq API error:', data);
      throw new Error(data.error?.message || 'Groq inference failed');
    }

    return data.choices[0].message.content;
  }, 'groq.chatCompletion');
}

async function generateSummary(fullText) {
  const trimmed = fullText.slice(0, 8000);
  const prompt = `Summarize the following document in 4-6 sentences so someone can quickly understand what it's about. Do not add opinions, only summarize what's actually in the text.\n\nDocument:\n${trimmed}`;
  return callGroq(prompt, 300);
}

async function generateAnswer(context, question) {
  const prompt = `Answer the question using only the context below.\n\nContext:\n${context}\n\nQuestion: ${question}`;
  return callGroq(prompt, 500);
}

async function generateQuizFromText(textContext) {
  const prompt = `
You are an expert educator. Based on the following document context, generate 5 multiple-choice quiz questions.

Output ONLY valid JSON with no conversational text or markdown around it. Use this exact JSON structure:
[
  {
    "questionText": "What is the primary topic of the document?",
    "options": ["Option A", "Option B", "Option C", "Option D"],
    "correctAnswerIndex": 0,
    "explanation": "Brief explanation of why Option A is correct."
  }
]

Context:
${textContext.slice(0, 3000)}
`;

  try {
    const responseText = await callGroq(prompt, 1000);
    const jsonMatch = responseText.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      throw new Error('Failed to parse clean JSON from LLM quiz response.');
    }
    return JSON.parse(jsonMatch[0]);
  } catch (err) {
    console.error('Quiz Generation Error:', err);
    throw new Error('Could not generate quiz from document text.');
  }
}

module.exports = {
  qdrant,
  COLLECTION_NAME,
  ensureCollection,
  getEmbedding,
  chunkText,
  generateSummary,
  generateAnswer,
  generateQuizFromText,
};