# docusign operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `docusign.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `list_envelopes` | Envelopes with status (sent, delivered, completed, declined, voided) changed since a date; give from_date (or envelope ids) | from_date, to_date, status, search_text, envelope_ids, order, order_by, cursor, limit |
| `get_envelope` | One envelope: status, subject, sender, sent, delivered and completed times | **envelope_id**, include |
| `list_envelope_recipients` | The signers and others on an envelope with the status of each (sent, delivered, signed, declined) | **envelope_id** |
| `list_envelope_documents` | The documents of an envelope with their ids (for download_document) | **envelope_id** |
| `get_envelope_audit_events` | The audit trail of an envelope: who did what and when | **envelope_id** |
| `download_document` | Save a document of an envelope as a PDF in DOCUSIGN_DOWNLOAD_DIR: a document id, "combined" (all documents in one PDF), "archive" (a zip) or "certificate" (the certificate of completion) | **envelope_id**, **document_id**, certificate |
| `list_templates` | Your reusable document templates with their ids and roles | search_text, cursor, limit |
| `get_template` | One template with its roles (role names for send_envelope_from_template) and documents | **template_id** |
| `send_envelope_from_template` | Send a template to the people who fill its roles; DocuSign emails them. status created only saves a draft (as an agent tool only when DOCUSIGN_TOOL_ALLOW_SEND=1) | **template_id**, **template_roles**, email_subject, email_message, status |
| `send_envelope_from_file` | Send one or more files from DOCUSIGN_UPLOAD_DIR to signers, in order; DocuSign emails them. Signers add their signature where the document has signature anchors, or on DocuSign's default page. status created only saves a draft (as an agent tool only when DOCUSIGN_TOOL_ALLOW_SEND=1) | **files**, **signers**, carbon_copies, **email_subject**, email_message, status |
| `void_envelope` | Cancel an envelope that is not completed yet; the signers are told it was cancelled and can no longer sign. This cannot be undone (as an agent tool only when DOCUSIGN_TOOL_ALLOW_VOID=1) | **envelope_id**, **reason** |
