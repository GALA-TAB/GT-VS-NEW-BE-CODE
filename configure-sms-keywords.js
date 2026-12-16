// One-time setup: makes AWS End User Messaging SMS answer HELP with Gala Tab's support details.
// STOP / START (UNSTOP) are handled by the carrier and AWS on toll-free numbers; do not add
// replies for them. Usage: SMS_ORIGINATION_IDENTITY=<toll-free number or ID> node configure-sms-keywords.js
require('dotenv').config();
const { PutKeywordCommand } = require('@aws-sdk/client-pinpoint-sms-voice-v2');
const { getSmsClient } = require('./src/utils/smsProvider');
const { HELP_MESSAGE } = require('./src/utils/smsPolicy');

(async () => {
  if (!process.env.SMS_ORIGINATION_IDENTITY) {
    console.error('Set SMS_ORIGINATION_IDENTITY to the registered toll-free number (or its ID).');
    process.exit(1);
  }
  await getSmsClient().send(
    new PutKeywordCommand({
      OriginationIdentity: process.env.SMS_ORIGINATION_IDENTITY,
      Keyword: 'HELP',
      KeywordMessage: HELP_MESSAGE,
      KeywordAction: 'AUTOMATIC_RESPONSE'
    })
  );
  console.log('HELP keyword response updated:\n', HELP_MESSAGE);
})().catch((err) => {
  console.error('Failed to update HELP keyword:', err.message);
  process.exit(1);
});
