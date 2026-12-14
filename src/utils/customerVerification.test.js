const test = require('node:test');
const assert = require('node:assert/strict');

const { isCustomerVerified } = require('./customerVerification');

test('isCustomerVerified requires both an approved Didit result and a submitted license', () => {
  assert.equal(isCustomerVerified({ diditStatus: 'Approved', hasLicense: true }), true);
  assert.equal(isCustomerVerified({ diditStatus: 'Approved', hasLicense: false }), false);
  assert.equal(isCustomerVerified({ diditStatus: 'Declined', hasLicense: true }), false);
  assert.equal(isCustomerVerified({ diditStatus: null, hasLicense: true }), false);
  assert.equal(isCustomerVerified({ diditStatus: undefined, hasLicense: undefined }), false);
});
