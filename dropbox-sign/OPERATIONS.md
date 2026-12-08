# dropbox-sign operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `dropbox-sign.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `get_account` | The Dropbox Sign account of this credential: email, remaining API signature requests and plan |  |
| `list_signature_requests` | Documents sent for signature with their status (complete, declined, waiting) and signers, newest first, 20 per page (up to 100) | query, cursor, limit |
| `get_signature_request` | One request with each signer's status (awaiting signature, signed, declined) and the dates | **signature_request_id** |
| `download_files` | Save the documents of a request as a PDF (all in one) or a zip in DROPBOX_SIGN_DOWNLOAD_DIR; the request must be complete to hold the signed version | **signature_request_id**, file_type |
| `list_templates` | Your reusable templates with their ids and signer roles, 20 per page (up to 100) | query, cursor, limit |
| `get_template` | One template with its signer roles (role names for send_with_template) and documents | **template_id** |
| `send_for_signature` | Send a file from DROPBOX_SIGN_UPLOAD_DIR to signers (in order, or all at once); Dropbox Sign emails them. Signers sign where the document has text tags or form fields, otherwise they add their signature on a page of their choice (as an agent tool only when DROPBOX_SIGN_TOOL_ALLOW_SEND=1) | **file_path**, **signers**, request_title, subject, message, use_text_tags, test_mode |
| `send_with_template` | Send a template to the people who fill its signer roles; Dropbox Sign emails them (as an agent tool only when DROPBOX_SIGN_TOOL_ALLOW_SEND=1) | **template_ids**, **signers**, ccs, request_title, subject, message, test_mode |
| `cancel_signature_request` | Cancel a request that is not complete yet; the signers are told it was cancelled and can no longer sign. This cannot be undone (as an agent tool only when DROPBOX_SIGN_TOOL_ALLOW_CANCEL=1) | **signature_request_id** |
