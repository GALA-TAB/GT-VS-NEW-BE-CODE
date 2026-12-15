const test = require('node:test');
const assert = require('node:assert/strict');

const { isCustomerVerified } = require('./customerVerification');

test('isCustomerVerified is true only for an approved Didit result', () => {
  assert.equal(isCustomerVerified({ diditStatus: 'Approved' }), true);
  assert.equal(isCustomerVerified({ diditStatus: 'Declined' }), false);
  assert.equal(isCustomerVerified({ diditStatus: 'In Review' }), false);
  assert.equal(isCustomerVerified({ diditStatus: null }), false);
  assert.equal(isCustomerVerified({}), false);
});
