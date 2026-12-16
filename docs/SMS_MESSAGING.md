# Booking SMS (AWS End User Messaging SMS, US toll-free, use case BOOKING)

## How it works
- Consent is stored per user **and phone number** (`SmsConsent`, E.164) with an append-only history (`SmsConsentEvent`). Changing the phone number never carries consent over.
- Every booking SMS goes through `src/utils/sendTransactionalSms.js`, which checks at send time: SMS enabled, valid phone, booking-related category (`SMS_CATEGORIES` in `smsPolicy.js`), user preferences, active opt-in for the current number, and the provider opt-out list (fails closed). Duplicates are blocked via `SmsMessageLog.dedupeSlot`. In-app and email notifications are independent of SMS.
- Opt-in: signup checkbox (`smsConsent` + `smsConsentVersion` on register) or `POST /api/user/sms-consent/opt-in`. Opt-out: `POST /api/user/sms-consent/opt-out`. Status: `GET /api/user/sms-consent`. Admin audit: `GET /api/user/sms-consent/admin/:userId`.
- The opt-in confirmation is claimed atomically once per consent event.
- Wording lives in `smsPolicy.js`; bump `CONSENT_LANGUAGE_VERSION` (and the frontend `src/data/smsConsent.js`) when it changes.

## Environment variables
| Variable | Purpose |
| --- | --- |
| `SMS_PRODUCTION_ENABLED` | Must be `true` once the toll-free number is approved. While unset, no SMS is sent (consent is still recorded). |
| `SMS_ORIGINATION_IDENTITY` | Registered toll-free number (or its ID). Without it the legacy SNS publisher is used. |
| `SMS_TOLL_FREE_NUMBER` | Shown to users who need to text START/UNSTOP. |
| `SMS_OPT_OUT_LIST_NAME` | Opt-out list name (default `Default`). |
| `SMS_CONFIGURATION_SET` | Optional configuration set. |
| `SMS_INBOUND_TOPIC_ARN` | Optional: only accept inbound webhooks from this SNS topic. |
| `SMS_SUPPORT_URL` | Support page used in the HELP reply (default `https://www.galatab.com/contact`). |

IAM needs `sms-voice:SendTextMessage` and `sms-voice:DescribeOptedOutNumbers` (and `sms-voice:PutKeyword` for the one-time setup).

## Inbound STOP / START / HELP
1. Enable two-way SMS on the toll-free number and send inbound messages to an SNS topic.
2. Subscribe `https://<api-host>/api/sms/inbound` (HTTPS) to that topic; the endpoint verifies the SNS signature and confirms the subscription.
3. STOP replies are sent by the carrier/AWS; the backend only mirrors them (local opt-out + `providerOptedOut`). START/UNSTOP lifts the provider block but does **not** re-consent the user.
4. Run `SMS_ORIGINATION_IDENTITY=... node configure-sms-keywords.js` once to set the HELP reply (support page + unsubscribe instructions).

Verification codes (`authController.js`) are separate account-security messages and are not part of this program.
