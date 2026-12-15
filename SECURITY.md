# Security Policy

## Reporting a vulnerability

Please do not report security vulnerabilities in public issues or discussions. Use GitHub's private vulnerability reporting for this repository when available. If private reporting is unavailable, contact the repository owner privately before sharing technical details.

Do not include live API keys, OAuth secrets, session cookies, or personal conversation data in a report.

## Automated checks

The CI workflow runs test and build checks and scans Git history with Gitleaks. CodeQL is configured for public repositories. Historical scanner exceptions in the private development repository are omitted from source snapshots. Review deployment settings and Git author metadata before publishing history.
