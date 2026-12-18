const axios = require('axios');
const sharp = require('sharp');
const { uploadFileToS3 } = require('../middlewares/aws-v3');

const IMAGE_GEN_URL = 'https://api.openai.com/v1/images/generations';
const DEFAULT_MODEL = 'gpt-image-1';
const ICON_SIZE = 144;

const buildPrompt = (name) => {
  const safeName = String(name).replace(/["\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (
    `A single glossy 3D-rendered emoji-style icon representing a "${safeName}" event. ` +
    'Soft rounded shapes, shiny highlights, gentle shadow, centered, filling most of the frame, ' +
    'transparent background, no text. Respect cultural and religious events: use tasteful, recognizable symbols.'
  );
};

/**
 * Generates a 144x144 transparent PNG icon for an event type name, uploads it to S3
 * and returns its public URL. Returns null when IMAGE_GEN_API_KEY is not configured.
 * Throws if the image API or the upload fails.
 */
const generateEventTypeIcon = async (name, id = 'new') => {
  const apiKey = (process.env.IMAGE_GEN_API_KEY || '').trim();
  if (!apiKey) {
    console.warn('[eventTypeIcon] IMAGE_GEN_API_KEY is not set; skipping icon generation');
    return null;
  }

  const response = await axios.post(
    IMAGE_GEN_URL,
    {
      model: (process.env.IMAGE_GEN_MODEL || DEFAULT_MODEL).trim(),
      prompt: buildPrompt(name),
      size: '1024x1024',
      background: 'transparent',
      output_format: 'png',
      n: 1
    },
    { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 120000 }
  );

  const b64 = response?.data?.data?.[0]?.b64_json;
  if (!b64) throw new Error('Image generation returned no image data');

  const png = await sharp(Buffer.from(b64, 'base64'))
    .resize(ICON_SIZE, ICON_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  return uploadFileToS3(png, `event-type-icons/${id}-${Date.now()}.png`, 'image/png');
};

module.exports = { generateEventTypeIcon, buildPrompt };
