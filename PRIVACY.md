# Privacy policy: WhatsApp Agent

WhatsApp Agent is a personal assistant that one person runs for himself: a
fitness coach reaches it through his own WhatsApp. It is not offered to
anyone else, and nobody else can sign in to it.

## What it accesses in Google

Only what the owner approves on Google's consent screen, and only in his own
account:

| Permission | What the agent does with it |
|---|---|
| Gmail, read only (`gmail.readonly`) | Reads mail to answer the owner's questions, to write his morning brief and to point out urgent messages. It cannot send, delete or label mail. |
| Google Drive, read only (`drive.readonly`) | Finds and reads the owner's files when he asks about them. |
| Google Docs and Sheets (`documents`, `spreadsheets`) | Edits a document or sheet only after the owner has seen the exact change in WhatsApp and typed his approval. |

## Where the data goes

- Text the agent reads is sent to Anthropic's Claude to compose an answer,
  and the answer is sent to the owner's own WhatsApp. Nothing is sent to
  anyone else.
- The Google sign-in token is kept in a file on the owner's own server and
  computer. It is never committed to this repository.
- Nothing is sold, shared with third parties for advertising, or used to
  train models by this project.

Use of information received from Google APIs adheres to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

## Taking the access away

Remove the app at <https://myaccount.google.com/permissions>. The agent then
loses access at once and says so in WhatsApp.

## Contact

Open an issue in this repository.
