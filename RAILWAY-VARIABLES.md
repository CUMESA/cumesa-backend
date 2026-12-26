# Variables to give Israel for Railway

Never write the real values in this file. Send secrets to him privately.

| Variable               | Value                                     | Status       |
| ---------------------- | ----------------------------------------- | ------------ |
| DATABASE_URL           | Production Neon address (not cumesa-test) | Should exist |
| SESSION_SECRET         | Long random text                          | Check        |
| FINANCE_SESSION_SECRET | Different long random text                | Check        |
| FINANCE_USER           | Starting finance username                 | Check        |
| FINANCE_PASSCODE       | Strong starting passcode                  | Check        |
| NODE_ENV               | production                                | Check        |
| MAIL_URL               | Apps Script web app address               | New          |
| MAIL_SECRET            | Same SECRET as in the script              | New          |
| APP_URL                | Live site address                         | New          |

Leave out for now: MANUAL_CLAIMS_RESTRICTED and the PAYSTACK settings.

Release: variables alone change nothing. Back up production, run the database migrations, then merge into main.
