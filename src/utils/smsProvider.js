const { SNSClient, CheckIfPhoneNumberIsOptedOutCommand } = require('@aws-sdk/client-sns');
const {
  PinpointSMSVoiceV2Client,
  SendTextMessageCommand,
  DescribeOptedOutNumbersCommand
} = require('@aws-sdk/client-pinpoint-sms-voice-v2');
require('dotenv').config();
const { sendAwsSns } = require('./sendAwsSns');

// Provider adapter for booking SMS. Uses AWS End User Messaging SMS (SMS_ORIGINATION_IDENTITY =
// the registered toll-free number or its ID) and falls back to the existing SNS publisher only
// when that is not configured. Twilio is deliberately not used: it is not the registered sender.

const region = process.env.AWS_REGION || 'us-east-2';
const credentials =
  process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
      }
    : undefined;

let smsClient;
let snsClient;
const getSmsClient = () =>
  (smsClient = smsClient || new PinpointSMSVoiceV2Client({ region, credentials }));
const getSnsClient = () => (snsClient = snsClient || new SNSClient({ region, credentials }));

const usesEndUserMessaging = () => !!process.env.SMS_ORIGINATION_IDENTITY;
const optOutListName = () => process.env.SMS_OPT_OUT_LIST_NAME || 'Default';

// Asks the provider whether it blocks messages to this number (e.g. the user texted STOP).
// Returns { optedOut, at } where `at` is when the block was recorded, if the provider says.
// Throws when the provider cannot be asked; callers must treat that as "do not send".
const getOptOutStatus = async (phoneE164) => {
  if (usesEndUserMessaging()) {
    const out = await getSmsClient().send(
      new DescribeOptedOutNumbersCommand({
        OptOutListName: optOutListName(),
        OptedOutNumbers: [phoneE164]
      })
    );
    const hit = (out.OptedOutNumbers || []).find((n) => n.OptedOutNumber === phoneE164);
    return { optedOut: !!hit, at: hit?.OptedOutTimestamp || null };
  }
  const out = await getSnsClient().send(
    new CheckIfPhoneNumberIsOptedOutCommand({ phoneNumber: phoneE164 })
  );
  return { optedOut: out.isOptedOut === true, at: null };
};

// Returns { messageId }. Throws an error with .optedOut = true when the provider rejected the
// message because the number is opted out.
const sendSms = async (phoneE164, text) => {
  if (usesEndUserMessaging()) {
    try {
      const out = await getSmsClient().send(
        new SendTextMessageCommand({
          DestinationPhoneNumber: phoneE164,
          OriginationIdentity: process.env.SMS_ORIGINATION_IDENTITY,
          MessageBody: text,
          MessageType: 'TRANSACTIONAL',
          ConfigurationSetName: process.env.SMS_CONFIGURATION_SET || undefined
        })
      );
      return { messageId: out.MessageId };
    } catch (err) {
      if (err?.Reason === 'DESTINATION_PHONE_NUMBER_OPTED_OUT') err.optedOut = true;
      throw err;
    }
  }
  const out = await sendAwsSns(phoneE164, text);
  if (!out) throw new Error('SNS publish failed');
  return { messageId: out.MessageId };
};

module.exports = { getOptOutStatus, sendSms, usesEndUserMessaging, optOutListName, getSmsClient };
