const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const axios = require('axios');
const sharp = require('sharp');

const s3Path = require.resolve(path.join(__dirname, '../middlewares/aws-v3.js'));
const uploads = [];
require.cache[s3Path] = {
  id: s3Path,
  filename: s3Path,
  loaded: true,
  exports: {
    uploadFileToS3: async (buffer, key, type) => {
      uploads.push({ buffer, key, type });
      return `https://bucket.s3.us-east-1.amazonaws.com/${key}`;
    }
  }
};

const { generateEventTypeIcon, buildPrompt } = require('./eventTypeIcon');

test.beforeEach(() => {
  uploads.length = 0;
  delete process.env.IMAGE_GEN_API_KEY;
  delete process.env.IMAGE_GEN_MODEL;
});

test('returns null without calling the API when the key is missing', async (t) => {
  const post = t.mock.method(axios, 'post', async () => ({}));
  assert.equal(await generateEventTypeIcon('Wedding', 'abc'), null);
  assert.equal(post.mock.callCount(), 0);
});

test('requests a transparent PNG, resizes to 144x144 and uploads under event-type-icons/', async (t) => {
  process.env.IMAGE_GEN_API_KEY = 'test-key';
  process.env.IMAGE_GEN_MODEL = 'custom-model';
  const big = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } })
    .png()
    .toBuffer();
  const post = t.mock.method(axios, 'post', async () => ({ data: { data: [{ b64_json: big.toString('base64') }] } }));

  const url = await generateEventTypeIcon('Eid "al-Fitr"', 'abc123');

  const [, body, config] = post.mock.calls[0].arguments;
  assert.equal(body.model, 'custom-model');
  assert.equal(body.background, 'transparent');
  assert.equal(body.output_format, 'png');
  assert.equal(config.headers.Authorization, 'Bearer test-key');
  assert.match(body.prompt, /representing a "Eid al-Fitr" event/);

  assert.equal(uploads.length, 1);
  assert.match(uploads[0].key, /^event-type-icons\/abc123-\d+\.png$/);
  assert.equal(uploads[0].type, 'image/png');
  const meta = await sharp(uploads[0].buffer).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [144, 144, 'png']);
  assert.equal(url, `https://bucket.s3.us-east-1.amazonaws.com/${uploads[0].key}`);
});

test('throws when the API returns no image', async (t) => {
  process.env.IMAGE_GEN_API_KEY = 'test-key';
  t.mock.method(axios, 'post', async () => ({ data: { data: [] } }));
  await assert.rejects(() => generateEventTypeIcon('Wedding', 'abc'), /no image data/);
  assert.equal(uploads.length, 0);
});

test('prompt strips quotes and newlines from the name', () => {
  assert.ok(!buildPrompt('A"\nB').includes('A"'));
});
