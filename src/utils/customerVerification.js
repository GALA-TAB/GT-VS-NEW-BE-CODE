// A customer is Verified once Didit has approved their identity check.
function isCustomerVerified({ diditStatus }) {
  return diditStatus === 'Approved';
}

module.exports = { isCustomerVerified };
