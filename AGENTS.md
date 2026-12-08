# Development guidance

This is the Rikasai reservation system: Express, plain HTML/CSS/JavaScript, PostgreSQL and Vercel. Read README.md before making changes.

- Run `npm run check` and `npm test` for every change. These checks must not start the server or connect to a database. `npm start` can perform database DDL; never run it against production as a test.
- Preserve OTP authentication, invitation limits, reservation ownership and duplicate check-in protection. Add focused regression coverage when changing these behaviors.
- Never use production credentials, send real email, deploy, or change live data during automated development.
- Software Factory operations follow `docs/software-factory.md`. Only its reviewed controller may claim Issues, publish branches or create PRs. Never merge a PR automatically.
- Factory changes to dependencies, automation, DB/schema or secrets require human handling. Stop instead of weakening a guard or a test.

## Code Review Rules

- Flag changes that bypass authentication, invitation ownership checks, slot limits or duplicate check-in prevention.
- Flag production DB writes, email delivery or credential access introduced into tests or CI.
- Flag any path that publishes untested changes, retries a stopped Issue automatically, accepts a stale review, or merges without human review.
