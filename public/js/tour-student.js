window.TOUR = [
  ["Welcome", "dues", null, "Welcome", "A quick walk through how paying your course dues works here.", { flow: ["See what you owe", "Pay, then submit your claim", "Finance checks the bank", "Your due shows Paid"] }],
  ["Your dues", "dues", ".balance", "What you owe", "Your total unpaid dues. It includes claims still under review."],
  ["Your dues", "dues", "#dueList", "Each level", "Tap a status to learn what it means.", { tryIt: [["Not paid", "Nothing has been confirmed for this due."], ["Awaiting confirmation", "Finance couldn’t match your payment. Submit a claim with the details."], ["Under review", "Your claim is with Finance. Please don’t pay again."], ["Paid", "Finance has confirmed it."], ["Rejected", "Read the reason under Payment history, then submit again."]] }],
  ["Paying", "dues", "#dueList", "Submitting a claim", "Use Submit payment after you have paid. If you only see “Having trouble paying?”, you need approval first.", { flow: ["Enter the name on the account that sent the money", "Enter the bank’s reference", "Enter the exact amount", "Enter the date the money left", "Attach the receipt if you have it"] }],
  ["Problems", "dues", "#dueList", "If something goes wrong", "Choose your situation.", { tryIt: [["I was debited", "Don’t pay again. Use “Having trouble paying?” and explain."], ["Claim rejected", "Fix what the reason says and resubmit. You may use the same reference."], ["Forgot password", "Choose “Forgot password?” when asked for it. A code goes to your email."]] }],
  ["More", "dues", ".paid-link", "See who’s paid", "Opens the separate payment checker. It may not update straight away."],
  ["More", "history", '[data-page="history"]', "Payment history", "Every claim you have sent, its status and any reason. You also get emails when something changes."],
  ["More", "dues", "#bell", "Notifications", "Updates on your claims and requests. Open one, mark them as read or clear them."],
  ["More", "settings", "#settings", "Settings", "Change your password or the theme, sign out, or replay this tour."],
  ["Done", "dues", null, "That’s it", "Keep your password private and keep your bank receipt until your due shows Paid."],
];
