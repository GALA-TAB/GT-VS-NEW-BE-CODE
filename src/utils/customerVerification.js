// Combines Didit's identity decision with whether a customer has submitted
// their driver's license to produce the single Verified flag shown on their
// profile. Didit approval alone isn't enough, and a submitted license
// without an approved Didit result isn't enough either — both steps are
// required (the license step is only reachable in the app after Didit
// approves, but this still guards the combination server-side).
function isCustomerVerified({ diditStatus, hasLicense }) {
  return diditStatus === 'Approved' && !!hasLicense;
}

module.exports = { isCustomerVerified };
