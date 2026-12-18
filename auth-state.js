const smsVerified = new Map();
const emailVerified = new Map();

// HAMRAH_GOOGLE_LOGIN_SMS_STATE_V1
// Separate, account-bound proof for legacy Google login phone verification.
const googleLoginVerified = new Map();

module.exports = {
  smsVerified,
  emailVerified,
  googleLoginVerified
};
